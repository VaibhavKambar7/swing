import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { ResearchError, type ResearchProvider } from "../research/schema";
import { sha256Hex, IpoDocumentError, loadVerifiedIpoPdf, needsIpoDocumentReextract } from "./documents";
import { GEMINI_IPO_REQUEST_MAX_BYTES, geminiIpoRequestBodyBytes } from "./gemini-request";
import {
  IPO_FULL_DOCUMENT_PROMPT_VERSION,
  IPO_FULL_PDF_INPUT_MODE,
  IPO_FULL_PDF_MAX_BYTES,
  IPO_FULL_PDF_MAX_PAGES,
  ipoFullDocumentSchemaFor,
  isIpoResearchEnabled,
  type IpoResearchAssessment,
  type IpoResearchInput,
} from "./schema";

const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,99}$/;

function safeCode(value: string): string {
  return SAFE_CODE.test(value) ? value : "IPO_ANALYSIS_BLOCKED";
}

// A bounded lease prevents concurrent duplicate provider sends and lets a
// crashed worker's claim be reclaimed after expiry. Exactly-once delivery is
// not guaranteed if a provider call times out ambiguously; completed analyses
// are always skipped by document/content version + prompt version.
export const IPO_ANALYSIS_CLAIM_LEASE_MS = 10 * 60 * 1000;

export function ipoFullAnalysisDedupeKey(documentId: string, documentVersion: string): string {
  return `full_pdf:${documentId}:${documentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}`;
}

export function ipoAnalyzeJobDedupeKey(documentId: string, documentVersion: string, day: string): string {
  return `ipo:analyze:${documentId}:${documentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}:${day}`;
}

type IpoAnalysisClaimResult =
  | { acquired: true; key: string; token: string }
  | { acquired: false; claimLockedUntil: Date | null; retryAfterMs: number };

async function acquireIpoAnalysisClaim(
  db: PrismaClient,
  dedupeKey: string,
  documentId: string,
  documentVersion: string,
): Promise<IpoAnalysisClaimResult> {
  const token = randomUUID();
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + IPO_ANALYSIS_CLAIM_LEASE_MS);
  const rows = await db.$queryRaw<{ lockedBy: string }[]>`
    INSERT INTO "ipo_analysis_claims" (
      "dedupe_key", "document_id", "document_version", "prompt_version",
      "locked_by", "locked_until", "created_at", "updated_at"
    )
    VALUES (
      ${dedupeKey}, CAST(${documentId} AS uuid), ${documentVersion}, ${IPO_FULL_DOCUMENT_PROMPT_VERSION},
      ${token}, ${lockedUntil}, ${now}, ${now}
    )
    ON CONFLICT ("dedupe_key") DO UPDATE SET
      "locked_by" = EXCLUDED."locked_by",
      "locked_until" = EXCLUDED."locked_until",
      "updated_at" = EXCLUDED."updated_at"
    WHERE "ipo_analysis_claims"."locked_until" <= ${now}
    RETURNING "locked_by" AS "lockedBy"
  `;
  if (rows[0]?.lockedBy === token) return { acquired: true, key: dedupeKey, token };
  const held = await db.ipoAnalysisClaim.findUnique({
    where: { dedupeKey },
    select: { lockedUntil: true },
  });
  return {
    acquired: false,
    claimLockedUntil: held?.lockedUntil ?? null,
    retryAfterMs: held ? Math.max(1, held.lockedUntil.getTime() - Date.now()) : 1000,
  };
}

async function releaseIpoAnalysisClaim(db: PrismaClient, key: string, token: string): Promise<void> {
  await db.ipoAnalysisClaim.deleteMany({ where: { dedupeKey: key, lockedBy: token } }).catch(() => undefined);
}

export function ipoAnalysisBlockVersion(documentVersion: string): string {
  return `${documentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}`;
}

export async function hasCompletedIpoFullAnalysis(
  db: Pick<PrismaClient, "ipoAnalysis">,
  documentId: string,
  documentVersion: string,
): Promise<boolean> {
  const prior = await db.ipoAnalysis.findFirst({
    where: {
      documentId,
      documentVersion,
      promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
      inputMode: IPO_FULL_PDF_INPUT_MODE,
    },
    select: { id: true },
  });
  return Boolean(prior);
}

export function isIpoAnalysisBlocked(
  document: { analysisErrorCode: string | null; analysisErrorVersion: string | null },
  documentVersion: string,
): boolean {
  return Boolean(document.analysisErrorCode) &&
    document.analysisErrorVersion === ipoAnalysisBlockVersion(documentVersion);
}

export type BuildIpoResearchInputResult =
  | { ok: true; input: IpoResearchInput; inputHash: string; dedupeKey: string }
  | { ok: false; code: string };

