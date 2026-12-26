import { z } from "zod";
import type { Prisma, PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import {
  IPO_FULL_DOCUMENT_PROMPT_VERSION,
  IPO_FULL_PDF_INPUT_MODE,
  IPO_RESEARCH_PROMPT_VERSION,
  IPO_REVIEW_PRIORITY_LABELS,
  IPO_SOURCE_DOCS_URL,
  IPO_SOURCE_ID,
  IPO_SOURCE_URL,
  IPO_TRACKER_URL,
  ipoFullDocumentSchemaFor,
  ipoResearchSchemaFor,
  isIpoResearchEnabled,
  type IpoReviewPriority,
} from "./schema";
import { deriveIpoStatus, ipoSourceFreshness, type IpoLifecycleStatus } from "./status";
import {
  computeReconciliation,
  IPO_GURU_CALENDAR_ATTRIBUTION_TEXT,
  IPO_GURU_CALENDAR_ATTRIBUTION_URL,
  IPO_GURU_CALENDAR_DOCS_URL,
  IPO_GURU_CALENDAR_SOURCE_ID,
  IPO_GURU_CALENDAR_SOURCE_LABEL,
  IPO_GURU_CALENDAR_URL,
  IPO_RAHUL_SOURCE_LABEL,
} from "./reconcile";

export const ipoFiltersSchema = z.object({
  scope: z.enum(["open", "upcoming"]).default("open"),
  board: z.enum(["mainboard", "sme"]).default("mainboard"),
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
})).max(250);

export type IpoCitation = z.infer<typeof evidenceSchema>[number];
export type IpoSectionView = { text: string; citations: IpoCitation[] };
export type IpoFinancialMetricView = { label: string; value: string; period: string; citations: IpoCitation[] };
export type IpoAnalysisCoverage = {
  inputMode: "full_pdf" | "excerpts";
  fullDocument: boolean;
  pageCount: number | null;
  includedExcerptCount?: number;
  excerptChars?: number;
  truncated?: boolean;
  pdfByteSize?: number | null;
  pdfSha256?: string | null;
};
export type IpoAnalysisView = {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: IpoReviewPriority;
  priorityLabel: string;
  inputMode: "full_pdf" | "excerpts";
  fullDocument: boolean;
  coverage: IpoAnalysisCoverage;
  coverageLabel: string;
  summary: IpoSectionView;
  performance: IpoSectionView;
  financialMetrics: IpoFinancialMetricView[];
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
  reviewErrorCode: string | null;
  pageCount: number | null;
  excerptCount: number;
  excerptChars: number;
  extractionTruncated: boolean | null;
  fullPdfStored: boolean;
  pdfByteSize: number | null;
};

export type IpoReconciliationStatus = "confirmed" | "single_source" | "conflict" | "missing";

export type IpoIssueView = {
  id: string;
  sourceId: string;
  provenance: string;
  reconciliationStatus: IpoReconciliationStatus;
  reconciliationReason: string | null;
  missingSources: string[];
  conflictFields: string[];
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
  researchDisabled: boolean;
  document: IpoDocumentView | null;
  analysis: IpoAnalysisView | null;
  pendingReason: string | null;
};

export type IpoSourceStatusView = {
  id: string;
  label: string;
  state: "fresh" | "stale" | "unavailable";
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  sourceUpdatedAt: Date | null;
  lastErrorCode: string | null;
  sourceUrl: string;
  docsUrl: string;
  attributionUrl: string | null;
  attributionText: string | null;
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
  sources: IpoSourceStatusView[];
};

export type IpoTrackerData = {
  filters: IpoFilters;
  source: IpoSourceView;
  counts: { open: number; upcoming: number };
  items: IpoIssueView[];
};

