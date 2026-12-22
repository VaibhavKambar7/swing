import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import {
  IPO_GMP_ATTRIBUTION_URL,
  IPO_GMP_SLOT_IST,
  IPO_GMP_SOURCE,
  IPO_GMP_SOURCE_LABEL,
} from "./gmp";

export type IpoGmpStatusState = "fresh" | "partial" | "stale" | "failed" | "scope_missing" | "not_collected";

export type IpoGmpRunView = {
  source: string;
  day: string;
  status: string;
  errorCode: string | null;
  observedAt: Date;
  lastAttemptAt: Date;
  lastSuccessAt: Date | null;
  sourceCount: number;
  mainboardCount: number;
  smeExcludedCount: number;
  activeSourceCount: number;
  matchedCount: number;
  availableCount: number;
  missingCount: number;
  unmatchedCount: number;
};

export type IpoGmpStatusView = {
  state: IpoGmpStatusState;
  run: IpoGmpRunView | null;
  source: string;
  sourceLabel: string;
  attributionUrl: string;
  slotIST: string;
};

export type IpoGmpSnapshotView = {
  id: string;
  source: string;
  sourceSlug: string | null;
  issueId: string | null;
  day: string;
  observedAt: Date;
  quoteAt: Date | null;
  quoteDateIST: string | null;
  signedGmp: string | null;
  signedGmpValue: number | null;
  percentage: string | null;
  rawPrice: string | null;
  status: string;
  errorCode: string | null;
  change: string | null;
  changeValue: number | null;
  changePercent: number | null;
  quoteDateMismatch: boolean;
  stale: boolean;
};

function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dayDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function safeCode(value: string | null): string | null {
  return value && /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : null;
}

function decimalString(value: Prisma.Decimal | null): string | null {
  if (value === null) return null;
  const fixed = value.toFixed(4).replace(/\.?0+$/, "");
  return fixed === "-0" ? "0" : fixed;
}

function decimalNumber(value: Prisma.Decimal | null): number | null {
  if (value === null) return null;
  const number = Number(value.toString());
  return Number.isFinite(number) ? number : null;
}

function mapRun(row: {
  source: string;
  day: Date;
  status: string;
  errorCode: string | null;
  observedAt: Date;
  lastAttemptAt: Date;
  lastSuccessAt: Date | null;
  sourceCount: number;
  mainboardCount: number;
  smeExcludedCount: number;
  activeSourceCount: number;
  matchedCount: number;
  availableCount: number;
  missingCount: number;
  unmatchedCount: number;
}): IpoGmpRunView {
  return {
    source: row.source,
    day: isoDay(row.day),
    status: row.status,
    errorCode: safeCode(row.errorCode),
    observedAt: row.observedAt,
    lastAttemptAt: row.lastAttemptAt,
    lastSuccessAt: row.lastSuccessAt,
    sourceCount: row.sourceCount,
    mainboardCount: row.mainboardCount,
    smeExcludedCount: row.smeExcludedCount,
    activeSourceCount: row.activeSourceCount,
    matchedCount: row.matchedCount,
    availableCount: row.availableCount,
    missingCount: row.missingCount,
    unmatchedCount: row.unmatchedCount,
  };
}

function runState(run: IpoGmpRunView | null, today: string): IpoGmpStatusState {
  if (!run) return "not_collected";
  if (run.status === "scope_missing") return "scope_missing";
  if (run.status === "failed") return "failed";
  if (run.day !== today) return "stale";
  if (run.status === "partial") return "partial";
  return "fresh";
}

export async function getIpoGmpStatus(db: PrismaClient, at = new Date()): Promise<IpoGmpStatusView> {
  const today = marketDate(at);
  const run = await db.ipoGmpRun.findFirst({ where: { source: IPO_GMP_SOURCE }, orderBy: [{ day: "desc" }, { updatedAt: "desc" }] });
  const mapped = run ? mapRun(run) : null;
  return {
    state: runState(mapped, today),
    run: mapped,
    source: IPO_GMP_SOURCE,
    sourceLabel: IPO_GMP_SOURCE_LABEL,
    attributionUrl: IPO_GMP_ATTRIBUTION_URL,
    slotIST: IPO_GMP_SLOT_IST,
  };
}

function computeChange(latest: { signedGmp: Prisma.Decimal | null; status: string }, previous: { signedGmp: Prisma.Decimal | null } | null) {
  if (!previous || latest.status !== "available" || latest.signedGmp === null || previous.signedGmp === null) {
    return { change: null, changeValue: null, changePercent: null };
  }
  const delta = latest.signedGmp.minus(previous.signedGmp);
  const percent = previous.signedGmp.isZero()
    ? null
    : Number(delta.div(previous.signedGmp.abs()).mul(100).toFixed(2));
  return {
    change: decimalString(delta),
    changeValue: decimalNumber(delta),
    changePercent: percent !== null && Number.isFinite(percent) ? percent : null,
  };
}

function mapSnapshot(
  row: {
    id: string;
    source: string;
    sourceSlug: string | null;
    issueId: string | null;
    day: Date;
    observedAt: Date;
    quoteAt: Date | null;
    quoteDateIST: Date | null;
    signedGmp: Prisma.Decimal | null;
    percentage: Prisma.Decimal | null;
    rawPrice: string | null;
    status: string;
    errorCode: string | null;
  },
  previous: { signedGmp: Prisma.Decimal | null } | null,
  today: string,
): IpoGmpSnapshotView {
  const day = isoDay(row.day);
  const quoteDateIST = row.quoteDateIST ? isoDay(row.quoteDateIST) : null;
  const change = computeChange(row, previous);
  return {
    id: row.id,
    source: row.source,
    sourceSlug: row.sourceSlug,
    issueId: row.issueId,
    day,
    observedAt: row.observedAt,
    quoteAt: row.quoteAt,
    quoteDateIST,
    signedGmp: decimalString(row.signedGmp),
    signedGmpValue: decimalNumber(row.signedGmp),
    percentage: decimalString(row.percentage),
    rawPrice: row.rawPrice,
    status: row.status,
    errorCode: safeCode(row.errorCode),
    ...change,
    quoteDateMismatch: quoteDateIST !== null && quoteDateIST !== day,
    stale: row.status !== "available" || day < today || quoteDateIST === null || quoteDateIST !== day || row.quoteAt === null,
  };
}

