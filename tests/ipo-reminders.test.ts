import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PrismaClient } from "../src/generated/prisma/client";
import {
  getIpoFollowState,
  getIpoReminders,
  isIpoReminderDeadlineEligible,
  refreshIpoReminders,
  scheduleIpoReminderRefresh,
  setIpoFollow,
  setIpoReminderReadState,
} from "../src/lib/ipo/reminders";
import { createJobHandlers, validateJobPayload } from "../src/lib/jobs/handlers";
import { runJobOnce } from "../src/lib/jobs/runner";

const run = promisify(execFile);
let engine: PGlite;
let server: PGLiteSocketServer;
let db: PrismaClient;
let databaseUrl: string;

async function migrate() {
  return run(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: databaseUrl }, timeout: 50000,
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
  await db.$executeRaw`TRUNCATE ipo_reminder_read_states, ipo_follows, ipo_reminder_events,
    ipo_issue_reminder_states, ipo_reminder_engine_states, ipo_issue_sources, ipo_issues, jobs CASCADE`;
});

function date(iso: string) {
  return new Date(`${iso}T00:00:00.000Z`);
}

let issueSequence = 0;

async function createIssue(options: {
  name?: string;
  board?: "Mainboard" | "SME";
  open?: string;
  close?: string;
  reconciliationStatus?: "confirmed" | "single_source" | "conflict" | "missing";
  reconciliationReason?: string | null;
} = {}) {
  issueSequence++;
  const open = options.open ?? "2026-12-28";
  const close = options.close ?? "2026-12-30";
  const name = options.name ?? `Reminder Issue ${issueSequence}`;
  return db.ipoIssue.create({
    data: {
      sourceId: `reminder-${issueSequence}`,
      name,
      board: options.board ?? "Mainboard",
      exchanges: ["NSE", "BSE"],
      dates: {
        open,
        close,
        allotment: null,
        allotment_expected: null,
        listing: null,
        listing_expected: null,
      },
      openDate: date(open),
      closeDate: date(close),
      sourceStatus: "upcoming",
      provenance: "rahulgokhale-ipos-v1",
      reconciliationStatus: options.reconciliationStatus ?? "single_source",
      reconciliationReason: options.reconciliationReason === undefined ? "ONLY_RAHULGOKHALE" : options.reconciliationReason,
    },
  });
}

