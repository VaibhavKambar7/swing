import { z } from "zod";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import {
  IPO_RESEARCH_PROMPT_VERSION,
  IPO_REVIEW_PRIORITY_LABELS,
  IPO_SOURCE_DOCS_URL,
  IPO_SOURCE_ID,
  IPO_SOURCE_URL,
  IPO_TRACKER_URL,
  ipoResearchSchemaFor,
  type IpoReviewPriority,
} from "./schema";
import { deriveIpoStatus, ipoSourceFreshness, type IpoLifecycleStatus } from "./status";

export const ipoFiltersSchema = z.object({
  scope: z.enum(["open", "upcoming"]).default("open"),
});
export type IpoFilters = z.infer<typeof ipoFiltersSchema>;
export const ipoIdSchema = z.string().uuid();

const priceViewSchema = z.object({
  min: z.number(),
  max: z.number(),
  text: z.string(),
  currency: z.string(),
});

const evidenceSchema = z.array(z.object({
  id: z.string().min(1).max(100),
  page: z.number().int().positive().max(100_000),
  documentId: z.string().uuid(),
  title: z.string().max(500),
  kind: z.string().max(60),
  url: z.string().max(3000),
  fileUrl: z.string().max(3000).nullable().optional(),
})).max(20);

export type IpoCitation = z.infer<typeof evidenceSchema>[number];
export type IpoSectionView = { text: string; citations: IpoCitation[] };
export type IpoAnalysisView = {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: IpoReviewPriority;
  priorityLabel: string;
  summary: IpoSectionView;
  performance: IpoSectionView;
  useOfProceeds: IpoSectionView;
  valuation: IpoSectionView;
  risks: IpoSectionView[];
  uncertainties: string[];
};

export type IpoDocumentView = {
  id: string;
  url: string;
  fileUrl: string | null;
  title: string;
  kind: string;
  status: string;
  errorCode: string | null;
  pageCount: number | null;
  excerptCount: number;
  excerptChars: number;
  extractionTruncated: boolean | null;
};

export type IpoIssueView = {
  id: string;
  sourceId: string;
  name: string;
  brand: string | null;
  board: string;
  exchanges: string[];
  symbolNse: string | null;
  symbolBse: string | null;
  isin: string | null;
  faceValue: number | null;
  priceBand: z.infer<typeof priceViewSchema> | null;
  issuePrice: z.infer<typeof priceViewSchema> | null;
  lotSize: number | null;
  minInvestment: number | null;
  sharesOffered: string | null;
  dates: { open: string; close: string; allotment: string | null; listing: string | null };
  status: IpoLifecycleStatus;
  closesToday: boolean;
  sourceStatus: string;
  industry: string | null;
  about: string | null;
  rhpUrl: string | null;
  drhpUrl: string | null;
  trackerUrl: string | null;
  document: IpoDocumentView | null;
  analysis: IpoAnalysisView | null;
  pendingReason: string | null;
};

export type IpoSourceView = {
  state: "fresh" | "stale" | "unavailable";
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  sourceUpdatedAt: Date | null;
  lastErrorCode: string | null;
  sourceUrl: string;
  docsUrl: string;
  trackerUrl: string;
};

export type IpoTrackerData = {
  filters: IpoFilters;
  source: IpoSourceView;
  counts: { open: number; upcoming: number };
  items: IpoIssueView[];
};

const ipoIssueInclude = {
  documents: {
    where: { isCurrent: true },
    orderBy: [{ updatedAt: "desc" as const }, { id: "desc" as const }],
    take: 1,
    include: {
      analyses: {
        where: { promptVersion: IPO_RESEARCH_PROMPT_VERSION },
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: 8,
      },
    },
  },
} satisfies Prisma.IpoIssueInclude;

type IpoIssueRow = Prisma.IpoIssueGetPayload<{
  include: { documents: { include: { analyses: true } } };
}>;

const extractionMetaSchema = z.object({ truncated: z.boolean().optional() }).loose();