export async function getIpoGmpOverview(
  db: PrismaClient,
  issueIds: string[],
  at = new Date(),
): Promise<{ status: IpoGmpStatusView; byIssue: Map<string, IpoGmpSnapshotView> }> {
  const today = marketDate(at);
  const status = await getIpoGmpStatus(db, at);
  const uniqueIds = [...new Set(issueIds)];
  const byIssue = new Map<string, IpoGmpSnapshotView>();
  if (!uniqueIds.length) return { status, byIssue };
  const rows = await db.ipoGmpSnapshot.findMany({
    where: { source: IPO_GMP_SOURCE, issueId: { in: uniqueIds } },
    orderBy: [{ issueId: "asc" }, { day: "desc" }, { id: "desc" }],
  });
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.issueId) continue;
    const list = grouped.get(row.issueId) ?? [];
    list.push(row);
    grouped.set(row.issueId, list);
  }
  for (const [issueId, list] of grouped) {
    const latest = list[0];
    if (!latest) continue;
    const previous = list.find((row) => isoDay(row.day) < isoDay(latest.day) && row.signedGmp !== null) ?? null;
    byIssue.set(issueId, mapSnapshot(latest, previous, today));
  }
  return { status, byIssue };
}

export async function getIpoGmpHistory(
  db: PrismaClient,
  issueId: string,
  at = new Date(),
  limit = 120,
): Promise<IpoGmpSnapshotView[]> {
  const today = marketDate(at);
  const safeLimit = Math.max(1, Math.min(240, limit));
  const rows = await db.ipoGmpSnapshot.findMany({
    where: { source: IPO_GMP_SOURCE, issueId },
    orderBy: [{ day: "desc" }, { id: "desc" }],
    take: safeLimit,
  });
  const ascending = rows.reverse();
  const mapped: IpoGmpSnapshotView[] = [];
  let previousAvailable: { signedGmp: Prisma.Decimal | null } | null = null;
  for (const row of ascending) {
    mapped.push(mapSnapshot(row, row.status === "available" ? previousAvailable : null, today));
    if (row.status === "available" && row.signedGmp !== null) previousAvailable = { signedGmp: row.signedGmp };
  }
  return mapped;
}

export type IpoGmpDailySummaryView = {
  status: IpoGmpStatusView;
  day: string | null;
  summary: string;
  latestQuoteAt: Date | null;
};

export async function getIpoGmpDailySummary(db: PrismaClient, at = new Date()): Promise<IpoGmpDailySummaryView> {
  const status = await getIpoGmpStatus(db, at);
  const run = status.run;
  if (!run) {
    return {
      status,
      day: null,
      summary: "No GMP observations yet. Collection is opt-in and requires the server-side IPO Guru key with the gmp scope.",
      latestQuoteAt: null,
    };
  }
  if (status.state === "scope_missing") {
    return {
      status,
      day: run.day,
      summary: "GMP unavailable: the IPO Guru key does not include the gmp scope. No readings were collected or inferred.",
      latestQuoteAt: null,
    };
  }
  if (status.state === "failed") {
    return {
      status,
      day: run.day,
      summary: `Last GMP refresh for ${run.day} failed${run.errorCode ? ` (${run.errorCode})` : ""}. Earlier stored observations were left unchanged.`,
      latestQuoteAt: null,
    };
  }
  const [latest, availableRows] = await Promise.all([
    db.ipoGmpSnapshot.findFirst({
      where: { source: IPO_GMP_SOURCE, day: dayDate(run.day), quoteAt: { not: null } },
      orderBy: [{ quoteAt: "desc" }, { id: "desc" }],
      select: { quoteAt: true },
    }),
    db.ipoGmpSnapshot.findMany({
      where: { source: IPO_GMP_SOURCE, day: dayDate(run.day), status: "available" },
      select: { quoteDateIST: true, quoteAt: true },
    }),
  ]);
  const quoteDated = availableRows.filter((row) => row.quoteDateIST !== null && isoDay(row.quoteDateIST) === run.day && row.quoteAt !== null).length;
  const staleAvailable = Math.max(0, run.availableCount - quoteDated);
  const fresh = status.state === "fresh" && staleAvailable === 0;
  const parts = [
    `${run.availableCount} ${fresh ? "fresh" : "stored"} GMP ${run.availableCount === 1 ? "reading" : "readings"}`,
    staleAvailable ? `${staleAvailable} with quote date/time not matching the session day` : null,
    run.missingCount ? `${run.missingCount} missing` : null,
    run.unmatchedCount ? `${run.unmatchedCount} unmatched` : null,
  ].filter(Boolean);
  const summary = `${run.day}: ${run.mainboardCount} Mainboard ${run.mainboardCount === 1 ? "issue" : "issues"} in the source response; ${parts.join(", ")}.` +
    (status.state === "stale" ? ` Latest stored run is stale for ${marketDate(at)}.` : "") +
    (run.status === "partial" ? " Run status is partial." : "");
  return { status, day: run.day, summary, latestQuoteAt: latest?.quoteAt ?? null };
}