describe("IPO reminder event sweep", () => {
  it("baselines existing issues without flooding and then emits new dated Mainboard issues only", async () => {
    await createIssue({ name: "Baselined Mainboard" });
    await createIssue({ name: "Baselined SME", board: "SME" });

    const baseline = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:00:00.000Z") });
    expect(baseline).toMatchObject({ day: "2026-12-26", baseline: true, evaluatedIssues: 2, createdEvents: 0, expiredEvents: 0 });
    expect(await db.ipoReminderEvent.count()).toBe(0);
    expect(await db.ipoIssueReminderState.count()).toBe(2);

    const steady = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:05:00.000Z") });
    expect(steady).toMatchObject({ baseline: false, createdEvents: 0 });

    const newMainboard = await createIssue({ name: "Newly Dated Mainboard", open: "2026-12-29", close: "2026-12-31" });
    await createIssue({ name: "Newly Dated SME", board: "SME", open: "2026-12-29", close: "2026-12-31" });
    await createIssue({
      name: "Missing Mainboard",
      reconciliationStatus: "missing",
      reconciliationReason: "MISSING_FROM_SOURCES",
    });

    const sweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T04:00:00.000Z") });
    expect(sweep).toMatchObject({ baseline: false, evaluatedIssues: 5, createdEvents: 1 });
    const events = await db.ipoReminderEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      issueId: newMainboard.id,
      eventType: "new_dated_issue",
      board: "Mainboard",
      sourceConflict: false,
      title: "Newly Dated Mainboard — new dated IPO",
    });
    expect(events[0]?.detail).toContain("2026-12-29 to 2026-12-31 (IST dates)");
    expect(events[0]?.dedupeKey).toBe(`${newMainboard.id}/new_dated_issue/${events[0]?.scheduleVersion}/2026-12-26`);

    const restart = await refreshIpoReminders(db, { at: new Date("2026-12-26T04:01:00.000Z") });
    expect(restart).toMatchObject({ baseline: false, createdEvents: 0 });
    expect(await db.ipoReminderEvent.count()).toBe(1);
  });

  it("detects date changes and source-conflict flags with schedule versions and no duplicates", async () => {
    const issue = await createIssue({ name: "Date Change Limited", open: "2026-12-28", close: "2026-12-30" });
    await refreshIpoReminders(db, { at: new Date("2026-12-26T03:00:00.000Z") });

    await db.ipoIssue.update({
      where: { id: issue.id },
      data: {
        openDate: date("2026-12-29"),
        closeDate: date("2026-12-31"),
        dates: { open: "2026-12-29", close: "2026-12-31", allotment: null, allotment_expected: null, listing: null, listing_expected: null },
      },
    });
    const changed = await refreshIpoReminders(db, { at: new Date("2026-12-26T04:00:00.000Z") });
    expect(changed.createdEvents).toBe(1);
    const first = await db.ipoReminderEvent.findFirstOrThrow({ orderBy: { createdAt: "asc" } });
    expect(first).toMatchObject({
      issueId: issue.id,
      eventType: "date_changed",
      sourceConflict: false,
      title: "Date Change Limited — bidding dates changed",
    });
    expect(first.detail).toContain("Bidding window is now 2026-12-29 to 2026-12-31 (IST dates).");
    expect(first.detail).toContain("Previously 2026-12-28 to 2026-12-30.");

    const duplicate = await refreshIpoReminders(db, { at: new Date("2026-12-26T04:05:00.000Z") });
    expect(duplicate.createdEvents).toBe(0);
    expect(await db.ipoReminderEvent.count()).toBe(1);

    await db.ipoIssue.update({
      where: { id: issue.id },
      data: { reconciliationStatus: "conflict", reconciliationReason: "DATES_CONFLICT" },
    });
    const conflict = await refreshIpoReminders(db, { at: new Date("2026-12-26T05:00:00.000Z") });
    expect(conflict.createdEvents).toBe(1);
    const events = await db.ipoReminderEvent.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    expect(events).toHaveLength(2);
    const flagged = events.find((event) => event.sourceConflict);
    expect(flagged).toMatchObject({
      issueId: issue.id,
      eventType: "date_changed",
      sourceConflict: true,
      title: "Date Change Limited — bidding dates flagged (sources disagree)",
    });
    expect(flagged?.detail).toContain("Sources disagree on the bidding dates; verify the official schedule.");
    expect(flagged?.dedupeKey).not.toBe(first.dedupeKey);

    const conflictRestart = await refreshIpoReminders(db, { at: new Date("2026-12-26T05:05:00.000Z") });
    expect(conflictRestart.createdEvents).toBe(0);

    await db.ipoIssue.update({
      where: { id: issue.id },
      data: { reconciliationStatus: "confirmed", reconciliationReason: "SOURCES_AGREE" },
    });
    const resolved = await refreshIpoReminders(db, { at: new Date("2026-12-26T06:00:00.000Z") });
    expect(resolved.createdEvents).toBe(0);
    expect(await db.ipoReminderEvent.count()).toBe(2);
  });

  it("keeps deadline reminders off until the workspace follows, includes SME choice, and separates read state", async () => {
    const mainTomorrow = await createIssue({ name: "Main Opens Tomorrow", open: "2026-12-27", close: "2026-12-28" });
    const mainClosesToday = await createIssue({ name: "Main Closes Today", open: "2026-12-25", close: "2026-12-26" });
    const smeTomorrow = await createIssue({ name: "SME Opens Tomorrow", board: "SME", open: "2026-12-27", close: "2026-12-28" });
    const otherOwnerOnly = await createIssue({ name: "Other Owner Issue", open: "2026-12-27", close: "2026-12-28" });

    await refreshIpoReminders(db, { at: new Date("2026-12-26T01:00:00.000Z") });
    const noFollowSweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:00:00.000Z") });
    expect(noFollowSweep.createdEvents).toBe(0);

    await db.ipoFollow.create({ data: { ownerKey: "other-owner", issueId: otherOwnerOnly.id } });
    expect(await setIpoFollow(db, { issueId: mainTomorrow.id, followed: true })).toMatchObject({ ok: true });
    expect(await setIpoFollow(db, { issueId: mainClosesToday.id, followed: true })).toMatchObject({ ok: true });
    expect(await setIpoFollow(db, { issueId: smeTomorrow.id, followed: true })).toMatchObject({ ok: true });
    expect(await getIpoFollowState(db, mainTomorrow.id)).toBe(true);
    expect(await db.ipoFollow.findMany({ where: { ownerKey: "workspace-owner" }, select: { issueId: true } }))
      .toHaveLength(3);

    const deadlineSweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:30:00.000Z") });
    expect(deadlineSweep.createdEvents).toBe(3);
    const deadlineEvents = await db.ipoReminderEvent.findMany({ orderBy: { eventType: "asc" } });
    expect(deadlineEvents).toHaveLength(3);
    expect(deadlineEvents.some((event) => event.issueId === otherOwnerOnly.id)).toBe(false);
    const closesToday = deadlineEvents.find((event) => event.eventType === "closes_today");
    expect(closesToday).toMatchObject({
      issueId: mainClosesToday.id,
      eventType: "closes_today",
      board: "Mainboard",
      eventDay: date("2026-12-26"),
      scheduledFor: new Date("2026-12-26T03:00:00.000Z"),
    });
    expect(closesToday?.detail).toContain("Closing time is not stated in the source.");
    const smeEvent = deadlineEvents.find((event) => event.issueId === smeTomorrow.id);
    expect(smeEvent).toMatchObject({ eventType: "opens_tomorrow", board: "SME" });
    expect(smeEvent?.title).toBe("SME Opens Tomorrow opens tomorrow");

    const beforeEntry = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T02:30:00.000Z"));
    expect(beforeEntry.items).toHaveLength(0);
    const afterEntry = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:01:00.000Z"));
    expect(afterEntry).toMatchObject({ board: "mainboard", total: 2, unread: 2 });
    expect(afterEntry.items.map((item) => item.eventType).sort()).toEqual(["closes_today", "opens_tomorrow"]);
    const smeList = await getIpoReminders(db, { board: "sme" }, new Date("2026-12-26T03:01:00.000Z"));
    expect(smeList).toMatchObject({ board: "sme", total: 1, unread: 1 });
    expect(smeList.items[0]).toMatchObject({ issueId: smeTomorrow.id, eventType: "opens_tomorrow", board: "SME" });

    const eventId = afterEntry.items[0]!.id;
    expect(await setIpoReminderReadState(db, { eventId, state: "read" })).toMatchObject({ ok: true });
    expect(await db.readState.count()).toBe(0);
    const readList = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:02:00.000Z"));
    expect(readList.unread).toBe(1);
    expect(readList.items.some((item) => item.id === eventId && item.isRead)).toBe(true);
    expect(await setIpoReminderReadState(db, { eventId, state: "unread" })).toMatchObject({ ok: true });
    expect((await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:03:00.000Z"))).unread).toBe(2);

    expect(await setIpoReminderReadState(db, { eventId: "not-a-uuid", state: "read" })).toMatchObject({ ok: false });
    expect(await setIpoFollow(db, { issueId: "not-a-uuid", followed: true })).toMatchObject({ ok: false });
    expect(await setIpoFollow(db, { issueId: "00000000-0000-4000-8000-000000000000", followed: true })).toMatchObject({ ok: false });

    expect(await setIpoFollow(db, { issueId: mainClosesToday.id, followed: false })).toMatchObject({ ok: true });
    const afterUnfollow = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:04:00.000Z"));
    expect(afterUnfollow.items.map((item) => item.issueId)).toEqual([mainTomorrow.id]);
    expect(await db.ipoFollow.findUnique({
      where: { ownerKey_issueId: { ownerKey: "other-owner", issueId: otherOwnerOnly.id } },
    })).not.toBeNull();
  });

  it("expires prior-day deadline notices and hides them before the next sweep while retaining awareness history", async () => {
    const followed = await createIssue({ name: "Rollover Followed", open: "2026-12-25", close: "2026-12-26" });
    await refreshIpoReminders(db, { at: new Date("2026-12-26T01:00:00.000Z") });
    await setIpoFollow(db, { issueId: followed.id, followed: true });
    const awarenessIssue = await createIssue({ name: "Awareness Persists", open: "2026-12-28", close: "2026-12-29" });

    const sweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:30:00.000Z") });
    expect(sweep.createdEvents).toBe(2);
    const deadline = await db.ipoReminderEvent.findFirstOrThrow({ where: { eventType: "closes_today" } });
    const awareness = await db.ipoReminderEvent.findFirstOrThrow({
      where: { eventType: "new_dated_issue", issueId: awarenessIssue.id },
    });

    const beforeSweep = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-27T03:00:00.000Z"));
    expect(beforeSweep.items.map((item) => item.id)).toEqual([awareness.id]);
    expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: deadline.id } })).expiredAt).toBeNull();

    const nextDay = await refreshIpoReminders(db, { at: new Date("2026-12-27T03:00:00.000Z") });
    expect(nextDay).toMatchObject({ createdEvents: 0, expiredEvents: 1 });
    expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: deadline.id } })).expiredAt).not.toBeNull();
    expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: awareness.id } })).expiredAt).toBeNull();
    const afterSweep = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-27T03:01:00.000Z"));
    expect(afterSweep.items.map((item) => item.id)).toEqual([awareness.id]);
  });

  it("hides and expires followed deadline notices when the issue becomes missing before the sweep", async () => {
    const issue = await createIssue({ name: "Missing Status Deadline", open: "2026-12-27", close: "2026-12-28" });
    await refreshIpoReminders(db, { at: new Date("2026-12-26T01:00:00.000Z") });
    await setIpoFollow(db, { issueId: issue.id, followed: true });
    const sweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:30:00.000Z") });
    expect(sweep.createdEvents).toBe(1);
    const event = await db.ipoReminderEvent.findFirstOrThrow({ where: { eventType: "opens_tomorrow" } });

    await db.ipoIssue.update({
      where: { id: issue.id },
      data: { reconciliationStatus: "missing", reconciliationReason: "MISSING_FROM_SOURCES" },
    });
    const beforeSweep = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:01:00.000Z"));
    expect(beforeSweep.items).toHaveLength(0);
    expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: event.id } })).expiredAt).toBeNull();

    const next = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:05:00.000Z") });
    expect(next).toMatchObject({ createdEvents: 0, expiredEvents: 1 });
    expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: event.id } })).expiredAt).not.toBeNull();
    expect((await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:06:00.000Z"))).items).toHaveLength(0);
  });

  it("hides and expires followed deadline notices when stored issue dates become invalid before the sweep", async () => {
    expect(isIpoReminderDeadlineEligible({
      reconciliationStatus: "single_source",
      openDate: new Date("invalid"),
      closeDate: date("2026-12-28"),
    })).toBe(false);
    const issue = await createIssue({ name: "Invalid Dates Deadline", open: "2026-12-27", close: "2026-12-28" });
    await refreshIpoReminders(db, { at: new Date("2026-12-26T01:00:00.000Z") });
    await setIpoFollow(db, { issueId: issue.id, followed: true });
    const sweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:30:00.000Z") });
    expect(sweep.createdEvents).toBe(1);
    const event = await db.ipoReminderEvent.findFirstOrThrow({ where: { eventType: "opens_tomorrow" } });

    await db.$executeRawUnsafe('ALTER TABLE "ipo_issues" DROP CONSTRAINT "ipo_issues_date_order"');
    try {
      await db.$executeRawUnsafe(
        `UPDATE "ipo_issues" SET "open_date" = DATE '2026-12-30', "close_date" = DATE '2026-12-28' WHERE "id" = '${issue.id}'::uuid`,
      );
      const beforeSweep = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:01:00.000Z"));
      expect(beforeSweep.items).toHaveLength(0);
      expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: event.id } })).expiredAt).toBeNull();

      const next = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:05:00.000Z") });
      expect(next).toMatchObject({ createdEvents: 0, expiredEvents: 1 });
      expect((await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: event.id } })).expiredAt).not.toBeNull();
      expect((await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:06:00.000Z"))).items).toHaveLength(0);
    } finally {
      await db.$executeRawUnsafe('UPDATE "ipo_issues" SET "open_date" = "close_date" WHERE "open_date" > "close_date"');
      await db.$executeRawUnsafe(
        'ALTER TABLE "ipo_issues" ADD CONSTRAINT "ipo_issues_date_order" CHECK ("open_date" <= "close_date")',
      );
    }
  });

  it("expires old-schedule deadline notices when dates change and creates a new version", async () => {
    const issue = await createIssue({ name: "Moved Deadline", open: "2026-12-27", close: "2026-12-28" });
    await refreshIpoReminders(db, { at: new Date("2026-12-26T01:00:00.000Z") });
    await setIpoFollow(db, { issueId: issue.id, followed: true });
    const firstSweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T02:00:00.000Z") });
    expect(firstSweep.createdEvents).toBe(1);
    const oldEvent = await db.ipoReminderEvent.findFirstOrThrow({ where: { eventType: "opens_tomorrow" } });
    const oldVersion = oldEvent.scheduleVersion;

    await db.ipoIssue.update({
      where: { id: issue.id },
      data: {
        openDate: date("2026-12-28"),
        closeDate: date("2026-12-30"),
        dates: { open: "2026-12-28", close: "2026-12-30", allotment: null, allotment_expected: null, listing: null, listing_expected: null },
      },
    });
    const secondSweep = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:00:00.000Z") });
    expect(secondSweep.createdEvents).toBe(1);
    expect(secondSweep.expiredEvents).toBe(1);
    const oldAfter = await db.ipoReminderEvent.findUniqueOrThrow({ where: { id: oldEvent.id } });
    expect(oldAfter.expiredAt).not.toBeNull();
    const dateChanged = await db.ipoReminderEvent.findFirstOrThrow({ where: { eventType: "date_changed" } });
    expect(dateChanged.scheduleVersion).not.toBe(oldVersion);
    expect(dateChanged.dedupeKey).toBe(`${issue.id}/date_changed/${dateChanged.scheduleVersion}/2026-12-26`);

    const visible = await getIpoReminders(db, { board: "mainboard" }, new Date("2026-12-26T03:01:00.000Z"));
    expect(visible.items.map((item) => item.eventType)).toEqual(["date_changed"]);
    expect(visible.items.some((item) => item.id === oldEvent.id)).toBe(false);

    const again = await refreshIpoReminders(db, { at: new Date("2026-12-26T03:05:00.000Z") });
    expect(again).toMatchObject({ createdEvents: 0, expiredEvents: 0 });
    expect(await db.ipoReminderEvent.count()).toBe(2);
  });
});

