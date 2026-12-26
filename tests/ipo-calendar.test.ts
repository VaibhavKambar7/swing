import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  fetchIpoGuruCalendar,
  normalizeIpoGuruCalendarIssue,
  refreshIpoGuruCalendar,
  scheduleIpoGuruCalendarRefresh,
} from "../src/lib/ipo/ipoguru-calendar";
import { acquireIpoGmpRequest, readIpoGmpApiState } from "../src/lib/ipo/gmp";
import {
  IPO_GURU_CALENDAR_ATTRIBUTION_TEXT,
  IPO_GURU_CALENDAR_ATTRIBUTION_URL,
  IPO_GURU_CALENDAR_DOCS_URL,
  IPO_GURU_CALENDAR_SOURCE_ID,
  IPO_GURU_CALENDAR_URL,
} from "../src/lib/ipo/reconcile";
import { refreshIpoSource } from "../src/lib/ipo/source";
import { IPO_SOURCE_ID, IPO_SOURCE_URL } from "../src/lib/ipo/schema";
import { getIpoIssueDetail, getIpoTracker } from "../src/lib/ipo/queries";
import { validateJobPayload } from "../src/lib/jobs/handlers";

const run = promisify(execFile);
let engine: PGlite;
let server: PGLiteSocketServer;
let db: PrismaClient;
let databaseUrl: string;

async function migrate() {
  return run(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: databaseUrl }, timeout: 40000,
  });
}

beforeAll(async () => {
  engine = await PGlite.create();
  server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1", maxConnections: 4 });
  await server.start();
  databaseUrl = `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`;
  await migrate();
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }), log: [] });
}, 60000);

afterAll(async () => {
  await db?.$disconnect();
  await server?.stop();
  await engine?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE ipo_issue_sources, ipo_analyses, ipo_documents, ipo_issues, ipo_gmp_api_states, ipo_source_snapshots, jobs CASCADE`;
});

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type RahulOptions = {
  board?: "Mainboard" | "SME";
  open?: string;
  close?: string;
  price?: { min: number; max: number };
  name?: string;
  rhp?: string;
  symbol?: { nse?: string | null; bse?: string | null };
  isin?: string;
};

function rahulIssue(id: string, name: string, options: RahulOptions = {}) {
  const min = options.price?.min ?? 100;
  const max = options.price?.max ?? 110;
  return {
    id,
    name: options.name ?? name,
    board: options.board ?? "Mainboard",
    exchanges: ["NSE", "BSE"],
    price_band: { min, max, text: `₹${min} – ₹${max}`, currency: "INR" },
    lot_size: 100,
    min_investment: max * 100,
    dates: { open: options.open ?? "2026-12-28", close: options.close ?? "2026-12-30" },
    status: "upcoming",
    ...(options.symbol ? { symbol: options.symbol } : {}),
    ...(options.isin ? { isin: options.isin } : {}),
    prospectus: { rhp: options.rhp ?? `https://www.sebi.gov.in/rhp-${id}.pdf`, drhp: `https://www.sebi.gov.in/drhp-${id}.pdf` },
    documents: [{ kind: "RHP", title: `${name} RHP`, filed_on: "2026-12-25", url: options.rhp ?? `https://www.sebi.gov.in/rhp-${id}.pdf` }],
  };
}

function rahulPayload(issues: unknown[]) {
  return {
    meta: { version: "1", dataset: "ipos", updated_at: "2026-12-26T00:00:00Z" },
    issues,
    filings: [],
  };
}

async function refreshRahul(issues: unknown[], at = new Date("2026-12-26T09:00:00Z")) {
  const fetcher = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url !== IPO_SOURCE_URL) return new Response("not found", { status: 404 });
    return jsonResponse(rahulPayload(issues));
  }) as unknown as typeof fetch;
  return refreshIpoSource(db, { fetcher, at });
}

