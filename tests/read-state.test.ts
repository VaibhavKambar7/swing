import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client";
import { getAlertSummary, getFrontendAlerts } from "../src/lib/dashboard/alerts";
import { getBriefings, getInbox, getReport, getResearchDetail, getUnreadCounts, inboxFiltersSchema } from "../src/lib/dashboard/queries";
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

const now = new Date("2026-11-05T12:00:00Z");
let sequence = 0;

async function addAnnouncement() {
  sequence++;
  const instrument = await db.instrument.create({ data: { exchange: "NSE", symbol: `STOCK${sequence}`, name: "Example", active: true, inUniverse: true } });
  const item = await db.feedItem.create({ data: {
    source: "nse-announcements-rss", sourceId: `read-fixture-${sequence}`, title: "Example board meeting update",
    description: "Example has informed the Exchange about a board meeting.", url: `https://example.com/read-${sequence}`,
    instrumentId: instrument.id, matchStatus: "matched", matchCheckedAt: now, relevanceStatus: "keep",
    relevanceReason: "fixture", relevanceRuleVersion: "fixture-v1", relevanceCheckedAt: now,
    publishedAt: now, discoveredAt: now,
  } });
  const research = await db.feedResearch.create({ data: {
    feedItemId: item.id, provider: "fixture", model: "fixture", promptVersion: "fixture-v1", inputHash: `hash-${sequence}`,
    inputSnapshot: {}, classification: "INVESTIGATE", summary: "Fixture assessment", significance: "Fixture",
    risks: [], uncertainties: [], evidence: [], createdAt: now,
  } });
  return { instrument, item, research };
}

async function addBriefing() {
  return db.dailyBriefing.create({ data: {
    kind: "morning", sessionDate: new Date("2026-11-05"), reportVersion: "fixture-v1",
    cutoffAt: new Date("2026-11-05T03:15:00Z"), windowStart: new Date("2026-11-04T10:00:00Z"),
    generatedAt: new Date("2026-11-05T03:15:00Z"), content: {}, markdown: "Fixture briefing",
  } });
}

async function addPostOpenAssessment(briefingId: string, instrumentId: string) {
  return db.postOpenAssessment.create({ data: {
    sessionDate: new Date("2026-11-05"), morningBriefingId: briefingId, instrumentId,
    rulesVersion: "fixture-v1", inputHash: "fixture-input", status: "CAUTION", reason: "RAPID_POST_OPEN_RISE",
    assessedAt: new Date("2026-11-05T04:00:00Z"), content: {},
  } });
}

