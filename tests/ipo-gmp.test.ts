import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  acquireIpoGmpRequest,
  canonicalCompanyName,
  normalizeSourceBoard,
  fetchIpoGuruGmp,
  fetchIpoGuruKeyInfo,
  IPO_GURU_API_URL,
  IPO_GURU_ME_URL,
  planIpoGmpSlot,
  readIpoGmpApiState,
  refreshIpoGmp,
  scheduleIpoGmpRefresh,
} from "../src/lib/ipo/gmp";
import { getIpoGmpDailySummary, getIpoGmpHistory, getIpoGmpOverview, getIpoGmpStatus } from "../src/lib/ipo/gmp-queries";
import { claimJob, enqueueJob, finishJob, JobError } from "../src/lib/jobs/queue";
import { buildIpoGmpCommentaryInput, generateIpoGmpCommentary, ipoGmpCommentaryJobKey } from "../src/lib/ipo/gmp-commentary";
import { withDailyAllowance } from "../src/lib/research/allowance";
import { IPO_GMP_COMMENTARY_PROMPT_VERSION, type IpoGmpCommentaryInput, type ResearchProvider } from "../src/lib/research/schema";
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

function issueData(sourceId: string, name: string, overrides: Record<string, unknown> = {}) {
  return {
    sourceId,
    name,
    board: "Mainboard",
    exchanges: ["NSE", "BSE"],
    priceBand: { min: 100, max: 110, text: "₹100 – ₹110", currency: "INR" },
    dates: { open: "2026-12-22", close: "2026-12-24", allotment: null, listing: null },
    openDate: new Date("2026-12-22T00:00:00.000Z"),
    closeDate: new Date("2026-12-24T00:00:00.000Z"),
    sourceStatus: "open",
    ...overrides,
  };
}

function sourceIssue(slug: string, name: string, gmpPrice: string | null, overrides: Record<string, unknown> = {}) {
  return {
    slug,
    name,
    type: "Mainboard",
    status: "Closed",
    price_band: "100-110",
    price_min: 100,
    price_max: 110,
    open_date: "2026-12-22",
    close_date: "2026-12-24",
    gmp: gmpPrice === null ? null : {
      price: gmpPrice,
      percentage: "10.00",
      updated_at: "2026-12-22T10:30:00.000Z",
    },
    ...overrides,
  };
}

async function refreshStaged(db: PrismaClient, day: string, fetcher: typeof fetch, at: Date, apiKey = "test-key") {
  const first = await refreshIpoGmp(db, { day, apiKey, fetcher, at });
  if (first.status !== "scope_ready_wait") return first;
  return refreshIpoGmp(db, { day, apiKey, fetcher, at: first.nextEligibleAt! });
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function fetcherFor(me: unknown, ipos: unknown, seen?: { url: string; headers: Record<string, string> }[]) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen?.push({ url, headers: { ...(init?.headers as Record<string, string> ?? {}) } });
    if (url === IPO_GURU_ME_URL) return jsonResponse(me);
    if (url === IPO_GURU_API_URL) return jsonResponse(ipos);
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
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
  await db.$executeRaw`TRUNCATE ipo_gmp_snapshots, ipo_gmp_runs, ipo_gmp_api_states, ipo_gmp_commentaries, research_allowance_uses, jobs, ipo_issues CASCADE`;
});