export function buildIpoFullResearchInput(
  issue: {
    id: string;
    sourceId: string;
    name: string;
    brand: string | null;
    board: string;
    exchanges: unknown;
    symbolNse: string | null;
    symbolBse: string | null;
    isin: string | null;
    faceValue: number | null;
    priceBand: unknown;
    issuePrice: unknown;
    lotSize: number | null;
    minInvestment: number | null;
    sharesOffered: bigint | null;
    dates: unknown;
    sourceStatus: string;
  },
  document: {
    id: string;
    title: string;
    kind: string;
    url: string;
    fileUrl: string | null;
    filedOn: Date | null;
    status: string;
    contentVersion: string | null;
    contentHash: string | null;
    pageCount: number | null;
    byteSize: number | null;
    extractedAt: Date | null;
  },
): BuildIpoResearchInputResult {
  if (!isIpoResearchEnabled(issue.board)) return { ok: false, code: "SME_RESEARCH_DISABLED" };
  if (document.status !== "extracted" || !document.contentVersion || !document.contentHash) {
    return { ok: false, code: "DOCUMENT_NOT_EXTRACTED" };
  }
  if (!/^[0-9a-f]{64}$/.test(document.contentHash)) return { ok: false, code: "PDF_HASH_UNAVAILABLE" };
  if (!document.pageCount || document.pageCount < 1) return { ok: false, code: "PAGE_COUNT_UNAVAILABLE" };
  if (!document.byteSize || document.byteSize < 1) return { ok: false, code: "PDF_SIZE_UNAVAILABLE" };
  const input: IpoResearchInput = {
    inputMode: IPO_FULL_PDF_INPUT_MODE,
    promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
    ipo: {
      sourceId: issue.sourceId,
      name: issue.name,
      brand: issue.brand,
      board: issue.board,
      exchanges: Array.isArray(issue.exchanges) ? issue.exchanges.filter((value): value is string => typeof value === "string") : [],
      symbols: { nse: issue.symbolNse, bse: issue.symbolBse },
      isin: issue.isin,
      faceValue: issue.faceValue,
      priceBand: issue.priceBand,
      issuePrice: issue.issuePrice,
      lotSize: issue.lotSize,
      minInvestment: issue.minInvestment,
      sharesOffered: issue.sharesOffered === null ? null : issue.sharesOffered.toString(),
      dates: issue.dates,
      sourceStatus: issue.sourceStatus,
    },
    document: {
      title: document.title,
      kind: document.kind,
      url: document.url,
      fileUrl: document.fileUrl,
      filedOn: document.filedOn ? document.filedOn.toISOString().slice(0, 10) : null,
      extractedAt: document.extractedAt?.toISOString() ?? null,
      contentVersion: document.contentVersion,
      pageCount: document.pageCount,
      pdfSha256: document.contentHash,
      pdfByteSize: document.byteSize,
    },
    pageCount: document.pageCount,
    pdfSha256: document.contentHash,
    pdfByteSize: document.byteSize,
  };
  return {
    ok: true,
    input,
    inputHash: sha256Hex(JSON.stringify(input)),
    dedupeKey: ipoFullAnalysisDedupeKey(document.id, document.contentVersion),
  };
}

export type IpoAnalysisResult =
  | { status: "analyzed" | "duplicate"; documentId: string; documentVersion: string; reviewPriority?: string }
  | { status: "in_progress"; documentId: string; documentVersion: string; claimLockedUntil: Date | null; retryAfterMs: number }
  | { status: "not_ready"; documentId: string }
  | { status: "blocked"; documentId: string; documentVersion: string; code: string }
  | { status: "skipped_sme"; documentId: string };

function citedPages(assessment: IpoResearchAssessment & { financialMetrics: NonNullable<IpoResearchAssessment["financialMetrics"]> }): number[] {
  const pages = new Set<number>();
  const collect = (ids: string[]) => {
    for (const id of ids) {
      const page = Number(id.slice("page:".length));
      if (Number.isInteger(page) && page >= 1) pages.add(page);
    }
  };
  collect(assessment.summary.evidenceIds);
  collect(assessment.performance.evidenceIds);
  collect(assessment.useOfProceeds.evidenceIds);
  collect(assessment.valuation.evidenceIds);
  for (const risk of assessment.risks) collect(risk.evidenceIds);
  for (const metric of assessment.financialMetrics) collect(metric.evidenceIds);
  return [...pages].sort((a, b) => a - b);
}

