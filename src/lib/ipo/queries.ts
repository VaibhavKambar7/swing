import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client";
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

export type IpoTrackerData = {
  filters: IpoFilters;
  source: {
    state: "fresh" | "stale" | "unavailable";
    lastAttemptAt: Date | null;
    lastSuccessAt: Date | null;
    sourceUpdatedAt: Date | null;
    lastErrorCode: string | null;
    sourceUrl: string;
    docsUrl: string;
    trackerUrl: string;
  };
  counts: { open: number; upcoming: number };
  items: IpoIssueView[];
};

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

export async function getIpoTracker(
  db: PrismaClient,
  input: unknown,
  at = new Date(),
): Promise<IpoTrackerData> {
  const filters = ipoFiltersSchema.parse(input);
  const snapshot = await db.ipoSourceSnapshot.findUnique({ where: { source: IPO_SOURCE_ID } });
  const freshness = ipoSourceFreshness(snapshot, at);
  const issues = await db.ipoIssue.findMany({
    orderBy: [{ openDate: "asc" }, { name: "asc" }],
    include: {
      documents: {
        where: { isCurrent: true },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 1,
        include: {
          analyses: {
            where: { promptVersion: IPO_RESEARCH_PROMPT_VERSION },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            take: 8,
          },
        },
      },
    },
  });

  const mapped: IpoIssueView[] = issues.map((issue) => {
    const status = deriveIpoStatus(issue, at);
    const row = issue.documents[0] ?? null;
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
      dates: parseDates(issue.dates),
      status,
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
  });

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
    source: {
      state: freshness.state,
      lastAttemptAt: snapshot?.lastAttemptAt ?? null,
      lastSuccessAt: freshness.lastSuccessAt,
      sourceUpdatedAt: freshness.sourceUpdatedAt,
      lastErrorCode: safeErrorCode(snapshot?.lastErrorCode ?? null),
      sourceUrl: IPO_SOURCE_URL,
      docsUrl: IPO_SOURCE_DOCS_URL,
      trackerUrl: IPO_TRACKER_URL,
    },
    counts,
    items,
  };
}