describe("IPO Guru GMP adapter", () => {
  it("normalizes only exact canonical names and legal suffixes", () => {
    expect(canonicalCompanyName("Anjali Labtech Limited")).toBe("anjali labtech");
    expect(canonicalCompanyName("Anjali Labtech Ltd")).toBe("anjali labtech");
    expect(canonicalCompanyName("M.K.Sons Fine Jewels")).toBe("m k sons fine jewels");
    expect(canonicalCompanyName("M. K. Sons Fine Jewels")).toBe("m k sons fine jewels");
    expect(canonicalCompanyName("NDR InvIT Trust")).toBe("ndr invit trust");
    expect(canonicalCompanyName("Alpha")).not.toBe(canonicalCompanyName("Alpha Industries"));
  });

  it("accepts only enumerated board spellings and bounded numeric-string price fields", async () => {
    expect(normalizeSourceBoard("Mainboard")).toBe("Mainboard");
    expect(normalizeSourceBoard("mainboard")).toBe("Mainboard");
    expect(normalizeSourceBoard("SME")).toBe("SME");
    expect(normalizeSourceBoard("sme")).toBe("SME");
    const fetcher = fetcherFor(
      { success: true, plan: "free", data: { scopes: ["gmp"] } },
      { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries", "7.5", { type: "mainboard", price_min: "100", price_max: "110" })] },
    );
    const result = await fetchIpoGuruGmp({ apiKey: "test-key", fetcher });
    expect(result.issues[0]).toMatchObject({ type: "mainboard", price_min: 100, price_max: 110 });
    const badFetcher = fetcherFor(
      { success: true, plan: "free", data: { scopes: ["gmp"] } },
      { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries", "7.5", { type: "MAINBOARD" })] },
    );
    await expect(fetchIpoGuruGmp({ apiKey: "test-key", fetcher: badFetcher })).rejects.toMatchObject({ code: "IPO_GMP_INVALID_SOURCE_DATA" });
  });

  it("uses the fixed origin, sends the key in the header, and bounds the response", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetcher = fetcherFor(
      { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } },
      { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries", "7.5")] },
      seen,
    );
    expect(await fetchIpoGuruKeyInfo({ apiKey: "test-key", fetcher })).toEqual({ plan: "free", scopes: ["calendar", "gmp"] });
    const result = await fetchIpoGuruGmp({ apiKey: "test-key", fetcher });
    expect(result.issues[0]?.gmp?.price).toBe("7.5");
    expect(seen.map((entry) => entry.url)).toEqual([IPO_GURU_ME_URL, IPO_GURU_API_URL]);
    expect(seen.every((entry) => entry.url.startsWith("https://www.ipoguru.in/api/v2/"))).toBe(true);
    expect(seen[0]?.headers["X-API-KEY"]).toBe("test-key");
    expect(seen[1]?.headers["X-API-KEY"]).toBe("test-key");
  });

  it("fails safely without exposing the key on invalid payloads", async () => {
    const fetcher = fetcherFor(
      { success: true, plan: "free", data: { scopes: ["gmp"] } },
      { success: true, count: 1, data: [{ slug: "sample-ipo", name: "Sample", type: "Mainboard", gmp: { price: "not-a-number" } }] },
    );
    await expect(fetchIpoGuruGmp({ apiKey: "super-secret-key", fetcher })).rejects.toMatchObject({ code: "IPO_GMP_INVALID_SOURCE_DATA" });
    try {
      await fetchIpoGuruGmp({ apiKey: "super-secret-key", fetcher });
    } catch (error) {
      expect(String(error)).not.toContain("super-secret-key");
    }
  });

  it("spaces /me and /ipos by 60 seconds and counts both against the daily request guard", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetcher = fetcherFor(me, day22, seen);
    const first = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "test-key", fetcher, at: new Date("2026-12-22T11:45:00.000Z") });
    expect(first).toMatchObject({ status: "scope_ready_wait" });
    expect(seen.map((entry) => entry.url)).toEqual([IPO_GURU_ME_URL]);
    await expect(refreshIpoGmp(db, { day: "2026-12-22", apiKey: "test-key", fetcher, at: new Date("2026-12-22T11:45:30.000Z") }))
      .rejects.toMatchObject({ code: "IPO_GMP_RATE_LIMITED", retryable: true, retryAfterMs: 30000 });
    expect(seen.map((entry) => entry.url)).toEqual([IPO_GURU_ME_URL]);
    const second = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "test-key", fetcher, at: new Date("2026-12-22T11:46:00.000Z") });
    expect(second).toMatchObject({ status: "refreshed" });
    expect(seen.map((entry) => entry.url)).toEqual([IPO_GURU_ME_URL, IPO_GURU_API_URL]);
    expect(await readIpoGmpApiState(db)).toMatchObject({ requestsUsed: 2, nextRequestAt: new Date("2026-12-22T11:47:00.000Z") });

    await db.$executeRaw`TRUNCATE ipo_gmp_api_states`;
    const start = new Date("2026-12-22T00:00:00.000Z");
    for (let i = 0; i < 10; i++) {
      await acquireIpoGmpRequest(db, new Date(start.getTime() + i * 60_000));
    }
    await expect(acquireIpoGmpRequest(db, new Date(start.getTime() + 10 * 60_000))).rejects.toMatchObject({ code: "IPO_GMP_DAILY_QUOTA_GUARD" });
  });

  it("persists a 60-second retry delay on the durable job when rate limited", async () => {
    await enqueueJob(db, { kind: "ipo.gmp.refresh", dedupeKey: "ipo:gmp:test:retry-after", payload: { day: "2026-12-22" }, maxAttempts: 3 });
    const job = await claimJob(db, "test-worker");
    expect(job).not.toBeNull();
    await finishJob(db, job!, new JobError("IPO_GMP_RATE_LIMITED", false, 60_000));
    const row = await db.job.findUniqueOrThrow({ where: { id: job!.id } });
    expect(row.status).toBe("retry");
    expect(row.lastErrorCode).toBe("IPO_GMP_RATE_LIMITED");
    expect(row.runAfter.getTime() - row.updatedAt.getTime()).toBeGreaterThanOrEqual(59_000);
  });

  it("rechecks a negative scope cache after key change or TTL and recovers the same day", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const noGmp = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "details"] } };
    const withGmp = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    const missing = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "key-a", fetcher: fetcherFor(noGmp, day22), at: new Date("2026-12-22T11:45:00.000Z") });
    expect(missing).toMatchObject({ status: "scope_missing" });
    const recovered = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "key-b", fetcher: fetcherFor(withGmp, day22), at: new Date("2026-12-22T11:46:00.000Z") });
    expect(recovered).toMatchObject({ status: "scope_ready_wait" });
    const fetched = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "key-b", fetcher: fetcherFor(withGmp, day22), at: new Date("2026-12-22T11:47:00.000Z") });
    expect(fetched).toMatchObject({ status: "refreshed", availableCount: 1 });

    await db.$executeRaw`TRUNCATE ipo_gmp_snapshots, ipo_gmp_runs, ipo_gmp_api_states CASCADE`;
    await db.ipoIssue.deleteMany();
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const missingAgain = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "key-a", fetcher: fetcherFor(noGmp, day22), at: new Date("2026-12-22T11:45:00.000Z") });
    expect(missingAgain).toMatchObject({ status: "scope_missing" });
    const afterTtl = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "key-a", fetcher: fetcherFor(withGmp, day22), at: new Date("2026-12-22T12:00:00.000Z") });
    expect(afterTtl).toMatchObject({ status: "scope_ready_wait" });
  });

  it("reports a missing gmp scope separately from a source failure", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const fetcher = fetcherFor(
      { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "details"] } },
      { success: true, count: 0, data: [] },
    );
    const result = await refreshIpoGmp(db, { day: "2026-12-22", apiKey: "test-key", fetcher, at: new Date("2026-12-22T11:45:00.000Z") });
    expect(result).toMatchObject({ status: "scope_missing", plan: "free" });
    const status = await getIpoGmpStatus(db, new Date("2026-12-22T11:45:00.000Z"));
    expect(status.state).toBe("scope_missing");
    expect(status.run?.errorCode).toBe("IPO_GMP_SCOPE_MISSING");
    expect(await db.ipoGmpSnapshot.count()).toBe(0);
  });
});