type GuruOptions = {
  type?: string;
  status?: string;
  open?: string | null;
  close?: string | null;
  price?: { min: number | string | null; max: number | string | null };
  priceBand?: string | null;
  lot?: number | string | null;
  minInvestment?: number | string | null;
};

function guruItem(slug: string, name: string, options: GuruOptions = {}) {
  const min = options.price?.min === undefined ? 100 : options.price.min;
  const max = options.price?.max === undefined ? 110 : options.price.max;
  return {
    slug,
    name,
    type: options.type ?? "Mainboard",
    status: options.status ?? "Upcoming",
    open_date: options.open === undefined ? "2026-12-28" : options.open,
    close_date: options.close === undefined ? "2026-12-30" : options.close,
    price_band: options.priceBand === undefined ? "100-110" : options.priceBand,
    price_min: min,
    price_max: max,
    lot_size: options.lot === undefined ? 100 : options.lot,
    min_investment: options.minInvestment === undefined ? 11000 : options.minInvestment,
  };
}

function guruPayload(items: unknown[]) {
  return { success: true, plan: "free", count: items.length, data: items };
}

function guruFetcher(items: unknown[], seen?: { url: string; headers: Record<string, string> }[]) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen?.push({ url, headers: { ...(init?.headers as Record<string, string> ?? {}) } });
    if (url !== IPO_GURU_CALENDAR_URL) return new Response("not found", { status: 404 });
    return jsonResponse(guruPayload(items));
  }) as unknown as typeof fetch;
}

async function refreshGuru(items: unknown[], at: Date, apiKey = "test-key") {
  return refreshIpoGuruCalendar(db, { at, apiKey, fetcher: guruFetcher(items) });
}

describe("IPO Guru calendar adapter", () => {
  it("uses the fixed calendar origin, header key, bounded schema and enumerated boards", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetcher = guruFetcher([
      guruItem("utazzo-ipo", "Utazzo Limited", { price: { min: "100", max: "110" }, lot: "100", minInvestment: "11000" }),
      guruItem("sme-ipo", "SME Company", { type: "SME" }),
    ], seen);
    const result = await fetchIpoGuruCalendar({ apiKey: "test-key", fetcher });
    expect(result.sourceCount).toBe(2);
    expect(result.issues[0]?.price_min).toBe(100);
    expect(seen).toEqual([{ url: IPO_GURU_CALENDAR_URL, headers: expect.objectContaining({ "X-API-KEY": "test-key" }) }]);
    expect(seen[0]?.url).not.toContain("?");
    expect(normalizeIpoGuruCalendarIssue(result.issues[0]!)).toMatchObject({
      sourceId: "utazzo-ipo",
      fields: { board: "Mainboard", exchanges: [], priceBand: { min: 100, max: 110, text: "100-110" } },
    });

    const badBoard = guruFetcher([guruItem("bad-ipo", "Bad Board", { type: "MAINBOARD" })]);
    await expect(fetchIpoGuruCalendar({ apiKey: "test-key", fetcher: badBoard })).rejects.toMatchObject({ code: "IPO_GURU_INVALID_SOURCE_DATA" });
    const duplicateSlug = guruFetcher([guruItem("same-ipo", "One"), guruItem("same-ipo", "Two")]);
    await expect(fetchIpoGuruCalendar({ apiKey: "secret-key", fetcher: duplicateSlug })).rejects.toMatchObject({ code: "IPO_GURU_INVALID_SOURCE_DATA" });
    try {
      await fetchIpoGuruCalendar({ apiKey: "super-secret-key", fetcher: duplicateSlug });
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-key");
    }
  });

  it("skips undated pre-RHP issues and dated non-active issues while keeping dated upcoming ones", async () => {
    const at = new Date("2026-12-26T09:00:00Z");
    const result = await refreshGuru([
      guruItem("acko-ipo", "ACKO", { open: null, close: null, price: { min: null, max: null }, lot: null, minInvestment: null }),
      guruItem("utazzo-ipo", "Utazzo Limited"),
      guruItem("old-ipo", "Old Issue", { open: "2026-11-01", close: "2026-11-03", status: "Closed" }),
    ], at);
    expect(result).toMatchObject({ status: "refreshed", sourceCount: 3, activeCount: 1, skippedUndated: 1, skippedInactive: 1, createdCount: 1 });
    const stored = await db.ipoIssue.findMany({ include: { sourceLinks: true } });
    expect(stored.map((issue) => issue.name)).toEqual(["Utazzo Limited"]);
    expect(stored[0]).toMatchObject({ provenance: IPO_GURU_CALENDAR_SOURCE_ID, board: "Mainboard", exchanges: [] });
    const tracker = await getIpoTracker(db, { board: "mainboard", scope: "upcoming" }, at);
    expect(tracker.items.map((issue) => issue.name)).toEqual(["Utazzo Limited"]);
    expect(tracker.items[0]).toMatchObject({
      provenance: IPO_GURU_CALENDAR_SOURCE_ID,
      reconciliationStatus: "single_source",
      reconciliationReason: "ONLY_IPO_GURU",
      missingSources: [],
    });
  });
});