const ipoIssueInclude = {
  sourceLinks: true,
  documents: {
    where: { isCurrent: true },
    orderBy: [{ updatedAt: "desc" as const }, { id: "desc" as const }],
    take: 1,
    include: {
      pdf: { select: { sha256: true, byteSize: true } },
      analyses: {
        where: {
          promptVersion: { in: [IPO_FULL_DOCUMENT_PROMPT_VERSION, IPO_RESEARCH_PROMPT_VERSION] },
        },
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: 24,
      },
    },
  },
} satisfies Prisma.IpoIssueInclude;

type IpoIssueRow = Prisma.IpoIssueGetPayload<{
  include: typeof ipoIssueInclude;
}>;

const extractionMetaSchema = z.object({
  truncated: z.boolean().optional(),
  inputMode: z.string().optional(),
  fullPdf: z.boolean().optional(),
  fullPdfStored: z.boolean().optional(),
  pdfByteSize: z.number().int().positive().optional(),
}).loose();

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

const fullCoverageSchema = z.object({
  inputMode: z.literal(IPO_FULL_PDF_INPUT_MODE),
  fullDocument: z.literal(true),
  pageCount: z.number().int().positive().max(100_000),
  pdfSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  pdfByteSize: z.number().int().positive().optional(),
  promptVersion: z.string().optional(),
}).loose();

const legacySnapshotSchema = z.object({
  extractedPageCount: z.number().int().nonnegative().optional(),
  includedExcerptCount: z.number().int().nonnegative().optional(),
  contentTruncated: z.boolean().optional(),
  excerpts: z.array(z.object({ text: z.string() }).loose()).optional(),
}).loose();

function resolveFinancialMetric(
  metric: { label: string; value: string; period: string; evidenceIds: string[] },
  evidenceById: Map<string, IpoCitation>,
): IpoFinancialMetricView | null {
  const citations: IpoCitation[] = [];
  for (const id of metric.evidenceIds) {
    const citation = evidenceById.get(id);
    if (!citation) return null;
    citations.push(citation);
  }
  return { label: metric.label, value: metric.value, period: metric.period, citations };
}

function evidenceByIdFor(
  evidence: IpoCitation[],
  pageCount: number | null,
  requirePageId: boolean,
): Map<string, IpoCitation> | null {
  const evidenceById = new Map(evidence.map((entry) => [entry.id, entry]));
  if (evidenceById.size !== evidence.length) return null;
  for (const entry of evidence) {
    if (entry.id !== `page:${entry.page}`) {
      if (requirePageId) return null;
      continue;
    }
    if (pageCount !== null && entry.page > pageCount) return null;
  }
  return evidenceById;
}

function resolveLegacyAnalysis(row: {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: string;
  assessment: unknown;
  evidence: unknown;
  inputSnapshot: unknown;
}, evidence: IpoCitation[], documentPageCount: number | null): IpoAnalysisView | null {
  const evidenceById = evidenceByIdFor(evidence, documentPageCount, false);
  if (!evidenceById) return null;
  const parsed = ipoResearchSchemaFor(evidence.map((entry) => entry.id)).safeParse(row.assessment);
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
  const snap = legacySnapshotSchema.safeParse(row.inputSnapshot);
  const snapshot = snap.success ? snap.data : {};
  const pageCount = snapshot.extractedPageCount ?? documentPageCount;
  const excerptCount = snapshot.includedExcerptCount ?? evidence.length;
  const excerptChars = snapshot.excerpts
    ? snapshot.excerpts.reduce((sum, entry) => sum + entry.text.length, 0)
    : undefined;
  const coverage: IpoAnalysisCoverage = {
    inputMode: "excerpts",
    fullDocument: false,
    pageCount,
    includedExcerptCount: excerptCount,
    ...(excerptChars !== undefined ? { excerptChars } : {}),
    ...(snapshot.contentTruncated !== undefined ? { truncated: snapshot.contentTruncated } : {}),
  };
  const pagesLabel = pageCount ? `${pageCount}-page document` : "document";
  const coverageLabel = `Legacy excerpt-only review: ${excerptCount} selected page excerpts from a ${pagesLabel}; not a full-PDF review`;
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    createdAt: row.createdAt,
    reviewPriority: assessment.reviewPriority,
    priorityLabel: IPO_REVIEW_PRIORITY_LABELS[assessment.reviewPriority],
    inputMode: "excerpts",
    fullDocument: false,
    coverage,
    coverageLabel,
    summary,
    performance,
    financialMetrics: [],
    useOfProceeds,
    valuation,
    risks,
    uncertainties: assessment.uncertainties,
  };
}