describe("IPO reminder jobs", () => {
  it("validates the reminder job payload and schedules one durable IST-day job", async () => {
    expect(validateJobPayload("ipo.reminders.refresh", {})).toEqual({});
    expect(() => validateJobPayload("ipo.reminders.refresh", { extra: true })).toThrow("INVALID_JOB_PAYLOAD");

    const beforeEntry = new Date("2026-12-26T02:00:00.000Z");
    const scheduled = await scheduleIpoReminderRefresh(db, beforeEntry);
    expect(scheduled).toMatchObject({
      status: "enqueued",
      day: "2026-12-26",
      dedupeKey: "ipo:reminders:2026-12-26",
      runAfter: new Date("2026-12-26T03:00:00.000Z"),
    });
    const duplicate = await scheduleIpoReminderRefresh(db, new Date("2026-12-26T02:05:00.000Z"));
    expect(duplicate.status).toBe("already_scheduled");
    const job = await db.job.findUniqueOrThrow({ where: { dedupeKey: "ipo:reminders:2026-12-26" } });
    expect(job).toMatchObject({ kind: "ipo.reminders.refresh", payload: {}, maxAttempts: 4 });

    const afterEntry = await scheduleIpoReminderRefresh(db, new Date("2026-12-27T04:00:00.000Z"));
    expect(afterEntry).toMatchObject({
      status: "enqueued",
      day: "2026-12-27",
      dedupeKey: "ipo:reminders:2026-12-27",
      runAfter: new Date("2026-12-27T04:00:00.000Z"),
    });

    await db.job.create({
      data: {
        kind: "ipo.reminders.refresh",
        dedupeKey: "test:reminders:run-once",
        payload: {},
        runAfter: new Date(0),
      },
    });
    const result = await runJobOnce(db, "test-worker", createJobHandlers(db));
    expect(result).toMatchObject({ status: "succeeded", kind: "ipo.reminders.refresh" });
    const engineState = await db.ipoReminderEngineState.findUnique({ where: { key: "ipo-reminders-v1" } });
    expect(engineState?.baselineAt).toBeInstanceOf(Date);
  });
});