export async function analyzeIpoDocument(
  db: PrismaClient,
  documentId: string,
  provider: ResearchProvider,
  signal?: AbortSignal,
  options: { fetcher?: typeof fetch; at?: Date } = {},
): Promise<IpoAnalysisResult> {
  signal?.throwIfAborted();
  const document = await db.ipoDocument.findUnique({ where: { id: documentId }, include: { issue: true } });
  if (!document || document.status !== "extracted" || !document.contentVersion) {
    return { status: "not_ready", documentId };
  }
  if (!isIpoResearchEnabled(document.issue.board)) return { status: "skipped_sme", documentId };
  if (!document.isCurrent) return { status: "not_ready", documentId };
  const documentVersion = document.contentVersion;

  const prior = await db.ipoAnalysis.findFirst({
    where: {
      documentId,
      documentVersion,
      promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
      inputMode: IPO_FULL_PDF_INPUT_MODE,
    },
    select: { id: true },
  });
  if (prior) return { status: "duplicate", documentId, documentVersion };

  const block = async (code: string): Promise<IpoAnalysisResult> => {
    const safe = safeCode(code);
    await db.ipoDocument.updateMany({
      where: { id: documentId, contentVersion: documentVersion },
      data: { analysisErrorCode: safe, analysisErrorVersion: ipoAnalysisBlockVersion(documentVersion) },
    });
    return { status: "blocked", documentId, documentVersion, code: safe };
  };

  if (isIpoAnalysisBlocked(document, documentVersion)) {
    return { status: "blocked", documentId, documentVersion, code: safeCode(document.analysisErrorCode!) };
  }
  if (needsIpoDocumentReextract(document)) return { status: "not_ready", documentId };

  const built = buildIpoFullResearchInput(document.issue, document);
  if (!built.ok) {
    if (built.code === "DOCUMENT_NOT_EXTRACTED") return { status: "not_ready", documentId };
    return block(built.code);
  }
  const { input, inputHash, dedupeKey } = built;
  if (input.pageCount > IPO_FULL_PDF_MAX_PAGES) return block("PDF_TOO_MANY_PAGES");
  if (input.pdfByteSize > IPO_FULL_PDF_MAX_BYTES) return block("PDF_TOO_LARGE_FOR_PROVIDER");
  if (!provider.analyzeIpo) throw new ResearchError("missing_gemini_api_key");
  if (provider.ipoBudgeted !== true) throw new ResearchError("ipo_budget_required");

  const claim = await acquireIpoAnalysisClaim(db, dedupeKey, documentId, documentVersion);
  if (!claim.acquired) {
    return {
      status: "in_progress",
      documentId,
      documentVersion,
      claimLockedUntil: claim.claimLockedUntil,
      retryAfterMs: claim.retryAfterMs,
    };
  }
  try {
    let pdf: { bytes: Uint8Array; sha256: string; byteSize: number };
    try {
      pdf = await loadVerifiedIpoPdf(db, {
        id: document.id,
        url: document.url,
        fileUrl: document.fileUrl,
        contentHash: document.contentHash,
      }, { fetcher: options.fetcher, signal, at: options.at });
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof IpoDocumentError) {
        if (!error.retryable) return block(error.code);
        throw new ResearchError("ipo_pdf_fetch_failed");
      }
      throw error;
    }
    signal?.throwIfAborted();
    if (pdf.byteSize > IPO_FULL_PDF_MAX_BYTES) return block("PDF_TOO_LARGE_FOR_PROVIDER");
    if (pdf.sha256 !== input.pdfSha256) return block("PDF_CONTENT_HASH_MISMATCH");
    if (geminiIpoRequestBodyBytes(input, pdf.bytes) > GEMINI_IPO_REQUEST_MAX_BYTES) {
      return block("GEMINI_REQUEST_TOO_LARGE");
    }

    const result = await provider.analyzeIpo(input, { bytes: pdf.bytes, mimeType: "application/pdf" }, signal);
    signal?.throwIfAborted();
    const parsed = ipoFullDocumentSchemaFor(input.pageCount).safeParse(result.assessment);
    if (!parsed.success) throw new ResearchError("invalid_research_output");
    const assessment = parsed.data;
    const pages = citedPages(assessment);
    const evidence = pages.map((page) => ({
      id: `page:${page}`,
      page,
      documentId: document.id,
      title: document.title,
      kind: document.kind,
      url: document.url,
      fileUrl: document.fileUrl,
    }));
    const coverage = {
      inputMode: IPO_FULL_PDF_INPUT_MODE,
      fullDocument: true,
      pageCount: input.pageCount,
      pdfSha256: input.pdfSha256,
      pdfByteSize: input.pdfByteSize,
      promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
      delivery: "inline_pdf_once",
    };

    const inserted = await db.$transaction(async (tx) => {
      const current = await tx.ipoDocument.findFirst({
        where: { id: documentId, isCurrent: true, status: "extracted", contentVersion: documentVersion },
        select: { id: true },
      });
      if (!current) return false;
      const written = await tx.ipoAnalysis.createMany({
        data: [{
          documentId,
          documentVersion,
          provider: result.provider ?? provider.name,
          model: result.model ?? provider.model,
          promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
          inputMode: IPO_FULL_PDF_INPUT_MODE,
          coverage,
          dedupeKey,
          inputHash,
          inputSnapshot: input as unknown as Prisma.InputJsonValue,
          reviewPriority: assessment.reviewPriority,
          assessment,
          evidence,
          inputTokens: result.inputTokens,
          outputTokens: result.outputTokens,
        }],
        skipDuplicates: true,
      });
      if (written.count !== 1) return false;
      await tx.ipoDocument.updateMany({
        where: { id: documentId, contentVersion: documentVersion },
        data: { analysisErrorCode: null, analysisErrorVersion: null },
      });
      await tx.ipoAnalysisClaim.deleteMany({ where: { dedupeKey, lockedBy: claim.token } });
      return true;
    });

    return inserted
      ? { status: "analyzed", documentId, documentVersion, reviewPriority: assessment.reviewPriority }
      : { status: "duplicate", documentId, documentVersion };
  } finally {
    await releaseIpoAnalysisClaim(db, claim.key, claim.token);
  }
}