function safeErrorCode(value: string | null): string | null {
  return value && /^[A-Z][A-Z0-9_]{0,99}$/.test(value) ? value : null;
}

function parsePrice(value: unknown) {
  const parsed = priceViewSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseExchanges(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => entry === "NSE" || entry === "BSE") : [];
}

function parseDates(value: unknown): IpoIssueView["dates"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { open: "", close: "", allotment: null, listing: null };
  }
  const dates = value as Record<string, unknown>;
  return {
    open: typeof dates.open === "string" ? dates.open : "",
    close: typeof dates.close === "string" ? dates.close : "",
    allotment: typeof dates.allotment === "string" ? dates.allotment : null,
    listing: typeof dates.listing === "string" ? dates.listing : null,
  };
}

function resolveSection(
  section: { text: string; evidenceIds: string[] },
  evidenceById: Map<string, IpoCitation>,
): IpoSectionView | null {
  const citations: IpoCitation[] = [];
  for (const id of section.evidenceIds) {
    const citation = evidenceById.get(id);
    if (!citation) return null;
    citations.push(citation);
  }
  return { text: section.text, citations };
}

function resolveAnalysis(row: {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: string;
  assessment: unknown;
  evidence: unknown;
}): IpoAnalysisView | null {
  const evidence = evidenceSchema.safeParse(row.evidence);
  if (!evidence.success) return null;
  const evidenceById = new Map(evidence.data.map((entry) => [entry.id, entry]));
  if (evidenceById.size !== evidence.data.length) return null;
  const parsed = ipoResearchSchemaFor(evidence.data.map((entry) => entry.id)).safeParse(row.assessment);
  if (!parsed.success) return null;
  const assessment = parsed.data;
  if (assessment.reviewPriority !== row.reviewPriority) return null;
  const summary = resolveSection(assessment.summary, evidenceById);
  const performance = resolveSection(assessment.performance, evidenceById);
  const useOfProceeds = resolveSection(assessment.useOfProceeds, evidenceById);
  const valuation = resolveSection(assessment.valuation, evidenceById);
  const risks: IpoSectionView[] = [];
  for (const risk of assessment.risks) {
    const resolved = resolveSection(risk, evidenceById);
    if (!resolved) return null;
    risks.push(resolved);
  }
  if (!summary || !performance || !useOfProceeds || !valuation) return null;
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    createdAt: row.createdAt,
    reviewPriority: assessment.reviewPriority,
    priorityLabel: IPO_REVIEW_PRIORITY_LABELS[assessment.reviewPriority],
    summary,
    performance,
    useOfProceeds,
    valuation,
    risks,
    uncertainties: assessment.uncertainties,
  };
}

function pendingReason(document: IpoDocumentView | null, analysis: IpoAnalysisView | null): string | null {
  if (!document) return "No official RHP or prospectus link was found in the cached source.";
  if (document.status === "pending") return "Official document fetch and extraction are pending in the worker.";
  if (document.status === "insufficient") return "Official document text did not contain enough financially relevant excerpts for a reliable review.";
  if (document.status === "failed") return "The official document could not be fetched or extracted.";
  if (document.status === "extracted" && !analysis) return "Official document extracted; background review is pending.";
  return analysis ? null : "Background review is not available yet.";
}

