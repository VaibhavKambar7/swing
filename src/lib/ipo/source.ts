import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import { ipoDocumentFetchDedupeKey, needsIpoDocumentReextract, sha256Hex, selectOfficialDocument } from "./documents";
import { fetchBoundedIpoResource, IpoNetworkError, IPO_SOURCE_HOSTS } from "./network";
import {
  IPO_SOURCE_ID,
  IPO_SOURCE_URL,
  ipoSourcePayloadSchema,
  normalizeIpoIssue,
  rawIpoDocumentSchema,
  type NormalizedIpoIssue,
  type RawIpoDocument,
} from "./schema";
import { deriveIpoStatus } from "./status";
import { IPO_FULL_DOCUMENT_PROMPT_VERSION, isIpoResearchEnabled } from "./schema";
import { ipoAnalysisBlockVersion, ipoAnalyzeJobDedupeKey } from "./research";

export const IPO_MAX_JOBS_PER_REFRESH = 12;
const IPO_SOURCE_MAX_BYTES = 3 * 1024 * 1024;
const IPO_SOURCE_TIMEOUT_MS = 20_000;

export class IpoSourceError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
  ) {
    super(`IPO source refresh failed: ${code}`);
    this.name = "IpoSourceError";
  }
}

function safeCode(value: string): string {
  return /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : "SOURCE_ERROR";
}

function jsonOrDbNull(value: unknown) {
  return value === null || value === undefined ? Prisma.DbNull : value as Prisma.InputJsonValue;
}

export type FetchedIpoSource = {
  issues: NormalizedIpoIssue[];
  filingCount: number;
  skippedIssues: number;
  skippedFilings: number;
  contentHash: string;
  sourceUpdatedAt: Date;
};

export async function fetchIpoSource(
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<FetchedIpoSource> {
  let fetched;
  try {
    fetched = await fetchBoundedIpoResource(IPO_SOURCE_URL, {
      fetcher,
      signal,
      allowedHosts: IPO_SOURCE_HOSTS,
      maxBytes: IPO_SOURCE_MAX_BYTES,
      timeoutMs: IPO_SOURCE_TIMEOUT_MS,
      headers: { Accept: "application/json" },
    });
  } catch (error) {
    if (error instanceof IpoNetworkError) throw new IpoSourceError(safeCode(error.code), error.retryable);
    throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes));
  } catch {
    throw new IpoSourceError("INVALID_SOURCE_JSON", true);
  }
  const parsed = ipoSourcePayloadSchema.safeParse(json);
  if (!parsed.success) throw new IpoSourceError("INVALID_SOURCE_DATA", false);
  const sourceUpdatedAt = new Date(parsed.data.meta.updated_at);
  if (!Number.isFinite(sourceUpdatedAt.getTime())) throw new IpoSourceError("INVALID_SOURCE_DATA", false);

  const filings: RawIpoDocument[] = [];
  let skippedFilings = 0;
  for (const rawFiling of parsed.data.filings ?? []) {
    const filing = rawIpoDocumentSchema.safeParse(rawFiling);
    if (filing.success) filings.push(filing.data);
    else skippedFilings++;
  }

  const issues = new Map<string, NormalizedIpoIssue>();
  let skippedIssues = 0;
  for (const rawIssue of parsed.data.issues) {
    const normalized = normalizeIpoIssue(rawIssue, filings);
    if (normalized) issues.set(normalized.sourceId, normalized);
    else skippedIssues++;
  }
  if (parsed.data.issues.length > 0 && issues.size === 0) {
    throw new IpoSourceError("NO_VALID_ISSUES", false);
  }

  return {
    issues: [...issues.values()],
    filingCount: parsed.data.filings?.length ?? 0,
    skippedIssues,
    skippedFilings,
    contentHash: sha256Hex(fetched.bytes),
    sourceUpdatedAt,
  };
}