function resolveFullAnalysis(row: {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: string;
  assessment: unknown;
  evidence: unknown;
  coverage: unknown;
}, evidence: IpoCitation[], documentPageCount: number | null): IpoAnalysisView | null {
  const coverage = fullCoverageSchema.safeParse(row.coverage);
  if (!coverage.success) return null;
  if (documentPageCount === null || documentPageCount !== coverage.data.pageCount) return null;
  const pageCount = documentPageCount;
  const evidenceById = evidenceByIdFor(evidence, pageCount, true);
  if (!evidenceById) return null;
  const parsed = ipoFullDocumentSchemaFor(pageCount).safeParse(row.assessment);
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
  const financialMetrics: IpoFinancialMetricView[] = [];
  for (const metric of assessment.financialMetrics) {
    const resolved = resolveFinancialMetric(metric, evidenceById);
    if (!resolved) return null;
    financialMetrics.push(resolved);
  }
  if (!summary || !performance || !useOfProceeds || !valuation) return null;
  const analysisCoverage: IpoAnalysisCoverage = {
    inputMode: "full_pdf",
    fullDocument: true,
    pageCount,
    pdfByteSize: coverage.data.pdfByteSize ?? null,
    pdfSha256: coverage.data.pdfSha256 ?? null,
  };
  const sizeLabel = coverage.data.pdfByteSize
    ? `, ${(coverage.data.pdfByteSize / (1024 * 1024)).toFixed(1)} MB`
    : "";
  const coverageLabel = `Full-document review: complete ${pageCount}-page PDF${sizeLabel} supplied once natively`;
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    createdAt: row.createdAt,
    reviewPriority: assessment.reviewPriority,
    priorityLabel: IPO_REVIEW_PRIORITY_LABELS[assessment.reviewPriority],
    inputMode: "full_pdf",
    fullDocument: true,
    coverage: analysisCoverage,
    coverageLabel,
    summary,
    performance,
    financialMetrics,
    useOfProceeds,
    valuation,
    risks,
    uncertainties: assessment.uncertainties,
  };
}

function resolveAnalysis(row: {
  id: string;
  provider: string;
  model: string;
  createdAt: Date;
  reviewPriority: string;
  assessment: unknown;
  evidence: unknown;
  inputMode?: string;
  coverage?: unknown;
  inputSnapshot?: unknown;
}, documentPageCount: number | null): IpoAnalysisView | null {
  const evidence = evidenceSchema.safeParse(row.evidence);
  if (!evidence.success) return null;
  const full = row.inputMode === IPO_FULL_PDF_INPUT_MODE;
  return full
    ? resolveFullAnalysis({
      id: row.id,
      provider: row.provider,
      model: row.model,
      createdAt: row.createdAt,
      reviewPriority: row.reviewPriority,
      assessment: row.assessment,
      evidence: row.evidence,
      coverage: row.coverage,
    }, evidence.data, documentPageCount)
    : resolveLegacyAnalysis({
      id: row.id,
      provider: row.provider,
      model: row.model,
      createdAt: row.createdAt,
      reviewPriority: row.reviewPriority,
      assessment: row.assessment,
      evidence: row.evidence,
      inputSnapshot: row.inputSnapshot,
    }, evidence.data, documentPageCount);
}

