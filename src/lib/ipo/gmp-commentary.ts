import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import {
  IPO_GMP_COMMENTARY_PROMPT_VERSION,
  ipoGmpCommentarySchema,
  ResearchError,
  type IpoGmpCommentaryInput,
  type ResearchProvider,
} from "../research/schema";
import { IPO_GMP_SOURCE } from "./gmp";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function dayDate(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function decimalString(value: Prisma.Decimal | null): string | null {
  if (value === null) return null;
  const fixed = value.toFixed(4).replace(/\.?0+$/, "");
  return fixed === "-0" ? "0" : fixed;
}

function changeFor(current: Prisma.Decimal, previous: Prisma.Decimal | null) {
  if (previous === null) return { change: null, changePercent: null };
  const delta = current.minus(previous);
  const percent = previous.isZero() ? null : Number(delta.div(previous.abs()).mul(100).toFixed(2));
  return {
    change: decimalString(delta),
    changePercent: percent !== null && Number.isFinite(percent) ? percent : null,
  };
}

export function ipoGmpCommentaryJobKey(day: string, inputHash: string): string {
  return `ipo:gmp:commentary:${IPO_GMP_SOURCE}:${day}:${IPO_GMP_COMMENTARY_PROMPT_VERSION}:${inputHash}`;
}

export type IpoGmpCommentaryView = {
  id: string;
  source: string;
  day: string;
  commentary: string;
  uncertainties: string[];
  provider: string;
  model: string;
  promptVersion: string;
  inputHash: string;
  runStatus: string | null;
  staleCount: number;
  quoteDateMismatchCount: number;
  createdAt: Date;
};

export async function getIpoGmpCommentary(db: PrismaClient): Promise<IpoGmpCommentaryView | null> {
  const run = await db.ipoGmpRun.findFirst({
    where: { source: IPO_GMP_SOURCE },
    orderBy: [{ day: "desc" }, { updatedAt: "desc" }],
    select: { day: true },
  });
  if (!run) return null;
  const row = await db.ipoGmpCommentary.findFirst({
    where: { source: IPO_GMP_SOURCE, day: run.day },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  if (!row) return null;
  const uncertainties = Array.isArray(row.uncertainties)
    ? row.uncertainties.filter((entry): entry is string => typeof entry === "string").slice(0, 4)
    : [];
  const snapshot = row.inputSnapshot && typeof row.inputSnapshot === "object" && !Array.isArray(row.inputSnapshot)
    ? row.inputSnapshot as Record<string, unknown>
    : {};
  const issues = Array.isArray(snapshot.issues) ? snapshot.issues.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)) : [];
  const staleCount = issues.filter((issue) => issue.stale === true).length;
  const quoteDateMismatchCount = issues.filter((issue) => issue.quoteDateMismatch === true).length;
  return {
    id: row.id,
    source: row.source,
    day: isoDay(row.day),
    commentary: row.commentary,
    uncertainties,
    provider: row.provider,
    model: row.model,
    promptVersion: row.promptVersion,
    inputHash: row.inputHash,
    runStatus: typeof snapshot.runStatus === "string" ? snapshot.runStatus : null,
    staleCount,
    quoteDateMismatchCount,
    createdAt: row.createdAt,
  };
}

export type BuildIpoGmpCommentaryInputResult = {
  input: IpoGmpCommentaryInput;
  inputHash: string;
};

export async function buildIpoGmpCommentaryInput(
  db: PrismaClient,
  day: string,
): Promise<BuildIpoGmpCommentaryInputResult | null> {
  const dayValue = dayDate(day);
  const run = await db.ipoGmpRun.findUnique({
    where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } },
  });
  if (!run || run.status === "failed" || run.status === "scope_missing") return null;
  if (run.availableCount < 1) return null;

  const snapshots = await db.ipoGmpSnapshot.findMany({
    where: { source: IPO_GMP_SOURCE, day: dayValue, issueId: { not: null }, board: "Mainboard" },
    orderBy: [{ issueName: "asc" }, { id: "asc" }],
  });
  const available = snapshots.filter((snapshot) => snapshot.status === "available");
  if (!available.length) return null;

  const issueIds = [...new Set(snapshots.flatMap((snapshot) => snapshot.issueId ? [snapshot.issueId] : []))];
  const prior = issueIds.length
    ? await db.ipoGmpSnapshot.findMany({
      where: {
        source: IPO_GMP_SOURCE,
        issueId: { in: issueIds },
        day: { lt: dayValue },
        status: "available",
        signedGmp: { not: null },
      },
      orderBy: [{ issueId: "asc" }, { day: "desc" }],
      select: { issueId: true, signedGmp: true },
    })
    : [];
  const previousByIssue = new Map<string, Prisma.Decimal>();
  for (const row of prior) {
    if (row.issueId && row.signedGmp !== null && !previousByIssue.has(row.issueId)) previousByIssue.set(row.issueId, row.signedGmp);
  }

  const referenceAt = run.observedAt;
  const referenceDay = isoDay(run.day);
  const maxIssues = 100;
  const selected = snapshots.slice(0, maxIssues);
  const issues: IpoGmpCommentaryInput["issues"] = selected.map((snapshot) => {
    const issueId = snapshot.issueId;
    const current = snapshot.signedGmp;
    const previous = issueId ? previousByIssue.get(issueId) ?? null : null;
    const change = snapshot.status === "available" && current !== null ? changeFor(current, previous) : { change: null, changePercent: null };
    const quoteDateIST = snapshot.quoteDateIST ? isoDay(snapshot.quoteDateIST) : null;
    const quoteAgeMinutes = snapshot.quoteAt
      ? Math.max(0, Math.round((referenceAt.getTime() - snapshot.quoteAt.getTime()) / 60_000))
      : null;
    const quoteDateMismatch = quoteDateIST !== null && quoteDateIST !== referenceDay;
    const stale = snapshot.status !== "available" || quoteDateIST === null || quoteDateIST !== referenceDay;
    return {
      name: snapshot.issueName ?? "Unknown Mainboard issue",
      sourceSlug: snapshot.sourceSlug,
      day: isoDay(snapshot.day),
      status: snapshot.status === "available" ? "available" : "missing",
      signedGmp: snapshot.status === "available" ? decimalString(current) : null,
      change: change.change,
      changePercent: change.changePercent,
      quoteAt: snapshot.quoteAt?.toISOString() ?? null,
      quoteDateIST,
      quoteAgeMinutes,
      quoteDateMismatch,
      stale,
      errorCode: snapshot.errorCode,
    };
  });

  const input: IpoGmpCommentaryInput = {
    source: IPO_GMP_SOURCE,
    day,
    snapshotHash: "",
    counts: {
      mainboardInSource: run.mainboardCount,
      available: run.availableCount,
      missing: run.missingCount,
      unmatched: run.unmatchedCount,
    },
    deterministicSummary: `${day}: ${run.mainboardCount} Mainboard issues in source response; ${run.availableCount} available, ${run.missingCount} missing, ${run.unmatchedCount} unmatched.`,
    runStatus: run.status,
    runObservedAt: run.observedAt.toISOString(),
    runLastSuccessAt: run.lastSuccessAt?.toISOString() ?? null,
    issues,
    contentTruncated: snapshots.length > maxIssues,
  };
  input.snapshotHash = sha256Hex(JSON.stringify({ ...input, snapshotHash: "" }));
  return { input, inputHash: sha256Hex(JSON.stringify(input)) };
}