describe("Mainboard daily GMP persistence", () => {
  it("stores zero, negative, missing, unmatched, excludes SME, and preserves history", async () => {
    const anjali = await db.ipoIssue.create({ data: issueData("anjali", "Anjali Labtech") });
    const ndr = await db.ipoIssue.create({ data: issueData("ndr", "NDR InvIT Trust") });
    const supreet = await db.ipoIssue.create({ data: issueData("supreet", "Supreet Chemicals") });
    await db.ipoIssue.create({ data: issueData("sme", "Apar Advertisers", { board: "SME" }) });

    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = {
      success: true, count: 5, data: [
        sourceIssue("anjali-ipo", "Anjali Labtech Limited", "0"),
        sourceIssue("ndr-ipo", "NDR InvIT Trust", "-5"),
        sourceIssue("supreet-ipo", "Supreet Chemicals Limited", null),
        sourceIssue("unknown-ipo", "Unknown Mainboard Ltd", "10"),
        sourceIssue("apar-ipo", "Apar Advertisers", "10", { type: "SME" }),
      ],
    };
    const first = await refreshStaged(db, "2026-12-22", fetcherFor(me, day22), new Date("2026-12-22T11:45:00.000Z"));
    expect(first).toMatchObject({ status: "refreshed", runStatus: "partial", sourceCount: 5, smeExcludedCount: 1, activeSourceCount: 4, matchedCount: 3, availableCount: 2, missingCount: 1, unmatchedCount: 1, snapshotsInserted: 4 });
    const rows = await db.ipoGmpSnapshot.findMany({ where: { day: new Date("2026-12-22T00:00:00.000Z") }, orderBy: { sourceSlug: "asc" } });
    expect(rows.find((row) => row.issueId === anjali.id)).toMatchObject({ status: "available" });
    expect(rows.find((row) => row.issueId === anjali.id)?.signedGmp?.toString()).toBe("0");
    expect(rows.find((row) => row.issueId === ndr.id)?.signedGmp?.toString()).toBe("-5");
    expect(rows.find((row) => row.issueId === supreet.id)).toMatchObject({ status: "missing", signedGmp: null, errorCode: "SOURCE_GMP_MISSING" });
    expect(rows.find((row) => row.issueId === null)).toMatchObject({ status: "unmatched", sourceSlug: "unknown-ipo", errorCode: "NO_MATCH" });
    expect(rows.some((row) => row.board === "SME")).toBe(false);
    const partialSummary = await getIpoGmpDailySummary(db, new Date("2026-12-22T12:00:00.000Z"));
    expect(partialSummary.summary).toContain("stored GMP readings");
    expect(partialSummary.summary).toContain("Run status is partial");
    expect(partialSummary.summary).not.toContain("fresh GMP");

    const day23 = {
      success: true, count: 3, data: [
        sourceIssue("anjali-ipo", "Anjali Labtech Limited", "10", { gmp: { price: "10", percentage: "10.00", updated_at: "2026-12-23T10:30:00.000Z" } }),
        sourceIssue("ndr-ipo", "NDR InvIT Trust", "-5", { gmp: { price: "-5", percentage: "10.00", updated_at: "2026-12-23T10:30:00.000Z" } }),
        sourceIssue("supreet-ipo", "Supreet Chemicals Limited", "0", { gmp: { price: "0", percentage: "0.00", updated_at: "2026-12-23T10:30:00.000Z" } }),
      ],
    };
    const second = await refreshStaged(db, "2026-12-23", fetcherFor(me, day23), new Date("2026-12-23T11:45:00.000Z"));
    expect(second).toMatchObject({ status: "refreshed", runStatus: "success", activeSourceCount: 3, matchedCount: 3, availableCount: 3, missingCount: 0, unmatchedCount: 0, snapshotsInserted: 3 });
    const overview = await getIpoGmpOverview(db, [anjali.id, ndr.id, supreet.id], new Date("2026-12-23T12:00:00.000Z"));
    expect(overview.byIssue.get(anjali.id)).toMatchObject({ day: "2026-12-23", signedGmp: "10", change: "10", changePercent: null, stale: false });
    expect(overview.byIssue.get(ndr.id)).toMatchObject({ signedGmp: "-5", change: "0", changePercent: 0 });
    expect(overview.byIssue.get(supreet.id)).toMatchObject({ signedGmp: "0", change: null });
    const history = await getIpoGmpHistory(db, anjali.id, new Date("2026-12-23T12:00:00.000Z"));
    expect(history.map((row) => row.signedGmp)).toEqual(["0", "10"]);
    expect(history[1]).toMatchObject({ change: "10", changePercent: null });
    expect(history[0]?.quoteDateIST).toBe("2026-12-22");
    expect((await db.ipoGmpSnapshot.findFirst({ where: { issueId: anjali.id, day: new Date("2026-12-22T00:00:00.000Z") } }))?.signedGmp?.toString()).toBe("0");
    const freshSummary = await getIpoGmpDailySummary(db, new Date("2026-12-23T12:00:00.000Z"));
    expect(freshSummary.summary).toContain("fresh GMP readings");
    const staleSummary = await getIpoGmpDailySummary(db, new Date("2026-12-24T12:00:00.000Z"));
    expect(staleSummary.summary).toContain("stored GMP readings");
    expect(staleSummary.summary).toContain("stale for 2026-12-24");
    const staleOverview = await getIpoGmpOverview(db, [anjali.id], new Date("2026-12-24T12:00:00.000Z"));
    expect(staleOverview.byIssue.get(anjali.id)?.stale).toBe(true);
  });

  it("records a source failure without touching historical snapshots", async () => {
    const issue = await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    await refreshStaged(db, "2026-12-22", fetcherFor(me, day22), new Date("2026-12-22T11:45:00.000Z"));
    const before = await db.ipoGmpSnapshot.findFirstOrThrow({ where: { issueId: issue.id } });
    const failing = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === IPO_GURU_ME_URL) return jsonResponse(me);
      return new Response("upstream unavailable", { status: 503 });
    }) as unknown as typeof fetch;
    await expect(refreshStaged(db, "2026-12-23", failing, new Date("2026-12-23T11:45:00.000Z")))
      .rejects.toMatchObject({ code: "IPO_GMP_HTTP_RETRYABLE", retryable: true, retryAfterMs: 60000 });
    const run = await db.ipoGmpRun.findUniqueOrThrow({ where: { source_day: { source: "ipoguru", day: new Date("2026-12-23T00:00:00.000Z") } } });
    expect(run).toMatchObject({ status: "failed", errorCode: "IPO_GMP_HTTP_RETRYABLE" });
    expect(await db.ipoGmpSnapshot.count()).toBe(1);
    expect((await db.ipoGmpSnapshot.findFirstOrThrow({ where: { issueId: issue.id } })).id).toBe(before.id);
  });

  it("records a missing scope on a later day without touching historical snapshots", async () => {
    const issue = await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    await refreshStaged(db, "2026-12-22", fetcherFor(me, day22), new Date("2026-12-22T11:45:00.000Z"));
    const before = await db.ipoGmpSnapshot.findFirstOrThrow({ where: { issueId: issue.id } });
    const noGmp = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "details"] } };
    const result = await refreshIpoGmp(db, { day: "2026-12-23", apiKey: "test-key", fetcher: fetcherFor(noGmp, day22), at: new Date("2026-12-23T11:45:00.000Z") });
    expect(result.status).toBe("scope_missing");
    const after = await db.ipoGmpSnapshot.findFirstOrThrow({ where: { issueId: issue.id } });
    expect(after).toMatchObject({ id: before.id, day: new Date("2026-12-22T00:00:00.000Z") });
    expect(after.signedGmp?.toString()).toBe("7.5");
    expect(await db.ipoGmpSnapshot.count()).toBe(1);
  });
});

