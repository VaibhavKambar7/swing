import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import { WORKSPACE_OWNER, type ReadActionState } from "../dashboard/read-state";

export const IPO_REMINDER_ENGINE_KEY = "ipo-reminders-v1";
export const IPO_REMINDER_DEADLINE_TIME_IST = "08:30";
export const IPO_REMINDER_AWARENESS_TYPES = ["new_dated_issue", "date_changed"] as const;
export const IPO_REMINDER_DEADLINE_TYPES = ["opens_tomorrow", "closes_today"] as const;
export type IpoReminderEventType =
  | (typeof IPO_REMINDER_AWARENESS_TYPES)[number]
  | (typeof IPO_REMINDER_DEADLINE_TYPES)[number];
export type IpoReminderBoard = "mainboard" | "sme";

const ipoReminderBoardSchema = z.enum(["mainboard", "sme"]);
export const ipoReminderListSchema = z.object({
  board: ipoReminderBoardSchema.default("mainboard"),
  limit: z.coerce.number().int().min(1).max(20).default(8),
}).strict();
export const ipoFollowSchema = z.object({
  issueId: z.string().uuid(),
  followed: z.boolean(),
}).strict();
export const ipoReminderReadSchema = z.object({
  eventId: z.string().uuid(),
  state: z.enum(["read", "unread"]),
}).strict();

export type IpoReminderView = {
  id: string;
  issueId: string;
  eventType: IpoReminderEventType;
  eventDay: string;
  title: string;
  detail: string;
  board: string;
  sourceConflict: boolean;
  openDate: string;
  closeDate: string;
  scheduledFor: Date;
  isRead: boolean;
  readAt: Date | null;
};

export type IpoReminderList = {
  board: IpoReminderBoard;
  items: IpoReminderView[];
  total: number;
  unread: number;
};

export type IpoReminderRefreshResult = {
  day: string;
  baseline: boolean;
  evaluatedIssues: number;
  createdEvents: number;
  expiredEvents: number;
};

type IssueScheduleRecord = {
  id: string;
  name: string;
  board: string;
  openDate: Date;
  closeDate: Date;
  reconciliationStatus: string;
  reconciliationReason: string | null;
};

type ReminderStateRecord = {
  issueId: string;
  board: string;
  scheduleVersion: string;
  openDate: Date;
  closeDate: Date;
  reconciliationStatus: string;
  reconciliationReason: string | null;
};

function marketDayDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function isoDay(value: Date | string): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function addIstDays(day: string, days: number): string {
  const date = marketDayDate(day);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function ipoReminderDeadlineAt(day: string): Date {
  return new Date(`${day}T${IPO_REMINDER_DEADLINE_TIME_IST}:00+05:30`);
}

function hasValidDates(issue: { openDate: Date; closeDate: Date }): boolean {
  if (!Number.isFinite(issue.openDate.getTime()) || !Number.isFinite(issue.closeDate.getTime())) return false;
  return isoDay(issue.openDate) <= isoDay(issue.closeDate);
}

export function isIpoReminderDeadlineEligible(issue: {
  reconciliationStatus: string;
  openDate: Date;
  closeDate: Date;
}): boolean {
  return issue.reconciliationStatus !== "missing" && hasValidDates(issue);
}

function hasDateConflict(issue: { reconciliationStatus: string; reconciliationReason: string | null }): boolean {
  return issue.reconciliationStatus === "conflict" && (issue.reconciliationReason ?? "").includes("DATES");
}

export function ipoReminderScheduleVersion(issue: {
  board: string;
  openDate: Date;
  closeDate: Date;
  reconciliationStatus: string;
  reconciliationReason: string | null;
}): string {
  const payload = JSON.stringify({
    version: 1,
    board: issue.board,
    openDate: isoDay(issue.openDate),
    closeDate: isoDay(issue.closeDate),
    dateConflict: hasDateConflict(issue),
  });
  return `v1-${createHash("sha256").update(payload).digest("hex").slice(0, 24)}`;
}

function isAwarenessEligible(issue: IssueScheduleRecord): boolean {
  return issue.board === "Mainboard" && issue.reconciliationStatus !== "missing" && hasValidDates(issue);
}

function conflictNote(issue: { reconciliationStatus: string; reconciliationReason: string | null }): string {
  return hasDateConflict(issue) ? " Sources disagree on the bidding dates; verify the official schedule." : "";
}

function createEventData(params: {
  issue: IssueScheduleRecord;
  eventType: IpoReminderEventType;
  eventDay: string;
  scheduleVersion: string;
  scheduledFor: Date;
  title: string;
  detail: string;
}): Prisma.IpoReminderEventCreateManyInput {
  const { issue, eventType, eventDay, scheduleVersion, scheduledFor } = params;
  return {
    issueId: issue.id,
    eventType,
    eventDay: marketDayDate(eventDay),
    scheduleVersion,
    dedupeKey: `${issue.id}/${eventType}/${scheduleVersion}/${eventDay}`,
    board: issue.board,
    title: params.title,
    detail: params.detail,
    openDate: marketDayDate(isoDay(issue.openDate)),
    closeDate: marketDayDate(isoDay(issue.closeDate)),
    sourceConflict: hasDateConflict(issue),
    reconciliationStatus: issue.reconciliationStatus,
    reconciliationReason: issue.reconciliationReason,
    scheduledFor,
  };
}

export async function refreshIpoReminders(
  db: PrismaClient,
  options: { at?: Date } = {},
): Promise<IpoReminderRefreshResult> {
  const at = options.at ?? new Date();
  if (!Number.isFinite(at.getTime())) throw new Error("INVALID_INSTANT");
  const day = marketDate(at);
  const deadlineAt = ipoReminderDeadlineAt(day);
  const tomorrow = addIstDays(day, 1);

  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(584927)`;

    const engineState = await tx.ipoReminderEngineState.findUnique({ where: { key: IPO_REMINDER_ENGINE_KEY } });
    const baseline = !engineState?.baselineAt;
    const issues = await tx.ipoIssue.findMany({
      where: { board: { in: ["Mainboard", "SME"] } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        name: true,
        board: true,
        openDate: true,
        closeDate: true,
        reconciliationStatus: true,
        reconciliationReason: true,
      },
    });
    const states = await tx.ipoIssueReminderState.findMany();
    const stateByIssue = new Map<string, ReminderStateRecord>(states.map((state) => [state.issueId, state]));
    const follows = await tx.ipoFollow.findMany({
      where: { ownerKey: WORKSPACE_OWNER },
      select: { issueId: true },
    });
    const followedIssueIds = new Set(follows.map((follow) => follow.issueId));

    const events: Prisma.IpoReminderEventCreateManyInput[] = [];
    const currentIssueIds = new Set<string>();
    const deadlineIneligibleIssueIds = new Set<string>();

    for (const issue of issues) {
      currentIssueIds.add(issue.id);
      if (!hasValidDates(issue)) {
        deadlineIneligibleIssueIds.add(issue.id);
        continue;
      }
      const scheduleVersion = ipoReminderScheduleVersion(issue);
      const open = isoDay(issue.openDate);
      const close = isoDay(issue.closeDate);
      const stateFields = {
        board: issue.board,
        scheduleVersion,
        openDate: marketDayDate(open),
        closeDate: marketDayDate(close),
        reconciliationStatus: issue.reconciliationStatus,
        reconciliationReason: issue.reconciliationReason,
      };
      const previous = stateByIssue.get(issue.id);

      if (baseline) {
        await tx.ipoIssueReminderState.upsert({
          where: { issueId: issue.id },
          create: {
            issueId: issue.id,
            ...stateFields,
            baselineAt: at,
            lastEvaluatedAt: at,
          },
          update: {
            ...stateFields,
            baselineAt: at,
            lastEvaluatedAt: at,
          },
        });
      } else if (!previous) {
        await tx.ipoIssueReminderState.create({
          data: {
            issueId: issue.id,
            ...stateFields,
            baselineAt: at,
            lastEvaluatedAt: at,
          },
        });
        if (isAwarenessEligible(issue)) {
          events.push(createEventData({
            issue,
            eventType: "new_dated_issue",
            eventDay: day,
            scheduleVersion,
            scheduledFor: at,
            title: `${issue.name} — new dated IPO`,
            detail: `Bidding window ${open} to ${close} (IST dates).${conflictNote(issue)}`,
          }));
        }
      } else if (
        previous.scheduleVersion !== scheduleVersion ||
        previous.board !== issue.board ||
        isoDay(previous.openDate) !== open ||
        isoDay(previous.closeDate) !== close ||
        previous.reconciliationStatus !== issue.reconciliationStatus ||
        (previous.reconciliationReason ?? null) !== issue.reconciliationReason
      ) {
        const previousOpen = isoDay(previous.openDate);
        const previousClose = isoDay(previous.closeDate);
        const previousConflict = hasDateConflict(previous);
        const datesChanged = previousOpen !== open || previousClose !== close;
        const conflictAppeared = hasDateConflict(issue) && !previousConflict;
        if (
          previous.scheduleVersion !== scheduleVersion &&
          isAwarenessEligible(issue) &&
          (datesChanged || conflictAppeared)
        ) {
          const previousText = datesChanged ? ` Previously ${previousOpen} to ${previousClose}.` : "";
          events.push(createEventData({
            issue,
            eventType: "date_changed",
            eventDay: day,
            scheduleVersion,
            scheduledFor: at,
            title: hasDateConflict(issue)
              ? `${issue.name} — bidding dates flagged (sources disagree)`
              : `${issue.name} — bidding dates changed`,
            detail: `Bidding window is now ${open} to ${close} (IST dates).${previousText}${conflictNote(issue)}`,
          }));
        }
        await tx.ipoIssueReminderState.update({
          where: { issueId: issue.id },
          data: { ...stateFields, lastEvaluatedAt: at },
        });
      }
    }

    let expiredCount = 0;
    const missingStateIssueIds = states
      .map((state) => state.issueId)
      .filter((issueId) => !currentIssueIds.has(issueId));
    if (missingStateIssueIds.length > 0) {
      const orphanExpired = await tx.ipoReminderEvent.updateMany({
        where: {
          issueId: { in: missingStateIssueIds },
          eventType: { in: [...IPO_REMINDER_DEADLINE_TYPES] },
          expiredAt: null,
        },
        data: { expiredAt: at },
      });
      expiredCount += orphanExpired.count;
    }

    for (const issue of issues) {
      if (!isIpoReminderDeadlineEligible(issue)) {
        deadlineIneligibleIssueIds.add(issue.id);
        continue;
      }
      if (!followedIssueIds.has(issue.id)) continue;
      const scheduleVersion = ipoReminderScheduleVersion(issue);
      const open = isoDay(issue.openDate);
      const close = isoDay(issue.closeDate);
      if (open === tomorrow) {
        events.push(createEventData({
          issue,
          eventType: "opens_tomorrow",
          eventDay: day,
          scheduleVersion,
          scheduledFor: deadlineAt,
          title: `${issue.name} opens tomorrow`,
          detail: `Bidding opens ${open} (IST date). Deadline reminder for a followed IPO.${conflictNote(issue)}`,
        }));
      }
      if (close === day) {
        events.push(createEventData({
          issue,
          eventType: "closes_today",
          eventDay: day,
          scheduleVersion,
          scheduledFor: deadlineAt,
          title: `${issue.name} closes today`,
          detail: `Bidding closes today, ${close} (IST date). Closing time is not stated in the source. Deadline reminder for a followed IPO.${conflictNote(issue)}`,
        }));
      }
    }

    const created = events.length
      ? await tx.ipoReminderEvent.createMany({ data: events, skipDuplicates: true })
      : { count: 0 };

    expiredCount += Number(await tx.$executeRaw`
      UPDATE ipo_reminder_events AS event
      SET expired_at = ${at}
      FROM ipo_issue_reminder_states AS state
      WHERE event.issue_id = state.issue_id
        AND event.event_type IN ('opens_tomorrow', 'closes_today')
        AND event.expired_at IS NULL
        AND event.schedule_version <> state.schedule_version
    `);
    const rolledOver = await tx.ipoReminderEvent.updateMany({
      where: {
        eventType: { in: [...IPO_REMINDER_DEADLINE_TYPES] },
        expiredAt: null,
        eventDay: { lt: marketDayDate(day) },
      },
      data: { expiredAt: at },
    });
    expiredCount += rolledOver.count;
    if (deadlineIneligibleIssueIds.size > 0) {
      const ineligible = await tx.ipoReminderEvent.updateMany({
        where: {
          issueId: { in: [...deadlineIneligibleIssueIds] },
          eventType: { in: [...IPO_REMINDER_DEADLINE_TYPES] },
          expiredAt: null,
        },
        data: { expiredAt: at },
      });
      expiredCount += ineligible.count;
    }

    await tx.ipoReminderEngineState.upsert({
      where: { key: IPO_REMINDER_ENGINE_KEY },
      create: { key: IPO_REMINDER_ENGINE_KEY, baselineAt: at, updatedAt: at },
      update: { baselineAt: engineState?.baselineAt ?? at, updatedAt: at },
    });

    return {
      day,
      baseline,
      evaluatedIssues: issues.length,
      createdEvents: created.count,
      expiredEvents: expiredCount,
    };
  }, { timeout: 20_000 });
}

export async function scheduleIpoReminderRefresh(db: PrismaClient, at = new Date()) {
  const day = marketDate(at);
  const entryAt = ipoReminderDeadlineAt(day);
  const runAfter = entryAt.getTime() > at.getTime() ? entryAt : at;
  const dedupeKey = `ipo:reminders:${day}`;
  const created = await db.job.createMany({
    data: [{
      kind: "ipo.reminders.refresh",
      dedupeKey,
      payload: {},
      maxAttempts: 4,
      runAfter,
    }],
    skipDuplicates: true,
  });
  return {
    status: created.count ? "enqueued" as const : "already_scheduled" as const,
    day,
    dedupeKey,
    runAfter,
  };
}

type IpoReminderRow = {
  id: string;
  issueId: string;
  eventType: string;
  eventDay: Date | string;
  title: string;
  detail: string;
  board: string;
  sourceConflict: boolean;
  openDate: Date | string;
  closeDate: Date | string;
  scheduledFor: Date | string;
  readAt: Date | string | null;
};

export async function getIpoReminders(
  db: PrismaClient,
  input: unknown = {},
  at = new Date(),
): Promise<IpoReminderList> {
  const parsed = ipoReminderListSchema.parse(input);
  const board = parsed.board;
  const boardValue = board === "sme" ? "SME" : "Mainboard";
  const today = marketDate(at);
  const fromDay = addIstDays(today, -6);
  const referenceAt = Number.isFinite(at.getTime()) ? at : new Date(0);
  const visible = Prisma.sql`
    event.board = ${boardValue}
    AND event.event_day >= ${fromDay}::date
    AND event.scheduled_for <= ${referenceAt}
    AND event.expired_at IS NULL
    AND (
      event.event_type IN ('new_dated_issue', 'date_changed')
      OR (
        event.event_type IN ('opens_tomorrow', 'closes_today')
        AND event.event_day = ${today}::date
        AND issue.reconciliation_status <> 'missing'
        AND issue.open_date <= issue.close_date
        AND EXISTS (
          SELECT 1 FROM ipo_follows follow
          WHERE follow.issue_id = event.issue_id AND follow.owner_key = ${WORKSPACE_OWNER}
        )
      )
    )
  `;
  const [rows, counts] = await db.$transaction([
    db.$queryRaw<IpoReminderRow[]>(Prisma.sql`
      SELECT event.id::text AS id, event.issue_id::text AS "issueId", event.event_type AS "eventType",
        event.event_day AS "eventDay", event.title, event.detail, event.board,
        event.source_conflict AS "sourceConflict", event.open_date AS "openDate",
        event.close_date AS "closeDate", event.scheduled_for AS "scheduledFor",
        read_state.read_at AS "readAt"
      FROM ipo_reminder_events event
      JOIN ipo_issues issue ON issue.id = event.issue_id
      LEFT JOIN ipo_reminder_read_states read_state
        ON read_state.event_id = event.id AND read_state.owner_key = ${WORKSPACE_OWNER}
      WHERE ${visible}
      ORDER BY event.event_day DESC, event.scheduled_for DESC, event.created_at DESC, event.id DESC
      LIMIT ${parsed.limit}
    `),
    db.$queryRaw<{ total: bigint; unread: bigint }[]>(Prisma.sql`
      SELECT count(*)::bigint AS total,
        count(*) FILTER (WHERE read_state.read_at IS NULL)::bigint AS unread
      FROM ipo_reminder_events event
      JOIN ipo_issues issue ON issue.id = event.issue_id
      LEFT JOIN ipo_reminder_read_states read_state
        ON read_state.event_id = event.id AND read_state.owner_key = ${WORKSPACE_OWNER}
      WHERE ${visible}
    `),
  ], { isolationLevel: "RepeatableRead" });
  const summary = counts[0] ?? { total: BigInt(0), unread: BigInt(0) };
  return {
    board,
    items: rows.map((row) => {
      const readAt = row.readAt ? new Date(row.readAt) : null;
      return {
        id: row.id,
        issueId: row.issueId,
        eventType: row.eventType as IpoReminderEventType,
        eventDay: isoDay(row.eventDay),
        title: row.title,
        detail: row.detail,
        board: row.board,
        sourceConflict: row.sourceConflict,
        openDate: isoDay(row.openDate),
        closeDate: isoDay(row.closeDate),
        scheduledFor: new Date(row.scheduledFor),
        isRead: readAt !== null,
        readAt,
      };
    }),
    total: Number(summary.total),
    unread: Number(summary.unread),
  };
}

export async function getIpoFollowState(db: PrismaClient, issueId: string): Promise<boolean> {
  if (!z.string().uuid().safeParse(issueId).success) return false;
  const follow = await db.ipoFollow.findUnique({
    where: { ownerKey_issueId: { ownerKey: WORKSPACE_OWNER, issueId } },
    select: { issueId: true },
  });
  return Boolean(follow);
}

export async function setIpoFollow(db: PrismaClient, input: unknown): Promise<ReadActionState> {
  const parsed = ipoFollowSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Invalid IPO follow request. Refresh and try again." };
  const { issueId, followed } = parsed.data;
  const issue = await db.ipoIssue.findUnique({ where: { id: issueId }, select: { id: true } });
  if (!issue) return { ok: false, message: "This IPO is no longer available." };
  const now = new Date();
  if (followed) {
    await db.ipoFollow.upsert({
      where: { ownerKey_issueId: { ownerKey: WORKSPACE_OWNER, issueId } },
      create: { ownerKey: WORKSPACE_OWNER, issueId, createdAt: now, updatedAt: now },
      update: { updatedAt: now },
    });
    return { ok: true, message: "Following IPO. Deadline reminders are on." };
  }
  await db.ipoFollow.deleteMany({ where: { ownerKey: WORKSPACE_OWNER, issueId } });
  return { ok: true, message: "IPO unfollowed. Deadline reminders are off." };
}

export async function setIpoReminderReadState(db: PrismaClient, input: unknown): Promise<ReadActionState> {
  const parsed = ipoReminderReadSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Invalid reminder request. Refresh and try again." };
  const { eventId, state } = parsed.data;
  return db.$transaction(async (tx) => {
    if (state === "read") {
      const event = await tx.ipoReminderEvent.findUnique({ where: { id: eventId }, select: { id: true } });
      if (!event) return { ok: false, message: "This reminder is no longer available." };
      await tx.ipoReminderReadState.upsert({
        where: { ownerKey_eventId: { ownerKey: WORKSPACE_OWNER, eventId } },
        create: { ownerKey: WORKSPACE_OWNER, eventId, readAt: new Date() },
        update: { readAt: new Date() },
      });
      return { ok: true, message: "Reminder marked as read." };
    }
    await tx.ipoReminderReadState.deleteMany({ where: { ownerKey: WORKSPACE_OWNER, eventId } });
    return { ok: true, message: "Reminder marked as unread." };
  });
}
