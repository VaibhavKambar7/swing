import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { z } from "zod";
import { inboxSql, inActiveUniverseSql, type InboxItem } from "./queries";
import { getPreferences, type AlertPreferences } from "./preferences";
import { WORKSPACE_OWNER } from "./read-state";
import {
  PRIORITY_PATTERN_SOURCES,
  TOP_PRIORITY_LOOKBACK_DAYS,
  TOP_PRIORITY_OFFICIAL_SOURCES,
  type TopPriorityCategory,
} from "./alert-priority";

export const alertFiltersSchema = z.object({
  page: z.coerce.number().int().min(1).max(Math.floor(Number.MAX_SAFE_INTEGER / 25)).default(1),
  read: z.enum(["all", "unread", "read"]).default("all"),
});
export type FrontendAlert = Omit<InboxItem, "kind"> & {
  kind: "announcement" | "movement" | "briefing";
  isTopPriority: boolean;
  priorityCategory: TopPriorityCategory | null;
};

// PostgreSQL ARE uses \y for word boundaries; JavaScript uses \b. Keep the
// same declared patterns for both the ordering SQL and the pure helper.
function sqlRegex(source: string) {
  return source.replace(/\\b/g, "\\y");
}

function topPriorityExpressions(at: Date) {
  const description = Prisma.sql`regexp_replace(regexp_replace(coalesce("priority_description", ''), '<[^>]*>', ' ', 'g'), '&nbsp;', ' ', 'gi')`;
  const title = Prisma.sql`regexp_replace(regexp_replace(coalesce(title, ''), '<[^>]*>', ' ', 'g'), '&nbsp;', ' ', 'gi')`;
  const matches = (expression: Prisma.Sql, source: string) =>
    Prisma.sql`(${expression} ~* ${sqlRegex(source)})`;
  const guard = Prisma.sql`(
    "kind" = 'announcement'
    AND "classification" = 'INVESTIGATE'
    AND "priority_source" IN (${Prisma.join([...TOP_PRIORITY_OFFICIAL_SOURCES])})
    AND "eventAt" IS NOT NULL
    AND "eventAt" <= ${at}
    AND "eventAt" >= ${new Date(at.getTime() - TOP_PRIORITY_LOOKBACK_DAYS * 86400000)}
    AND length(btrim(${description})) > 0
  )`;
  const contract = Prisma.sql`(
    ${guard}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.contractConfirmed)}
    AND NOT ${matches(description, PRIORITY_PATTERN_SOURCES.contractUncertain)}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.contractRelative)}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.contractDelivery)}
  )`;
  const context = Prisma.sql`(${title} || ' ' || ${description})`;
  const operations = Prisma.sql`(
    ${guard}
    AND ${matches(context, PRIORITY_PATTERN_SOURCES.resultsContext)}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.operatingProfitGrowth)}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.marginImprovement)}
    AND ${matches(description, PRIORITY_PATTERN_SOURCES.cashFlowImprovement)}
    AND NOT ${matches(description, PRIORITY_PATTERN_SOURCES.oneOffGain)}
  )`;
  return Prisma.sql`CASE
    WHEN ${contract} THEN 'material_contract'
    WHEN ${operations} THEN 'operations_growth'
    ELSE NULL
  END`;
}