describe("Daily AI GMP commentary", () => {
  it("does not call AI without a verified Mainboard snapshot", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const analyzeGmp = vi.fn();
    const provider = { name: "test", model: "test", analyze: vi.fn(), analyzeGmp } as unknown as ResearchProvider;
    const result = await generateIpoGmpCommentary(db, "2026-12-22", provider);
    expect(result).toMatchObject({ status: "no_data" });
    expect(analyzeGmp).not.toHaveBeenCalled();
    expect(await db.ipoGmpCommentary.count()).toBe(0);
  });

  it("generates once from the immutable snapshot input hash and records provider provenance", async () => {
    const issue = await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    await refreshStaged(db, "2026-12-22", fetcherFor(me, day22), new Date("2026-12-22T11:45:00.000Z"));
    const analyzeGmp = vi.fn().mockResolvedValue({
      assessment: { commentary: "One Mainboard GMP reading was stored at ₹7.5; this is unofficial and not a forecast.", uncertainties: ["GMP is unofficial and unverified."] },
      inputTokens: 12,
      outputTokens: 20,
    });
    const provider = { name: "test", model: "test", analyze: vi.fn(), analyzeGmp } as unknown as ResearchProvider;
    const result = await generateIpoGmpCommentary(db, "2026-12-22", provider, undefined, new Date("2026-12-22T12:05:00.000Z"));
    expect(result).toMatchObject({ status: "generated", provider: "test", model: "test" });
    expect(analyzeGmp).toHaveBeenCalledTimes(1);
    const input = analyzeGmp.mock.calls[0]?.[0] as IpoGmpCommentaryInput;
    expect(input.issues).toEqual([expect.objectContaining({ name: "Sample Industries", status: "available", signedGmp: "7.5", change: null, quoteDateIST: "2026-12-22", quoteDateMismatch: false, stale: false, quoteAgeMinutes: 76 })]);
    expect(input.runStatus).toBe("success");
    expect(input.snapshotHash).toMatch(/^[0-9a-f]{64}$/);
    const stored = await db.ipoGmpCommentary.findFirstOrThrow();
    expect(stored).toMatchObject({ provider: "test", model: "test", promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION, inputHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(stored.day.toISOString().slice(0, 10)).toBe("2026-12-22");
    expect(ipoGmpCommentaryJobKey("2026-12-22", stored.inputHash)).toContain(IPO_GMP_COMMENTARY_PROMPT_VERSION);
    expect(await db.ipoGmpSnapshot.count({ where: { issueId: issue.id } })).toBe(1);
    const duplicate = await generateIpoGmpCommentary(db, "2026-12-22", provider);
    expect(duplicate).toMatchObject({ status: "duplicate", inputHash: stored.inputHash });
    expect(analyzeGmp).toHaveBeenCalledTimes(1);
  });

  it("hashes explicit stale, quote-date mismatch, quote age and run state", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const staleDay = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5", { gmp: { price: "7.5", percentage: "10.00", updated_at: "2026-12-21T10:30:00.000Z" } })] };
    await refreshStaged(db, "2026-12-22", fetcherFor(me, staleDay), new Date("2026-12-22T11:45:00.000Z"));
    const analyzeGmp = vi.fn().mockResolvedValue({
      assessment: { commentary: "The stored quote date does not match the session day; it is stale and unofficial.", uncertainties: ["Quote date mismatch."] },
      inputTokens: 10, outputTokens: 15,
    });
    const provider = { name: "test", model: "test", analyze: vi.fn(), analyzeGmp } as unknown as ResearchProvider;
    await generateIpoGmpCommentary(db, "2026-12-22", provider, undefined, new Date("2026-12-22T12:05:00.000Z"));
    const input = analyzeGmp.mock.calls[0]?.[0] as IpoGmpCommentaryInput;
    expect(input.issues[0]).toMatchObject({ quoteDateIST: "2026-12-21", quoteDateMismatch: true, stale: true, quoteAgeMinutes: 1516 });
    expect(input).toMatchObject({ runStatus: "success", runObservedAt: "2026-12-22T11:46:00.000Z", runLastSuccessAt: "2026-12-22T11:46:00.000Z" });
    const view = await (await import("../src/lib/ipo/gmp-commentary")).getIpoGmpCommentary(db);
    expect(view).toMatchObject({ runStatus: "success", staleCount: 1, quoteDateMismatchCount: 1, promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION });
  });

  it("keeps prompt versions distinct and regenerates when same-day snapshot input changes", async () => {
    await db.ipoIssue.create({ data: issueData("sample-mainboard", "Sample Industries") });
    const me = { success: true, plan: "free", data: { plan: "free", scopes: ["calendar", "gmp"] } };
    const day22 = { success: true, count: 1, data: [sourceIssue("sample-ipo", "Sample Industries Limited", "7.5")] };
    await refreshStaged(db, "2026-12-22", fetcherFor(me, day22), new Date("2026-12-22T11:45:00.000Z"));
    const built = await buildIpoGmpCommentaryInput(db, "2026-12-22");
    expect(built).not.toBeNull();
    await db.ipoGmpCommentary.create({
      data: {
        source: "ipoguru", day: new Date("2026-12-22T00:00:00.000Z"), inputHash: built!.inputHash,
        promptVersion: "ipo-gmp-daily-v1", provider: "old", model: "old", commentary: "Old prompt commentary.",
        uncertainties: ["Old prompt."], inputSnapshot: built!.input as unknown as object,
      },
    });
    const analyzeGmp = vi.fn().mockResolvedValue({
      assessment: { commentary: "Stored GMP reading; unofficial.", uncertainties: ["GMP is unofficial."] },
      inputTokens: 1, outputTokens: 2,
    });
    const provider = { name: "test", model: "test", analyze: vi.fn(), analyzeGmp } as unknown as ResearchProvider;
    const generated = await generateIpoGmpCommentary(db, "2026-12-22", provider, undefined, new Date("2026-12-22T12:05:00.000Z"));
    expect(generated).toMatchObject({ status: "generated", inputHash: built!.inputHash });
    expect(await db.ipoGmpCommentary.count()).toBe(2);
    await db.ipoGmpSnapshot.updateMany({ where: { sourceSlug: "sample-ipo" }, data: { signedGmp: "8.5" } });
    const changed = await generateIpoGmpCommentary(db, "2026-12-22", provider, undefined, new Date("2026-12-22T12:10:00.000Z"));
    expect(changed).toMatchObject({ status: "generated" });
    expect(changed.status === "generated" ? changed.inputHash : "").not.toBe(built!.inputHash);
    expect(analyzeGmp).toHaveBeenCalledTimes(2);
    expect(await db.ipoGmpCommentary.count()).toBe(3);
  });

  it("wraps GMP commentary in the ordinary shared research allowance", async () => {
    const analyzeGmp = vi.fn().mockResolvedValue({
      assessment: { commentary: "Stored GMP reading; unofficial.", uncertainties: ["GMP is unofficial."] },
      inputTokens: 1,
      outputTokens: 2,
    });
    const base = { name: "test", model: "test", analyze: vi.fn(), analyzeGmp } as unknown as ResearchProvider;
    const budgeted = withDailyAllowance(db, base, { assessments: 1, attempts: 1, ipoAssessments: 0, ipoAttempts: 0 }, "research");
    const input = {
      source: "ipoguru", day: "2026-12-22", snapshotHash: "a".repeat(64),
      counts: { mainboardInSource: 1, available: 1, missing: 0, unmatched: 0 },
      deterministicSummary: "Synthetic", runStatus: "success", runObservedAt: "2026-12-22T11:45:00.000Z", runLastSuccessAt: "2026-12-22T11:45:00.000Z",
      issues: [], contentTruncated: false,
    } satisfies IpoGmpCommentaryInput;
    await budgeted.analyzeGmp!(input);
    expect(analyzeGmp).toHaveBeenCalledTimes(1);
    expect(await db.researchAllowanceUse.count({ where: { purpose: "research" } })).toBe(1);
    await expect(budgeted.analyzeGmp!(input)).rejects.toMatchObject({ code: "daily_ai_attempt_limit" });
    expect(analyzeGmp).toHaveBeenCalledTimes(1);
  });
});