describe("version-scoped read state and list behavior", () => {
  it("does not mutate read state while rendering lists or details and keeps read/unread together", async () => {
    const announcement = await addAnnouncement();
    const briefing = await addBriefing();
    const readCount = () => db.readState.count();

    await getFrontendAlerts(db, { read: "all", page: 1 }, now);
    await getInbox(db, inboxFiltersSchema.parse({ scope: "universe" }));
    await getBriefings(db);
    await getResearchDetail(db, "announcement", announcement.item.id);
    await getReport(db, briefing.id);
    await getUnreadCounts(db);
    await getAlertSummary(db);
    expect(await readCount()).toBe(0);

    for (const item of (await getFrontendAlerts(db, { read: "all", page: 1 }, now)).items) {
      expect(item.isRead).toBe(false);
    }

    expect((await setReadState(db, { kind: "announcement", id: announcement.item.id, version: announcement.research.id, state: "read" })).ok).toBe(true);
    const alerts = await getFrontendAlerts(db, { read: "all", page: 1 }, now);
    expect(alerts.items).toHaveLength(2);
    expect(alerts.items.find((item) => item.id === announcement.item.id)).toMatchObject({ isRead: true, readVersion: announcement.research.id });
    expect(alerts.items.find((item) => item.kind === "briefing")).toMatchObject({ isRead: false, readVersion: briefing.id });
    expect((await getInbox(db, inboxFiltersSchema.parse({ scope: "universe" }))).items.find((item) => item.id === announcement.item.id)).toMatchObject({ isRead: true });
    expect((await getFrontendAlerts(db, { read: "unread", page: 1 }, now)).items.some((item) => item.id === announcement.item.id)).toBe(false);
    expect((await getResearchDetail(db, "announcement", announcement.item.id))?.isRead).toBe(true);
    expect((await getUnreadCounts(db)).research).toBe(0);
    expect((await getUnreadCounts(db)).briefings).toBe(1);

    const nextResearch = await db.feedResearch.create({ data: {
      feedItemId: announcement.item.id, provider: "fixture", model: "fixture", promptVersion: "fixture-v2",
      inputHash: `hash-next-${sequence}`, inputSnapshot: {}, classification: "WATCH", summary: "Newer assessment",
      significance: "Fixture", risks: [], uncertainties: [], evidence: [],
      createdAt: new Date("2026-11-05T12:05:00Z"),
    } });
    const changed = await getResearchDetail(db, "announcement", announcement.item.id);
    expect(changed).toMatchObject({ isRead: false, readVersion: nextResearch.id });
    expect((await getFrontendAlerts(db, { read: "all", page: 1 }, now)).items.find((item) => item.id === announcement.item.id)).toMatchObject({ isRead: false, readVersion: nextResearch.id });

    expect((await setReadState(db, { kind: "announcement", id: announcement.item.id, version: announcement.research.id, state: "read" })).ok).toBe(false);
    expect((await setReadState(db, { kind: "announcement", id: announcement.item.id, version: nextResearch.id, state: "read" })).ok).toBe(true);
    expect((await setReadState(db, { kind: "announcement", id: announcement.item.id, version: announcement.research.id, state: "unread" })).ok).toBe(false);
    expect((await getResearchDetail(db, "announcement", announcement.item.id))?.isRead).toBe(true);
  });

  it("scopes briefing read state to the latest post-open assessment when assessments exist", async () => {
    const announcement = await addAnnouncement();
    const briefing = await addBriefing();
    expect((await getBriefings(db))[0]).toMatchObject({ id: briefing.id, isRead: false, readVersion: briefing.id });
    expect((await setReadState(db, { kind: "briefing", id: briefing.id, version: briefing.id, state: "read" })).ok).toBe(true);
    expect((await getBriefings(db))[0]).toMatchObject({ id: briefing.id, isRead: true, readVersion: briefing.id });
    expect((await getUnreadCounts(db)).briefings).toBe(0);

    const assessment = await addPostOpenAssessment(briefing.id, announcement.instrument.id);
    expect((await getBriefings(db))[0]).toMatchObject({ id: briefing.id, isRead: false, readVersion: assessment.id });
    expect((await getReport(db, briefing.id))).toMatchObject({ isRead: false, readVersion: assessment.id });
    expect((await getUnreadCounts(db)).briefings).toBe(1);
    expect((await getFrontendAlerts(db, { read: "all", page: 1 }, now)).items.find((item) => item.kind === "briefing")).toMatchObject({ isRead: false, readVersion: assessment.id });

    expect((await setReadState(db, { kind: "briefing", id: briefing.id, version: briefing.id, state: "read" })).ok).toBe(false);
    expect((await setReadState(db, { kind: "briefing", id: briefing.id, version: assessment.id, state: "read" })).ok).toBe(true);
    expect((await getReport(db, briefing.id))).toMatchObject({ isRead: true, readVersion: assessment.id });
    expect((await getUnreadCounts(db)).briefings).toBe(0);
    expect((await setReadState(db, { kind: "briefing", id: briefing.id, version: briefing.id, state: "unread" })).ok).toBe(false);
    expect((await getReport(db, briefing.id))?.isRead).toBe(true);
    expect((await setReadState(db, { kind: "briefing", id: briefing.id, version: assessment.id, state: "unread" })).ok).toBe(true);
    expect((await getReport(db, briefing.id))?.isRead).toBe(false);
  });
});
