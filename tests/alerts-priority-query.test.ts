import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client";
import { getFrontendAlerts } from "../src/lib/dashboard/alerts";
import { getAlertSummary } from "../src/lib/dashboard/alerts";
import { setReadState } from "../src/lib/dashboard/read-state";

const run = promisify(execFile);
let engine: PGlite;
let server: PGLiteSocketServer;
let db: PrismaClient;
let databaseUrl: string;

async function migrate() {
  return run(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: databaseUrl }, timeout: 30000,
  });
}

beforeAll(async () => {
  engine = await PGlite.create();
  server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1", maxConnections: 4 });
  await server.start();
  databaseUrl = `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`;
  await migrate();
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }), log: [] });
}, 40000);

afterAll(async () => {
  await db?.$disconnect();
  await server?.stop();
  await engine?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE research_allowance_uses, universe_imports, daily_briefings, feed_items, instruments, announcements, signals, signal_evidence,
    analyses, alerts, delivery_attempts, jobs, polling_checkpoints, feedback, watchlist_entries,
    performance_outcomes, workspace_preferences, read_states, research_feedback CASCADE`;
});

let sequence = 0;
const now = new Date("2026-11-05T12:00:00Z");

async function addAlert(instrumentId: string, input: {
  title: string;
  description: string | null;
  source?: string;
  publishedAt?: Date | null;
  discoveredAt?: Date;
  classification?: "INVESTIGATE" | "WATCH" | "IGNORE";
  summary?: string;
}) {
  sequence++;
  const item = await db.feedItem.create({ data: {
    source: input.source ?? "nse-announcements-rss",
    sourceId: `alert-fixture-${sequence}`,
    title: input.title,
    description: input.description,
    url: `https://example.com/alert-fixture-${sequence}`,
    instrumentId,
    matchStatus: "matched",
    matchCheckedAt: now,
    relevanceStatus: "keep",
    relevanceReason: "fixture",
    relevanceRuleVersion: "fixture-v1",
    relevanceCheckedAt: now,
    publishedAt: input.publishedAt === undefined ? now : input.publishedAt,
    discoveredAt: input.discoveredAt ?? now,
  } });
  const research = await db.feedResearch.create({ data: {
    feedItemId: item.id,
    provider: "fixture",
    model: "fixture",
    promptVersion: "fixture-v1",
    inputHash: `fixture-hash-${sequence}`,
    inputSnapshot: {},
    classification: input.classification ?? "INVESTIGATE",
    summary: input.summary ?? "AI fixture summary claiming Top priority is not evidence.",
    significance: "AI fixture significance is not evidence.",
    risks: ["Unverified"],
    uncertainties: ["Missing context"],
    evidence: [],
  } });
  return { item, research };
}

async function instrument() {
  return db.instrument.create({ data: { exchange: "NSE", symbol: "EXAMPLE", name: "Example Limited", active: true, inUniverse: true } });
}

const contractDescription = "Example Limited has secured a confirmed contract worth Rs 240 crore from NTPC. The contract represents 12% of FY26 consolidated revenue and is to be executed over 18 months.";
const growthDescription = "Example Limited reported unaudited financial results for the quarter ended September 30, 2026. Operating profit grew 35% to Rs 210 crore. Operating margin expanded from 12% to 15%. Operating cash flow improved to Rs 250 crore from Rs 180 crore.";