function pendingReason(
  document: IpoDocumentView | null,
  analysis: IpoAnalysisView | null,
  researchDisabled: boolean,
): string | null {
  if (researchDisabled) return null;
  if (!document) return "No official RHP or prospectus link was found in the cached source.";
  if (document.status === "pending") return "Official document fetch and extraction are pending in the worker.";
  if (document.status === "insufficient") return "Legacy document text extraction was insufficient; full-PDF review is pending.";
  if (document.status === "failed") return "The official document could not be fetched or extracted.";
  if (document.status === "extracted" && analysis?.fullDocument) return null;
  if (document.reviewErrorCode) {
    return `${analysis ? "Legacy excerpt-only analysis shown. " : ""}Full-document review pending with error ${document.reviewErrorCode}.`;
  }
  if (analysis) return "Legacy excerpt-only analysis shown; full-document PDF review is pending.";
  return "Official document extracted; full-document background review is pending.";
}

function mapIpoIssue(issue: IpoIssueRow, at: Date): IpoIssueView {
  const status = deriveIpoStatus(issue, at);
  const today = marketDate(at);
  const dates = parseDates(issue.dates);
  const row = issue.documents[0] ?? null;
  const extractionMeta = row ? extractionMetaSchema.safeParse(row.extractionMeta) : null;
  const researchDisabled = !isIpoResearchEnabled(issue.board);
  const document: IpoDocumentView | null = row ? {
    id: row.id,
    url: row.url,
    fileUrl: row.fileUrl,
    title: row.title,
    kind: row.kind,
    status: row.status,
    errorCode: safeErrorCode(row.errorCode),
    reviewErrorCode: row.contentVersion && row.analysisErrorVersion === `${row.contentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}`
      ? safeErrorCode(row.analysisErrorCode)
      : null,
    pageCount: row.pageCount,
    excerptCount: row.excerptCount,
    excerptChars: row.excerptChars,
    extractionTruncated: extractionMeta?.success ? extractionMeta.data.truncated === true : null,
    fullPdfStored: Boolean(row.pdf) || Boolean(extractionMeta?.success && extractionMeta.data.fullPdfStored === true),
    pdfByteSize: row.pdf?.byteSize ?? (extractionMeta?.success ? extractionMeta.data.pdfByteSize ?? null : null),
  } : null;
  let analysis: IpoAnalysisView | null = null;
  if (!researchDisabled && row && row.status === "extracted" && row.contentVersion) {
    const candidates = row.analyses.filter((entry) => entry.documentVersion === row.contentVersion);
    for (const entry of candidates) {
      if (entry.inputMode === IPO_FULL_PDF_INPUT_MODE) {
        const resolved = resolveAnalysis(entry, row.pageCount);
        if (resolved?.fullDocument) {
          analysis = resolved;
          break;
        }
      }
    }
    if (!analysis) {
      for (const entry of candidates) {
        if (entry.inputMode !== IPO_FULL_PDF_INPUT_MODE) {
          const resolved = resolveAnalysis(entry, row.pageCount);
          if (resolved && !resolved.fullDocument) {
            analysis = resolved;
            break;
          }
        }
      }
    }
  }
  const sourceLinks = issue.sourceLinks ?? [];
  const computed = sourceLinks.length ? computeReconciliation(sourceLinks) : null;
  const reconciliationStatus = (issue.reconciliationStatus as IpoReconciliationStatus | undefined)
    ?? computed?.status
    ?? "single_source";
  const reconciliationReason = issue.reconciliationReason ?? computed?.reason ?? null;
  return {
    id: issue.id,
    sourceId: issue.sourceId,
    provenance: issue.provenance ?? IPO_SOURCE_ID,
    reconciliationStatus,
    reconciliationReason,
    missingSources: computed?.missingSources ?? [],
    conflictFields: computed?.conflictFields ?? [],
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
    researchDisabled,
    document,
    analysis,
    pendingReason: pendingReason(document, analysis, researchDisabled),
  };
}

type IpoSnapshotRow = {
  lastAttemptAt: Date | null;
  lastSuccessAt: Date | null;
  sourceUpdatedAt: Date | null;
  lastErrorCode: string | null;
};

