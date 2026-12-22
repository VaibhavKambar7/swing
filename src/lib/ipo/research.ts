import { z } from "zod";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { ResearchError, type ResearchProvider } from "../research/schema";
import { sha256Hex } from "./documents";
import {
  IPO_RESEARCH_PROMPT_VERSION,
  ipoResearchSchemaFor,
  type IpoResearchInput,
} from "./schema";

const storedExcerptSchema = z.object({
  id: z.string().regex(/^page:\d{1,5}$/),
  page: z.number().int().min(1).max(100_000),
  text: z.string().min(1).max(5_000),
});
const storedExcerptsSchema = z.array(storedExcerptSchema).min(1).max(20);
const extractionMetaSchema = z.object({ truncated: z.boolean().optional() }).loose();

export type BuildIpoResearchInputResult =
  | { ok: true; input: IpoResearchInput; inputHash: string }
  | { ok: false; code: string };

export function buildIpoResearchInput(
  issue: {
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
    pageCount: number | null;
    excerpts: unknown;
    extractionMeta: unknown;
    extractedAt: Date | null;
  },
): BuildIpoResearchInputResult {
  if (document.status !== "extracted" || !document.contentVersion) return { ok: false, code: "DOCUMENT_NOT_EXTRACTED" };
  const excerpts = storedExcerptsSchema.safeParse(document.excerpts);
  if (!excerpts.success) return { ok: false, code: "EXCERPTS_MISSING" };
  const meta = extractionMetaSchema.safeParse(document.extractionMeta);
  const input: IpoResearchInput = {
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
    },
    excerpts: excerpts.data,
    extractedPageCount: document.pageCount ?? 0,
    includedExcerptCount: excerpts.data.length,
    contentTruncated: meta.success ? meta.data.truncated === true : true,
  };
  return { ok: true, input, inputHash: sha256Hex(JSON.stringify(input)) };
}

export type IpoAnalysisResult =
  | { status: "analyzed" | "duplicate"; documentId: string; documentVersion: string; reviewPriority?: string }
  | { status: "not_ready"; documentId: string };

export async function analyzeIpoDocument(
  db: PrismaClient,
  documentId: string,
  provider: ResearchProvider,
  signal?: AbortSignal,
): Promise<IpoAnalysisResult> {
  signal?.throwIfAborted();
  const document = await db.ipoDocument.findUnique({ where: { id: documentId }, include: { issue: true } });
  if (!document || !document.isCurrent || document.status !== "extracted" || !document.contentVersion) {
    return { status: "not_ready", documentId };
  }
  const built = buildIpoResearchInput(document.issue, document);
  if (!built.ok) return { status: "not_ready", documentId };
  const { input, inputHash } = built;
  const identities = provider.identities?.length ? provider.identities : [{ name: provider.name, model: provider.model }];
  const prior = await db.ipoAnalysis.findFirst({
    where: {
      documentId,
      documentVersion: document.contentVersion,
      promptVersion: IPO_RESEARCH_PROMPT_VERSION,
      inputHash,
      OR: identities.map((identity) => ({ provider: identity.name, model: identity.model })),
    },
    select: { id: true },
  });
  if (prior) return { status: "duplicate", documentId, documentVersion: document.contentVersion };

  if (!provider.analyzeIpo) throw new ResearchError("invalid_research_provider");
  const result = await provider.analyzeIpo(input, signal);
  signal?.throwIfAborted();
  const parsed = ipoResearchSchemaFor(input.excerpts.map((excerpt) => excerpt.id)).safeParse(result.assessment);
  if (!parsed.success) throw new ResearchError("invalid_research_output");
  const assessment = parsed.data;
  const evidence = input.excerpts.map((excerpt) => ({
    id: excerpt.id,
    page: excerpt.page,
    documentId: document.id,
    title: document.title,
    kind: document.kind,
    url: document.url,
    fileUrl: document.fileUrl,
  }));

  const inserted = await db.$transaction(async (tx) => {
    const current = await tx.ipoDocument.findFirst({
      where: { id: documentId, isCurrent: true, status: "extracted", contentVersion: document.contentVersion },
      select: { id: true },
    });
    if (!current) return false;
    const written = await tx.ipoAnalysis.createMany({
      data: [{
        documentId,
        documentVersion: document.contentVersion!,
        provider: result.provider ?? provider.name,
        model: result.model ?? provider.model,
        promptVersion: IPO_RESEARCH_PROMPT_VERSION,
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
    return written.count === 1;
  });

  return inserted
    ? { status: "analyzed", documentId, documentVersion: document.contentVersion, reviewPriority: assessment.reviewPriority }
    : { status: "duplicate", documentId, documentVersion: document.contentVersion };
}