function mapIpoIssue(issue: IpoIssueRow, at: Date): IpoIssueView {
  const status = deriveIpoStatus(issue, at);
  const today = marketDate(at);
  const dates = parseDates(issue.dates);
  const row = issue.documents[0] ?? null;
  const extractionMeta = row ? extractionMetaSchema.safeParse(row.extractionMeta) : null;
  const document: IpoDocumentView | null = row ? {
    id: row.id,
    url: row.url,
    fileUrl: row.fileUrl,
    title: row.title,
    kind: row.kind,
    status: row.status,
    errorCode: safeErrorCode(row.errorCode),
    pageCount: row.pageCount,
    excerptCount: row.excerptCount,
    excerptChars: row.excerptChars,
    extractionTruncated: extractionMeta?.success ? extractionMeta.data.truncated === true : null,
  } : null;
  const analysisRow = row && row.status === "extracted" && row.contentVersion
    ? row.analyses.find((entry) => entry.documentVersion === row.contentVersion) ?? null
    : null;
  const analysis = analysisRow ? resolveAnalysis(analysisRow) : null;
  return {
    id: issue.id,
    sourceId: issue.sourceId,
    name: issue.name,
    brand: issue.brand,
    board: issue.board,
    exchanges: parseExchanges(issue.exchanges),
    symbolNse: issue.symbolNse,
    symbolBse: issue.symbolBse,
    isin: issue.isin,
    faceValue: issue.faceValue,
    priceBand: parsePrice(issue.priceBand),
    issuePrice: parsePrice(issue.issuePrice),
    lotSize: issue.lotSize,
    minInvestment: issue.minInvestment,
    sharesOffered: issue.sharesOffered === null ? null : issue.sharesOffered.toString(),
    dates,
    status,
    closesToday: status === "open" && dates.close === today,
    sourceStatus: issue.sourceStatus,
    industry: issue.industry,
    about: issue.about,
    rhpUrl: issue.rhpUrl,
    drhpUrl: issue.drhpUrl,
    trackerUrl: issue.trackerUrl,
    document,
    analysis,
    pendingReason: pendingReason(document, analysis),
  };
}

function mapIpoSource(
  snapshot: {
    lastAttemptAt: Date | null;
    lastSuccessAt: Date | null;
    sourceUpdatedAt: Date | null;
    lastErrorCode: string | null;
  } | null,
  at: Date,
): IpoSourceView {
  const freshness = ipoSourceFreshness(snapshot, at);
  return {
    state: freshness.state,
    lastAttemptAt: snapshot?.lastAttemptAt ?? null,
    lastSuccessAt: freshness.lastSuccessAt,
    sourceUpdatedAt: freshness.sourceUpdatedAt,
    lastErrorCode: safeErrorCode(snapshot?.lastErrorCode ?? null),
    sourceUrl: IPO_SOURCE_URL,
    docsUrl: IPO_SOURCE_DOCS_URL,
    trackerUrl: IPO_TRACKER_URL,
  };
}

export async function getIpoTracker(
  db: PrismaClient,
  input: unknown,
  at = new Date(),
): Promise<IpoTrackerData> {
  const filters = ipoFiltersSchema.parse(input);
  const snapshot = await db.ipoSourceSnapshot.findUnique({ where: { source: IPO_SOURCE_ID } });
  const issues = await db.ipoIssue.findMany({
    orderBy: [{ openDate: "asc" }, { name: "asc" }],
    include: ipoIssueInclude,
  });

  const mapped: IpoIssueView[] = issues.map((issue) => mapIpoIssue(issue, at));

  const counts = {
    open: mapped.filter((issue) => issue.status === "open").length,
    upcoming: mapped.filter((issue) => issue.status === "upcoming").length,
  };
  const items = mapped
    .filter((issue) => issue.status === filters.scope)
    .sort((a, b) =>
      filters.scope === "open"
        ? a.dates.close.localeCompare(b.dates.close) || a.name.localeCompare(b.name)
        : a.dates.open.localeCompare(b.dates.open) || a.name.localeCompare(b.name));

  return {
    filters,
    source: mapIpoSource(snapshot, at),
    counts,
    items,
  };
}

export async function getIpoIssueDetail(
  db: PrismaClient,
  id: string,
  at = new Date(),
): Promise<{ issue: IpoIssueView; source: IpoSourceView } | null> {
  if (!ipoIdSchema.safeParse(id).success) return null;
  const [snapshot, issue] = await Promise.all([
    db.ipoSourceSnapshot.findUnique({ where: { source: IPO_SOURCE_ID } }),
    db.ipoIssue.findUnique({ where: { id }, include: ipoIssueInclude }),
  ]);
  if (!issue) return null;
  return {
    issue: mapIpoIssue(issue, at),
    source: mapIpoSource(snapshot, at),
  };
}