function mapSourceStatus(
  id: string,
  label: string,
  snapshot: IpoSnapshotRow | null,
  at: Date,
  urls: { sourceUrl: string; docsUrl: string; attributionUrl: string | null; attributionText: string | null },
): IpoSourceStatusView {
  const freshness = ipoSourceFreshness(snapshot, at);
  return {
    id,
    label,
    state: freshness.state,
    lastAttemptAt: snapshot?.lastAttemptAt ?? null,
    lastSuccessAt: freshness.lastSuccessAt,
    sourceUpdatedAt: freshness.sourceUpdatedAt,
    lastErrorCode: safeErrorCode(snapshot?.lastErrorCode ?? null),
    sourceUrl: urls.sourceUrl,
    docsUrl: urls.docsUrl,
    attributionUrl: urls.attributionUrl,
    attributionText: urls.attributionText,
  };
}

function mapIpoSource(
  snapshot: IpoSnapshotRow | null,
  guruSnapshot: IpoSnapshotRow | null,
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
    sources: [
      mapSourceStatus(IPO_SOURCE_ID, IPO_RAHUL_SOURCE_LABEL, snapshot, at, {
        sourceUrl: IPO_SOURCE_URL,
        docsUrl: IPO_SOURCE_DOCS_URL,
        attributionUrl: null,
        attributionText: null,
      }),
      mapSourceStatus(IPO_GURU_CALENDAR_SOURCE_ID, IPO_GURU_CALENDAR_SOURCE_LABEL, guruSnapshot, at, {
        sourceUrl: IPO_GURU_CALENDAR_URL,
        docsUrl: IPO_GURU_CALENDAR_DOCS_URL,
        attributionUrl: IPO_GURU_CALENDAR_ATTRIBUTION_URL,
        attributionText: IPO_GURU_CALENDAR_ATTRIBUTION_TEXT,
      }),
    ],
  };
}

export async function getIpoTracker(
  db: PrismaClient,
  input: unknown,
  at = new Date(),
): Promise<IpoTrackerData> {
  const filters = ipoFiltersSchema.parse(input);
  const [snapshot, guruSnapshot, issues] = await Promise.all([
    db.ipoSourceSnapshot.findUnique({ where: { source: IPO_SOURCE_ID } }),
    db.ipoSourceSnapshot.findUnique({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } }),
    db.ipoIssue.findMany({
      orderBy: [{ openDate: "asc" }, { name: "asc" }],
      include: ipoIssueInclude,
    }),
  ]);

  const mapped: IpoIssueView[] = issues.map((issue) => mapIpoIssue(issue, at))
    .filter((issue) => issue.reconciliationStatus !== "missing");
  const boardIssues = mapped.filter((issue) =>
    filters.board === "sme" ? issue.board === "SME" : issue.board === "Mainboard");

  const counts = {
    open: boardIssues.filter((issue) => issue.status === "open").length,
    upcoming: boardIssues.filter((issue) => issue.status === "upcoming").length,
  };
  const items = boardIssues
    .filter((issue) => issue.status === filters.scope)
    .sort((a, b) =>
      filters.scope === "open"
        ? a.dates.close.localeCompare(b.dates.close) || a.name.localeCompare(b.name)
        : a.dates.open.localeCompare(b.dates.open) || a.name.localeCompare(b.name));

  return {
    filters,
    source: mapIpoSource(snapshot, guruSnapshot, at),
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
  const [snapshot, guruSnapshot, issue] = await Promise.all([
    db.ipoSourceSnapshot.findUnique({ where: { source: IPO_SOURCE_ID } }),
    db.ipoSourceSnapshot.findUnique({ where: { source: IPO_GURU_CALENDAR_SOURCE_ID } }),
    db.ipoIssue.findUnique({ where: { id }, include: ipoIssueInclude }),
  ]);
  if (!issue) return null;
  return {
    issue: mapIpoIssue(issue, at),
    source: mapIpoSource(snapshot, guruSnapshot, at),
  };
}