export type RefreshIpoSourceResult = {
  status: "refreshed";
  activeCount: number;
  openCount: number;
  upcomingCount: number;
  validIssueCount: number;
  skippedIssues: number;
  skippedFilings: number;
  jobsEnqueued: number;
  sourceUpdatedAt: string;
};

export async function refreshIpoSource(
  db: PrismaClient,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; at?: Date; analyze?: boolean } = {},
): Promise<RefreshIpoSourceResult> {
  const at = options.at ?? new Date();
  const day = marketDate(at);
  const analyze = options.analyze === true;

  await db.ipoSourceSnapshot.upsert({
    where: { source: IPO_SOURCE_ID },
    create: { source: IPO_SOURCE_ID, sourceUrl: IPO_SOURCE_URL, lastAttemptAt: at, updatedAt: at },
    update: { lastAttemptAt: at, updatedAt: at },
  });

  let source: FetchedIpoSource;
  try {
    source = await fetchIpoSource(options.fetcher, options.signal);
  } catch (error) {
    const code = error instanceof IpoSourceError ? safeCode(error.code) : "SOURCE_FETCH_FAILED";
    await db.ipoSourceSnapshot.update({
      where: { source: IPO_SOURCE_ID },
      data: { lastErrorCode: code, updatedAt: at },
    }).catch(() => undefined);
    if (error instanceof IpoSourceError) throw error;
    throw new IpoSourceError("SOURCE_FETCH_FAILED", true);
  }

  options.signal?.throwIfAborted();
  const active = source.issues.filter((issue) => {
    const state = deriveIpoStatus(issue, at);
    return state === "open" || state === "upcoming";
  });

  try {
    return await db.$transaction(async (tx) => {
      const jobs: Prisma.JobCreateManyInput[] = [];
      const addJob = (job: Omit<Prisma.JobCreateManyInput, "createdAt" | "updatedAt">) => {
        if (jobs.length >= IPO_MAX_JOBS_PER_REFRESH) return;
        jobs.push({ ...job, createdAt: at, updatedAt: at });
      };

      for (const issue of active) {
        const common = {
          name: issue.name,
          brand: issue.brand,
          board: issue.board,
          exchanges: issue.exchanges as Prisma.InputJsonValue,
          symbolNse: issue.symbolNse,
          symbolBse: issue.symbolBse,
          isin: issue.isin,
          faceValue: issue.faceValue,
          priceBand: jsonOrDbNull(issue.priceBand),
          issuePrice: jsonOrDbNull(issue.issuePrice),
          lotSize: issue.lotSize,
          minInvestment: issue.minInvestment,
          sharesOffered: issue.sharesOffered === null ? null : BigInt(issue.sharesOffered),
          dates: issue.dates as Prisma.InputJsonValue,
          openDate: issue.openDate,
          closeDate: issue.closeDate,
          allotmentDate: issue.allotmentDate,
          listingDate: issue.listingDate,
          sourceStatus: issue.sourceStatus,
          industry: issue.industry,
          about: issue.about,
          rhpUrl: issue.rhpUrl,
          drhpUrl: issue.drhpUrl,
          trackerUrl: issue.trackerUrl,
          lastSeenAt: at,
          updatedAt: at,
        };
        const storedIssue = await tx.ipoIssue.upsert({
          where: { sourceId: issue.sourceId },
          create: { sourceId: issue.sourceId, ...common, firstSeenAt: at, createdAt: at },
          update: common,
        });

        if (!isIpoResearchEnabled(issue.board)) continue;

        const candidate = selectOfficialDocument(issue.documentCandidates);
        if (!candidate) continue;
        const urlHash = sha256Hex(candidate.url);
        await tx.ipoDocument.updateMany({
          where: { issueId: storedIssue.id, isCurrent: true, urlHash: { not: urlHash } },
          data: { isCurrent: false, updatedAt: at },
        });
        const documentData = {
          url: candidate.url,
          host: new URL(candidate.url).hostname,
          kind: candidate.kind,
          title: candidate.title,
          filedOn: candidate.filedOn ? new Date(`${candidate.filedOn}T00:00:00.000Z`) : null,
          isCurrent: true,
          updatedAt: at,
        };
        const existingDocument = await tx.ipoDocument.findUnique({
          where: { issueId_urlHash: { issueId: storedIssue.id, urlHash } },
        });
        const storedDocument = existingDocument
          ? await tx.ipoDocument.update({ where: { id: existingDocument.id }, data: documentData })
          : await tx.ipoDocument.create({
            data: {
              issueId: storedIssue.id,
              urlHash,
              ...documentData,
              status: "pending",
              createdAt: at,
            },
          });

        if (storedDocument.status === "pending" || needsIpoDocumentReextract(storedDocument)) {
          addJob({
            kind: "ipo.document.fetch",
            dedupeKey: ipoDocumentFetchDedupeKey(storedDocument.id, day),
            payload: { documentId: storedDocument.id, analyze },
            maxAttempts: 4,
            runAfter: at,
          });
        } else if (analyze && storedDocument.status === "extracted" && storedDocument.contentVersion) {
          const priorAnalysis = await tx.ipoAnalysis.findFirst({
            where: {
              documentId: storedDocument.id,
              documentVersion: storedDocument.contentVersion,
              promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
            },
            select: { id: true },
          });
          const blocked = Boolean(storedDocument.analysisErrorCode) &&
            storedDocument.analysisErrorVersion === ipoAnalysisBlockVersion(storedDocument.contentVersion);
          if (!priorAnalysis && !blocked) {
            addJob({
              kind: "ipo.analyze",
              dedupeKey: ipoAnalyzeJobDedupeKey(storedDocument.id, storedDocument.contentVersion, day),
              payload: { documentId: storedDocument.id },
              maxAttempts: 3,
              runAfter: at,
            });
          }
        }
      }

      const created = jobs.length ? await tx.job.createMany({ data: jobs, skipDuplicates: true }) : { count: 0 };
      await tx.ipoSourceSnapshot.update({
        where: { source: IPO_SOURCE_ID },
        data: {
          lastSuccessAt: at,
          sourceUpdatedAt: source.sourceUpdatedAt,
          contentHash: source.contentHash,
          issueCount: active.length,
          filingCount: source.filingCount,
          lastErrorCode: null,
          updatedAt: at,
        },
      });
      return {
        status: "refreshed" as const,
        activeCount: active.length,
        openCount: active.filter((issue) => deriveIpoStatus(issue, at) === "open").length,
        upcomingCount: active.filter((issue) => deriveIpoStatus(issue, at) === "upcoming").length,
        validIssueCount: source.issues.length,
        skippedIssues: source.skippedIssues,
        skippedFilings: source.skippedFilings,
        jobsEnqueued: created.count,
        sourceUpdatedAt: source.sourceUpdatedAt.toISOString(),
      };
    }, { timeout: 20_000 });
  } catch (error) {
    if (error instanceof IpoSourceError) throw error;
    await db.ipoSourceSnapshot.update({
      where: { source: IPO_SOURCE_ID },
      data: { lastErrorCode: "SOURCE_STORAGE_FAILED", updatedAt: at },
    }).catch(() => undefined);
    throw new IpoSourceError("SOURCE_STORAGE_FAILED", true);
  }
}

export async function scheduleIpoRefresh(
  db: PrismaClient,
  at = new Date(),
  options: { analyze: boolean } = { analyze: false },
) {
  const day = marketDate(at);
  const dedupeKey = `ipo:source:refresh:${day}`;
  const created = await db.job.createMany({
    data: [{
      kind: "ipo.source.refresh",
      dedupeKey,
      payload: { analyze: options.analyze },
      maxAttempts: 4,
      runAfter: at,
    }],
    skipDuplicates: true,
  });
  return { status: created.count ? "enqueued" as const : "already_scheduled" as const, day, dedupeKey };
}