describe("Alerts priority, ordering and preserved contracts", () => {
  it("puts qualifying recent official cases first without duplicating regular alerts, briefings or stale/news/AI-only items", async () => {
    const stock = await instrument();
    const topContract = await addAlert(stock.id, {
      title: "Example Limited secured material contract",
      description: contractDescription,
      publishedAt: new Date("2026-11-04T10:00:00Z"),
      discoveredAt: new Date("2026-11-05T08:00:00Z"),
    });
    const topGrowth = await addAlert(stock.id, {
      title: "Example Limited Financial Results",
      description: growthDescription,
      publishedAt: new Date("2026-11-05T05:00:00Z"),
      discoveredAt: new Date("2026-11-05T07:00:00Z"),
    });
    const staleTopLike = await addAlert(stock.id, {
      title: "Example Limited stale contract",
      description: contractDescription,
      publishedAt: new Date("2026-10-20T05:00:00Z"),
      discoveredAt: new Date("2026-11-05T10:30:00Z"),
    });
    const newsTopLike = await addAlert(stock.id, {
      title: "Example Limited news contract",
      description: contractDescription,
      source: "news-search:google",
      publishedAt: new Date("2026-11-05T06:00:00Z"),
      discoveredAt: new Date("2026-11-05T11:30:00Z"),
    });
    const regularNewest = await addAlert(stock.id, {
      title: "Example Limited update",
      description: "Example Limited has informed the Exchange about a board meeting.",
      publishedAt: new Date("2026-11-05T09:00:00Z"),
      discoveredAt: new Date("2026-11-05T11:00:00Z"),
    });
    const regularOlder = await addAlert(stock.id, {
      title: "Example Limited older update",
      description: "Example Limited has informed the Exchange about an investor presentation.",
      publishedAt: new Date("2026-11-04T09:00:00Z"),
      discoveredAt: new Date("2026-11-05T09:00:00Z"),
    });
    await db.dailyBriefing.create({ data: {
      kind: "morning",
      sessionDate: new Date("2026-11-05T00:00:00Z"),
      reportVersion: "fixture-v1",
      cutoffAt: new Date("2026-11-05T03:15:00Z"),
      windowStart: new Date("2026-11-04T10:00:00Z"),
      generatedAt: new Date("2026-11-05T03:15:00Z"),
      content: {},
      markdown: "Fixture briefing",
    } });

    const result = await getFrontendAlerts(db, { read: "all", page: 1 }, now);
    expect(result.total).toBe(7);
    expect(result.topTotal).toBe(2);
    expect(result.items.map((item) => item.id)).toEqual([
      topContract.item.id,
      topGrowth.item.id,
      newsTopLike.item.id,
      regularNewest.item.id,
      staleTopLike.item.id,
      regularOlder.item.id,
      expect.any(String),
    ]);
    expect(result.items.slice(0, 2).map((item) => item.priorityCategory)).toEqual(["material_contract", "operations_growth"]);
    expect(result.items.slice(0, 2).every((item) => item.isTopPriority)).toBe(true);
    expect(result.items.slice(2).every((item) => !item.isTopPriority)).toBe(true);
    expect(result.items[6].kind).toBe("briefing");
    expect(await getAlertSummary(db)).toEqual({ total: 7, unread: 7 });

    expect((await setReadState(db, { kind: "announcement", id: topContract.item.id, version: topContract.research.id, state: "read" })).ok).toBe(true);
    const unread = await getFrontendAlerts(db, { read: "unread", page: 1 }, now);
    expect(unread.total).toBe(6);
    expect(unread.topTotal).toBe(1);
    expect(unread.items.some((item) => item.id === topContract.item.id)).toBe(false);
    const read = await getFrontendAlerts(db, { read: "read", page: 1 }, now);
    expect(read.total).toBe(1);
    expect(read.topTotal).toBe(1);
    expect(read.items[0]).toMatchObject({ id: topContract.item.id, isTopPriority: true, priorityCategory: "material_contract", isRead: true });
    expect(await getAlertSummary(db)).toEqual({ total: 7, unread: 6 });
  });

  it("paginates Top priority first and regular alerts newest first without duplicates or an arbitrary investigation cap", async () => {
    const stock = await instrument();
    const top = await addAlert(stock.id, {
      title: "Example Limited material contract",
      description: contractDescription,
      publishedAt: new Date("2026-11-04T10:00:00Z"),
      discoveredAt: new Date("2026-11-05T01:00:00Z"),
    });
    for (let index = 0; index < 27; index++) {
      const discoveredAt = new Date(Date.parse("2026-11-05T02:00:00Z") + index * 60000);
      await addAlert(stock.id, {
        title: `Example Limited update ${index}`,
        description: `Example Limited has informed the Exchange about update ${index}.`,
        publishedAt: discoveredAt,
        discoveredAt,
      });
    }
    const first = await getFrontendAlerts(db, { read: "all", page: 1 }, now);
    const second = await getFrontendAlerts(db, { read: "all", page: 2 }, now);
    expect(first.total).toBe(28);
    expect(first.topTotal).toBe(1);
    expect(first.items).toHaveLength(25);
    expect(second.items).toHaveLength(3);
    expect(first.items[0].id).toBe(top.item.id);
    expect(first.items[0].isTopPriority).toBe(true);
    const combined = [...first.items, ...second.items];
    expect(new Set(combined.map((item) => `${item.kind}:${item.id}`)).size).toBe(28);
    const regularRecorded = combined.slice(1).map((item) => new Date(item.recordedAt).getTime());
    expect(regularRecorded).toEqual([...regularRecorded].sort((a, b) => b - a));
  });
});