describe("Mainboard GMP job phases", () => {
  it("validates scope/fetch/commentary phase payloads and bounds rearm", () => {
    expect(validateJobPayload("ipo.gmp.refresh", { day: "2026-12-22" })).toEqual({ day: "2026-12-22", rearm: 0 });
    expect(validateJobPayload("ipo.gmp.fetch", { day: "2026-12-22" })).toEqual({ day: "2026-12-22", rearm: 0 });
    expect(validateJobPayload("ipo.gmp.commentary", { day: "2026-12-22", inputHash: "a".repeat(64) })).toEqual({ day: "2026-12-22", inputHash: "a".repeat(64) });
    expect(() => validateJobPayload("ipo.gmp.refresh", { day: "2026-12-22", rearm: 2 })).toThrow("INVALID_JOB_PAYLOAD");
    expect(() => validateJobPayload("ipo.gmp.commentary", { day: "2026-12-22" })).toThrow("INVALID_JOB_PAYLOAD");
  });
});

describe("Mainboard GMP scheduler", () => {
  it("does not schedule before 17:15 IST and schedules once on weekends for active Mainboard issues", async () => {
    const createMany = vi.fn().mockResolvedValue({ count: 1 });
    const count = vi.fn().mockResolvedValue(2);
    const fakeDb = { ipoIssue: { count }, job: { createMany } } as unknown as PrismaClient;
    const before = new Date("2026-12-26T11:44:59.000Z");
    expect(await scheduleIpoGmpRefresh(fakeDb, before)).toMatchObject({ status: "not_due", day: "2026-12-26" });
    expect(createMany).not.toHaveBeenCalled();
    const due = new Date("2026-12-26T11:45:00.000Z");
    expect(planIpoGmpSlot("2026-12-26").toISOString()).toBe(due.toISOString());
    const result = await scheduleIpoGmpRefresh(fakeDb, due);
    expect(result).toMatchObject({ status: "enqueued", day: "2026-12-26", activeCount: 2, dedupeKey: "ipo:gmp:ipoguru:2026-12-26" });
    expect(createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: [expect.objectContaining({ kind: "ipo.gmp.refresh", dedupeKey: "ipo:gmp:ipoguru:2026-12-26", payload: { day: "2026-12-26" }, maxAttempts: 3 })],
      skipDuplicates: true,
    }));
    expect(await scheduleIpoGmpRefresh(fakeDb, due, { configured: false })).toMatchObject({ status: "unconfigured" });
  });

  it("does not schedule when no Mainboard issue is inside its bidding window", async () => {
    const fakeDb = { ipoIssue: { count: vi.fn().mockResolvedValue(0) }, job: { createMany: vi.fn() } } as unknown as PrismaClient;
    expect(await scheduleIpoGmpRefresh(fakeDb, new Date("2026-12-26T11:45:00.000Z"))).toMatchObject({ status: "no_active_mainboard" });
  });
});