export type GenerateIpoGmpCommentaryResult =
  | { status: "no_data"; day: string }
  | { status: "superseded"; day: string; inputHash: string; expectedInputHash: string }
  | { status: "duplicate"; day: string; inputHash: string; id?: string }
  | { status: "generated"; day: string; inputHash: string; id: string; provider: string; model: string };

export async function generateIpoGmpCommentary(
  db: PrismaClient,
  day: string,
  provider: ResearchProvider,
  signal?: AbortSignal,
  at = new Date(),
  options: { expectedInputHash?: string } = {},
): Promise<GenerateIpoGmpCommentaryResult> {
  signal?.throwIfAborted();
  const built = await buildIpoGmpCommentaryInput(db, day);
  if (!built) return { status: "no_data", day };
  const { input, inputHash } = built;
  if (options.expectedInputHash && options.expectedInputHash !== inputHash) {
    return { status: "superseded", day, inputHash, expectedInputHash: options.expectedInputHash };
  }
  const dayValue = dayDate(day);
  const existing = await db.ipoGmpCommentary.findUnique({
    where: { source_day_inputHash_promptVersion: { source: IPO_GMP_SOURCE, day: dayValue, inputHash, promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION } },
    select: { id: true },
  });
  if (existing) return { status: "duplicate", day, inputHash, id: existing.id };

  if (!provider.analyzeGmp) throw new ResearchError("invalid_research_provider");
  const result = await provider.analyzeGmp(input, signal);
  signal?.throwIfAborted();
  const parsed = ipoGmpCommentarySchema.safeParse(result.assessment);
  if (!parsed.success) throw new ResearchError("invalid_research_output");
  const assessment = parsed.data;
  const written = await db.ipoGmpCommentary.createMany({
    data: [{
      source: IPO_GMP_SOURCE,
      day: dayValue,
      inputHash,
      promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION,
      provider: result.provider ?? provider.name,
      model: result.model ?? provider.model,
      commentary: assessment.commentary,
      uncertainties: assessment.uncertainties,
      inputSnapshot: input as unknown as Prisma.InputJsonValue,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
      createdAt: at,
    }],
    skipDuplicates: true,
  });
  if (written.count !== 1) {
    const duplicate = await db.ipoGmpCommentary.findUnique({
      where: { source_day_inputHash_promptVersion: { source: IPO_GMP_SOURCE, day: dayValue, inputHash, promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION } },
      select: { id: true },
    });
    return { status: "duplicate", day, inputHash, id: duplicate?.id };
  }
  const stored = await db.ipoGmpCommentary.findUniqueOrThrow({
    where: { source_day_inputHash_promptVersion: { source: IPO_GMP_SOURCE, day: dayValue, inputHash, promptVersion: IPO_GMP_COMMENTARY_PROMPT_VERSION } },
    select: { id: true, provider: true, model: true },
  });
  return { status: "generated", day, inputHash, id: stored.id, provider: stored.provider, model: stored.model };
}