describe("Multi-source IPO reconciliation", () => {
  it("merges conservative identity matches, preserves Rahul ids/RHP documents, and adds missing Utazzo", async () => {
    const at = new Date("2026-12-26T09:00:00Z");
    const rahul = [
      rahulIssue("rahul-alpha", "Alpha Industries Limited", { name: "Alpha Industries" }),
      rahulIssue("rahul-beta", "Beta Technologies"),
      rahulIssue("rahul-gamma", "Gamma SME", { board: "SME" }),
      rahulIssue("rahul-delta", "Delta Finance"),
    ];
    await refreshRahul(rahul, at);
    const before = await db.ipoIssue.findMany({ where: { sourceId: { in: ["rahul-alpha", "rahul-beta", "rahul-gamma", "rahul-delta"] } }, include: { documents: true } });
    expect(before).toHaveLength(4);
    const beforeById = new Map(before.map((issue) => [issue.sourceId, issue.id]));
    const beforeDocumentId = before.find((issue) => issue.sourceId === "rahul-alpha")?.documents[0]?.id;
    expect(beforeDocumentId).toBeTruthy();

    const result = await refreshGuru([
      guruItem("alpha-ipo", "Alpha Industries"),
      guruItem("beta-ipo", "Beta Technologies Limited"),
      guruItem("gamma-sme-ipo", "Gamma SME", { type: "SME" }),
      guruItem("delta-ipo", "Delta Finance"),
      guruItem("utazzo-ipo", "Utazzo Limited"),
    ], at);
    expect(result).toMatchObject({ status: "refreshed", activeCount: 5, createdCount: 1, matchedCount: 4 });
    const issues = await db.ipoIssue.findMany({ include: { sourceLinks: true, documents: true }, orderBy: { name: "asc" } });
    expect(issues).toHaveLength(5);
    for (const sourceId of beforeById.keys()) {
      const issue = issues.find((entry) => entry.sourceId === sourceId);
      expect(issue?.id).toBe(beforeById.get(sourceId));
      expect(issue?.provenance).toBe(IPO_SOURCE_ID);
      expect(issue?.rhpUrl).toContain("https://www.sebi.gov.in/");
      expect(issue?.reconciliationStatus).toBe("confirmed");
      expect(issue?.reconciliationReason).toBe("SOURCES_AGREE");
    }
    const alpha = issues.find((issue) => issue.sourceId === "rahul-alpha");
    expect(alpha?.documents.map((document) => document.id)).toEqual([beforeDocumentId]);
    expect(alpha?.rhpUrl).toBe("https://www.sebi.gov.in/rhp-rahul-alpha.pdf");
    expect(alpha?.drhpUrl).toBe("https://www.sebi.gov.in/drhp-rahul-alpha.pdf");

    const utazzo = issues.find((issue) => issue.name === "Utazzo Limited");
    expect(utazzo).toMatchObject({
      sourceId: "ipoguru:utazzo-ipo",
      provenance: IPO_GURU_CALENDAR_SOURCE_ID,
      reconciliationStatus: "single_source",
      reconciliationReason: "ONLY_IPO_GURU",
      rhpUrl: null,
      drhpUrl: null,
      exchanges: [],
    });
    expect(utazzo?.sourceLinks).toEqual([
      expect.objectContaining({ source: IPO_GURU_CALENDAR_SOURCE_ID, sourceId: "utazzo-ipo", status: "present" }),
    ]);
    const tracker = await getIpoTracker(db, { board: "mainboard", scope: "upcoming" }, at);
    expect(tracker.items.map((issue) => issue.name)).toContain("Utazzo Limited");
    expect(tracker.source.sources).toEqual([
      expect.objectContaining({ id: IPO_SOURCE_ID, state: "fresh" }),
      expect.objectContaining({
        id: IPO_GURU_CALENDAR_SOURCE_ID,
        state: "fresh",
        docsUrl: IPO_GURU_CALENDAR_DOCS_URL,
        attributionUrl: IPO_GURU_CALENDAR_ATTRIBUTION_URL,
        attributionText: IPO_GURU_CALENDAR_ATTRIBUTION_TEXT,
      }),
    ]);
  });

  it("promotes Rahul provenance and preserves official fields after Rahul goes missing and Guru refreshes", async () => {
    const t0 = new Date("2026-12-26T09:00:00Z");
    const created = await refreshGuru([guruItem("utazzo-ipo", "Utazzo Limited")], t0);
    expect(created).toMatchObject({ createdCount: 1, matchedCount: 0 });
    const initial = await db.ipoIssue.findUniqueOrThrow({ where: { sourceId: "ipoguru:utazzo-ipo" } });

    await refreshRahul([rahulIssue("rahul-utazzo", "Utazzo Limited", {
      rhp: "https://www.sebi.gov.in/rhp-utazzo.pdf",
      symbol: { nse: "UTAZZO", bse: "544123" },
      isin: "INE123456781",
    })], new Date(t0.getTime() + 60_000));
    const merged = await db.ipoIssue.findUniqueOrThrow({
      where: { id: initial.id },
      include: { sourceLinks: true, documents: true },
    });
    expect(merged).toMatchObject({
      provenance: IPO_SOURCE_ID,
      sourceId: "rahul-utazzo",
      rhpUrl: "https://www.sebi.gov.in/rhp-utazzo.pdf",
      drhpUrl: "https://www.sebi.gov.in/drhp-rahul-utazzo.pdf",
      symbolNse: "UTAZZO",
      symbolBse: "544123",
      isin: "INE123456781",
      reconciliationStatus: "confirmed",
    });
    expect(merged.sourceLinks.map((link) => `${link.source}:${link.status}`).sort()).toEqual([
      `${IPO_GURU_CALENDAR_SOURCE_ID}:present`,
      `${IPO_SOURCE_ID}:present`,
    ].sort());
    expect(merged.documents).toHaveLength(1);
    const documentId = merged.documents[0]!.id;
    const analysis = await db.ipoAnalysis.create({
      data: {
        documentId,
        documentVersion: "fixture-v1",
        provider: "fixture",
        model: "fixture",
        promptVersion: "ipo-full-pdf-v1",
        inputMode: "full_pdf",
        coverage: {},
        inputHash: "fixture-hash",
        inputSnapshot: {},
        reviewPriority: "WATCH",
        assessment: {},
        evidence: [],
      },
    });

    await refreshRahul([], new Date(t0.getTime() + 120_000));
    const afterOmit = await db.ipoIssue.findUniqueOrThrow({ where: { id: initial.id }, include: { sourceLinks: true } });
    expect(afterOmit).toMatchObject({
      provenance: IPO_SOURCE_ID,
      sourceId: "rahul-utazzo",
      reconciliationStatus: "single_source",
      reconciliationReason: "SOURCE_MISSING",
      rhpUrl: "https://www.sebi.gov.in/rhp-utazzo.pdf",
      drhpUrl: "https://www.sebi.gov.in/drhp-rahul-utazzo.pdf",
      symbolNse: "UTAZZO",
      symbolBse: "544123",
      isin: "INE123456781",
    });
    expect(afterOmit.sourceLinks.find((link) => link.source === IPO_SOURCE_ID)?.status).toBe("missing");

    await refreshGuru([guruItem("utazzo-ipo", "Utazzo Limited", {
      open: "2026-12-29",
      close: "2026-12-31",
      price: { min: 120, max: 130 },
      priceBand: "120-130",
    })], new Date(t0.getTime() + 180_000));
    const final = await db.ipoIssue.findUniqueOrThrow({
      where: { id: initial.id },
      include: { sourceLinks: true, documents: { include: { analyses: true } } },
    });
    expect(final.id).toBe(initial.id);
    expect(final).toMatchObject({
      provenance: IPO_SOURCE_ID,
      sourceId: "rahul-utazzo",
      rhpUrl: "https://www.sebi.gov.in/rhp-utazzo.pdf",
      drhpUrl: "https://www.sebi.gov.in/drhp-rahul-utazzo.pdf",
      symbolNse: "UTAZZO",
      symbolBse: "544123",
      isin: "INE123456781",
      openDate: new Date("2026-12-28T00:00:00.000Z"),
      closeDate: new Date("2026-12-30T00:00:00.000Z"),
      reconciliationStatus: "single_source",
      reconciliationReason: "SOURCE_MISSING",
    });
    expect(final.documents.map((document) => document.id)).toEqual([documentId]);
    expect(final.documents[0]?.analyses.map((entry) => entry.id)).toEqual([analysis.id]);
    expect(await db.ipoAnalysis.count()).toBe(1);
  });

  it("does not merge identity mismatches in board, dates or price", async () => {
    const at = new Date("2026-12-26T09:00:00Z");
    await refreshRahul([
      rahulIssue("rahul-gamma", "Gamma Industries"),
      rahulIssue("rahul-delta", "Delta Industries"),
      rahulIssue("rahul-omega", "Omega Industries"),
    ], at);
    const before = await db.ipoIssue.findMany({ where: { sourceId: { in: ["rahul-gamma", "rahul-delta", "rahul-omega"] } } });
    const result = await refreshGuru([
      guruItem("gamma-ipo", "Gamma Industries", { price: { min: 120, max: 130 }, priceBand: "120-130" }),
      guruItem("delta-ipo", "Delta Industries", { open: "2026-12-29", close: "2026-12-31" }),
      guruItem("omega-ipo", "Omega Industries", { type: "SME" }),
    ], at);
    expect(result).toMatchObject({ createdCount: 3, matchedCount: 0 });
    expect(await db.ipoIssue.count()).toBe(6);
    const linked = await db.ipoIssueSource.findMany({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } });
    expect(linked).toHaveLength(3);
    const rahulIssues = await db.ipoIssue.findMany({ where: { id: { in: before.map((issue) => issue.id) } }, include: { sourceLinks: true } });
    expect(rahulIssues.every((issue) => issue.sourceLinks.every((link) => link.source === IPO_SOURCE_ID))).toBe(true);
    expect(rahulIssues.map((issue) => issue.reconciliationStatus)).toEqual(["single_source", "single_source", "single_source"]);
  });

  it("flags changed dates from IPO Guru without overwriting Rahul dates or official links", async () => {
    const t0 = new Date("2026-12-26T09:00:00Z");
    const t1 = new Date("2026-12-26T09:01:00Z");
    await refreshRahul([rahulIssue("rahul-beta", "Beta Technologies")], t0);
    const original = await db.ipoIssue.findUniqueOrThrow({ where: { sourceId: "rahul-beta" } });
    const first = await refreshGuru([guruItem("beta-ipo", "Beta Technologies")], t0);
    expect(first).toMatchObject({ matchedCount: 1, createdCount: 0 });
    const second = await refreshGuru([guruItem("beta-ipo", "Beta Technologies", { open: "2026-12-29", close: "2026-12-31" })], t1);
    expect(second).toMatchObject({ matchedCount: 1, missingCount: 0 });
    const issue = await db.ipoIssue.findUniqueOrThrow({ where: { id: original.id }, include: { sourceLinks: true } });
    expect(issue.openDate.toISOString().slice(0, 10)).toBe("2026-12-28");
    expect(issue.closeDate.toISOString().slice(0, 10)).toBe("2026-12-30");
    expect(issue.rhpUrl).toBe("https://www.sebi.gov.in/rhp-rahul-beta.pdf");
    expect(issue.reconciliationStatus).toBe("conflict");
    expect(issue.reconciliationReason).toBe("DATES_CONFLICT");
    const guruLink = issue.sourceLinks.find((link) => link.source === IPO_GURU_CALENDAR_SOURCE_ID);
    expect(guruLink).toMatchObject({ status: "present", sourceId: "beta-ipo" });
    expect((guruLink?.observed as { openDate?: string }).openDate).toBe("2026-12-29");
    const detail = await getIpoIssueDetail(db, original.id, t1);
    expect(detail?.issue).toMatchObject({
      reconciliationStatus: "conflict",
      reconciliationReason: "DATES_CONFLICT",
      conflictFields: ["openDate", "closeDate"],
      dates: { open: "2026-12-28", close: "2026-12-30" },
    });
  });

  it("preserves the last good cache on outage and marks missing only after a successful refresh", async () => {
    const t0 = new Date("2026-12-26T09:00:00Z");
    const t1 = new Date("2026-12-26T09:01:00Z");
    await refreshRahul([rahulIssue("rahul-alpha", "Alpha Industries")], t0);
    await refreshGuru([guruItem("alpha-ipo", "Alpha Industries")], t0);
    const issue = await db.ipoIssue.findUniqueOrThrow({ where: { sourceId: "rahul-alpha" }, include: { sourceLinks: true } });
    const beforeSnapshot = await db.ipoSourceSnapshot.findUniqueOrThrow({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } });
    expect(issue.reconciliationStatus).toBe("confirmed");

    const failing = vi.fn(async () => new Response("upstream unavailable", { status: 503 })) as unknown as typeof fetch;
    await expect(refreshIpoGuruCalendar(db, { at: t1, apiKey: "test-key", fetcher: failing }))
      .rejects.toMatchObject({ code: "IPO_GURU_HTTP_RETRYABLE", retryable: true });
    const afterOutage = await db.ipoSourceSnapshot.findUniqueOrThrow({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } });
    expect(afterOutage.lastErrorCode).toBe("IPO_GURU_HTTP_RETRYABLE");
    expect(afterOutage.lastSuccessAt?.getTime()).toBe(beforeSnapshot.lastSuccessAt?.getTime());
    const stillThere = await db.ipoIssue.findUniqueOrThrow({ where: { id: issue.id }, include: { sourceLinks: true } });
    expect(stillThere.sourceLinks.every((link) => link.status === "present")).toBe(true);
    expect((await getIpoTracker(db, { board: "mainboard", scope: "upcoming" }, t1)).items).toHaveLength(1);

    const emptyGuru = await refreshGuru([], new Date("2026-12-26T09:03:00Z"));
    expect(emptyGuru.missingCount).toBe(1);
    const oneMissing = await getIpoTracker(db, { board: "mainboard", scope: "upcoming" }, new Date("2026-12-26T09:03:00Z"));
    expect(oneMissing.items).toHaveLength(1);
    expect(oneMissing.items[0]).toMatchObject({
      reconciliationStatus: "single_source",
      reconciliationReason: "SOURCE_MISSING",
      missingSources: [IPO_GURU_CALENDAR_SOURCE_ID],
    });
    expect(await db.ipoIssue.count()).toBe(1);

    await refreshRahul([], new Date("2026-12-26T09:04:00Z"));
    const bothMissing = await db.ipoIssue.findUniqueOrThrow({ where: { id: issue.id }, include: { sourceLinks: true } });
    expect(bothMissing.reconciliationStatus).toBe("missing");
    expect(bothMissing.reconciliationReason).toBe("MISSING_FROM_SOURCES");
    const tracker = await getIpoTracker(db, { board: "mainboard", scope: "upcoming" }, new Date("2026-12-26T09:04:00Z"));
    expect(tracker.items).toHaveLength(0);
    expect(tracker.counts).toEqual({ open: 0, upcoming: 0 });
    const detail = await getIpoIssueDetail(db, issue.id, new Date("2026-12-26T09:04:00Z"));
    expect(detail?.issue.reconciliationStatus).toBe("missing");
    expect(detail?.issue.missingSources.sort()).toEqual([IPO_GURU_CALENDAR_SOURCE_ID, IPO_SOURCE_ID].sort());
  });
});