export async function getFrontendAlerts(db: PrismaClient, input: z.infer<typeof alertFiltersSchema>, at = new Date()) {
  const filters = alertFiltersSchema.parse(input);
  const referenceAt = Number.isFinite(at.getTime()) ? at : new Date(0);
  // Read preferences and items from one snapshot so a count matches its list.
  return db.$transaction(async (tx) => {
    const p = await getPreferences(tx);
    const eligible = eligibleAlertsSql(p, referenceAt);
    const where = Prisma.sql`WHERE (${filters.read} = 'all' OR "isRead" = (${filters.read} = 'read'))`;
    const items = await tx.$queryRaw<FrontendAlert[]>(Prisma.sql`${eligible} SELECT id, kind, title, symbol, classification, relevance, summary, "recordedAt", "eventAt", "changePct", "instrumentId", "readVersion", "isRead", "priority_source" AS source, ("priorityCategory" IS NOT NULL) AS "isTopPriority", "priorityCategory" FROM eligible ${where} ORDER BY ("priorityCategory" IS NOT NULL) DESC, "recordedAt" DESC, kind, id DESC LIMIT 25 OFFSET ${(filters.page - 1) * 25}`);
    const [counts] = await tx.$queryRaw<{ total: bigint; unread: bigint; top: bigint }[]>(Prisma.sql`${eligible} SELECT
      count(*) FILTER (WHERE ${filters.read} = 'all' OR "isRead" = (${filters.read} = 'read')) AS total,
      count(*) FILTER (WHERE NOT "isRead") AS unread,
      count(*) FILTER (WHERE (${filters.read} = 'all' OR "isRead" = (${filters.read} = 'read')) AND "priorityCategory" IS NOT NULL) AS top
      FROM eligible`);
    return { items, total: Number(counts.total), unread: Number(counts.unread), topTotal: Number(counts.top), preferences: p, page: filters.page };
  }, { isolationLevel: "RepeatableRead" });
}

function eligibleAlertsSql(p: AlertPreferences, at?: Date) {
  const priority = at ? topPriorityExpressions(at) : Prisma.sql`NULL::text`;
  const hasPriority = Boolean(at);
  return Prisma.sql`WITH inbox AS (${inboxSql}), base AS (
      SELECT inbox.*, f.source AS "priority_source", f.description AS "priority_description"
      FROM inbox
      LEFT JOIN feed_items f ON inbox.kind = 'announcement' AND f.id = inbox.id::uuid
      WHERE ${inActiveUniverseSql} AND
        ((kind = 'announcement' AND ${p.announcementsEnabled}) OR (kind = 'movement' AND ${p.movementsEnabled}))
        AND relevance <> 'routine'
        AND ((classification = 'INVESTIGATE' AND ${p.investigateEnabled}) OR (classification = 'WATCH' AND ${p.watchEnabled}) OR (classification = 'PENDING' AND ${p.unassessedEnabled}))
        AND (NOT ${p.watchlistOnly} OR EXISTS (SELECT 1 FROM watchlist_entries w WHERE w.owner_key = ${WORKSPACE_OWNER} AND w.instrument_id::text = inbox."instrumentId"))
      UNION ALL
      SELECT b.id::text, 'briefing'::text, CASE WHEN b.kind = 'morning' THEN 'Morning briefing' ELSE 'Preliminary closing summary' END, NULL::text,
        'PENDING'::text, 'briefing'::text, NULL::text, b.generated_at, b.cutoff_at, NULL::text, NULL::text,
        COALESCE(a.id::text, b.id::text), COALESCE(rs.content_version = COALESCE(a.id::text, b.id::text), false),
        NULL::text, NULL::text
      FROM daily_briefings b
      LEFT JOIN LATERAL (SELECT id FROM post_open_assessments WHERE morning_briefing_id = b.id ORDER BY assessed_at DESC, id DESC LIMIT 1) a ON true
      LEFT JOIN read_states rs ON rs.daily_briefing_id = b.id AND rs.owner_key = ${WORKSPACE_OWNER}
      WHERE ${p.briefingsEnabled}
    ), eligible AS (
      SELECT base.*${hasPriority ? Prisma.sql`, ${priority} AS "priorityCategory"` : Prisma.empty} FROM base
    )`;
}

export async function getAlertSummary(db: PrismaClient) {
  return db.$transaction(async (tx) => {
    const p = await getPreferences(tx);
    const [counts] = await tx.$queryRaw<{ total: bigint; unread: bigint }[]>(Prisma.sql`${eligibleAlertsSql(p)} SELECT count(*) AS total, count(*) FILTER (WHERE NOT "isRead") AS unread FROM eligible`);
    return { total: Number(counts.total), unread: Number(counts.unread) };
  }, { isolationLevel: "RepeatableRead" });
}