describe("Shared IPO Guru quota and scheduling", () => {
  it("shares the durable 1/min and 10/day permit state with GMP and never creates a duplicate permit", async () => {
    const t = new Date("2026-12-26T09:00:00Z");
    const valid = [guruItem("utazzo-ipo", "Utazzo Limited")];
    await acquireIpoGmpRequest(db, t);
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetcher = guruFetcher(valid, seen);
    await expect(refreshIpoGuruCalendar(db, { at: t, apiKey: "test-key", fetcher }))
      .rejects.toMatchObject({ code: "IPO_GURU_RATE_LIMITED", retryable: true, retryAfterMs: 60_000 });
    expect(seen).toHaveLength(0);
    const snapshot = await db.ipoSourceSnapshot.findUniqueOrThrow({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } });
    expect(snapshot.lastErrorCode).toBe("IPO_GURU_RATE_LIMITED");

    const t1 = new Date(t.getTime() + 60_000);
    const result = await refreshIpoGuruCalendar(db, { at: t1, apiKey: "test-key", fetcher });
    expect(result).toMatchObject({ status: "refreshed", createdCount: 1 });
    expect(await readIpoGmpApiState(db)).toMatchObject({ requestsUsed: 2, nextRequestAt: new Date(t1.getTime() + 60_000) });
    expect(await db.ipoGmpApiState.count()).toBe(1);

    await db.$executeRaw`TRUNCATE ipo_gmp_api_states`;
    for (let index = 0; index < 10; index++) {
      await acquireIpoGmpRequest(db, new Date(t.getTime() + index * 60_000));
    }
    const blockedFetch = guruFetcher(valid, seen);
    await expect(refreshIpoGuruCalendar(db, { at: new Date(t.getTime() + 10 * 60_000), apiKey: "test-key", fetcher: blockedFetch }))
      .rejects.toMatchObject({ code: "IPO_GURU_DAILY_QUOTA_GUARD", retryable: false });
    expect(seen).toHaveLength(1);
    expect(await db.ipoGmpApiState.count()).toBe(1);
  });

  it("applies permit-based retry delays to timeout and bad JSON errors without wasting retry attempts", async () => {
    const t = new Date("2026-12-26T09:00:00Z");
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t.getTime() + 25_000);
    try {
      const timeoutFetch = vi.fn(async () => { throw new Error("timeout"); }) as unknown as typeof fetch;
      await expect(refreshIpoGuruCalendar(db, { at: t, apiKey: "test-key", fetcher: timeoutFetch }))
        .rejects.toMatchObject({ code: "IPO_GURU_FETCH_RETRYABLE", retryable: true, retryAfterMs: 35_000 });
      expect(timeoutFetch).toHaveBeenCalledTimes(1);
      const retryFetch = vi.fn(async () => jsonResponse(guruPayload([guruItem("x-ipo", "X")]))) as unknown as typeof fetch;
      await expect(refreshIpoGuruCalendar(db, { at: new Date(t.getTime() + 10_000), apiKey: "test-key", fetcher: retryFetch }))
        .rejects.toMatchObject({ code: "IPO_GURU_RATE_LIMITED", retryable: true });
      expect(retryFetch).not.toHaveBeenCalled();

      await db.$executeRaw`TRUNCATE ipo_gmp_api_states`;
      const t2 = new Date("2026-12-27T09:00:00Z");
      nowSpy.mockReturnValue(t2.getTime() + 10_000);
      const badJsonFetch = vi.fn(async () => new Response("not-json", {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch;
      await expect(refreshIpoGuruCalendar(db, { at: t2, apiKey: "test-key", fetcher: badJsonFetch }))
        .rejects.toMatchObject({ code: "IPO_GURU_INVALID_SOURCE_JSON", retryable: true, retryAfterMs: 50_000 });
      expect(badJsonFetch).toHaveBeenCalledTimes(1);
      const retryBadJson = vi.fn(async () => jsonResponse(guruPayload([guruItem("x-ipo", "X")]))) as unknown as typeof fetch;
      await expect(refreshIpoGuruCalendar(db, { at: new Date(t2.getTime() + 5_000), apiKey: "test-key", fetcher: retryBadJson }))
        .rejects.toMatchObject({ code: "IPO_GURU_RATE_LIMITED", retryable: true });
      expect(retryBadJson).not.toHaveBeenCalled();

      const t3 = new Date("2026-12-28T09:00:00Z");
      nowSpy.mockReturnValue(t3.getTime());
      const invalidFetch = guruFetcher([guruItem("bad-ipo", "Bad Board", { type: "MAINBOARD" })]);
      try {
        await refreshIpoGuruCalendar(db, { at: t3, apiKey: "test-key", fetcher: invalidFetch });
        expect.fail("Expected invalid source data");
      } catch (error) {
        expect(error).toMatchObject({ code: "IPO_GURU_INVALID_SOURCE_DATA", retryable: false });
        expect((error as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("validates the job payload and schedules independently with the configured key", async () => {
    expect(validateJobPayload("ipo.ipoguru.refresh", { day: "2026-12-26" })).toEqual({ day: "2026-12-26" });
    expect(() => validateJobPayload("ipo.ipoguru.refresh", { day: "invalid" })).toThrow("INVALID_JOB_PAYLOAD");
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const fakeDb = { job: { createMany } } as unknown as PrismaClient;
    const at = new Date("2026-12-26T09:00:00Z");
    expect(await scheduleIpoGuruCalendarRefresh(fakeDb, at, { configured: false })).toMatchObject({ status: "unconfigured", day: "2026-12-26" });
    expect(createMany).not.toHaveBeenCalled();
    expect(await scheduleIpoGuruCalendarRefresh(fakeDb, at, { configured: true })).toMatchObject({
      status: "enqueued",
      day: "2026-12-26",
      dedupeKey: "ipo:ipoguru:calendar:2026-12-26",
    });
    expect(createMany).toHaveBeenCalledWith({
      data: [expect.objectContaining({
        kind: "ipo.ipoguru.refresh",
        dedupeKey: "ipo:ipoguru:calendar:2026-12-26",
        payload: { day: "2026-12-26" },
      })],
      skipDuplicates: true,
    });
  });
});
