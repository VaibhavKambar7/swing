import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { PrismaPg } from "@prisma/adapter-pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "../src/generated/prisma/client";
import { getDailyAllowance, withDailyAllowance } from "../src/lib/research/allowance";
import { createGeminiProvider } from "../src/lib/research/gemini";
import { createResearchProvider } from "../src/lib/research/provider";
import type { ResearchProvider } from "../src/lib/research/schema";
import { analyzeIpoDocument, ipoAnalysisBlockVersion, ipoAnalyzeJobDedupeKey, IPO_ANALYSIS_CLAIM_LEASE_MS } from "../src/lib/ipo/research";
import { fetchAndExtractIssueDocument, IPO_EXTRACT_VERSION, ipoDocumentFetchDedupeKey, sha256Hex } from "../src/lib/ipo/documents";
import { getIpoIssueDetail } from "../src/lib/ipo/queries";
import { refreshIpoSource } from "../src/lib/ipo/source";
import {
  IPO_FULL_DOCUMENT_PROMPT_VERSION,
  IPO_FULL_PDF_INPUT_MODE,
  IPO_RESEARCH_PROMPT_VERSION,
  ipoFullDocumentSchemaFor,
  type IpoResearchInput,
} from "../src/lib/ipo/schema";
import { marketDate } from "../src/lib/market/calendar";
import { createJobHandlers } from "../src/lib/jobs/handlers";
import { enqueueJob } from "../src/lib/jobs/queue";
import { runJobOnce } from "../src/lib/jobs/runner";

const run = promisify(execFile);
let engine: PGlite;
let server: PGLiteSocketServer;
let db: PrismaClient;
let databaseUrl: string;

const limits = { assessments: 10, attempts: 10, ipoAssessments: 10, ipoAttempts: 10 };
const preparedAt = new Date("2026-12-22T06:00:00Z");

async function migrate() {
  return run(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: databaseUrl }, timeout: 30000,
  });
}

beforeAll(async () => {
  engine = await PGlite.create();
  server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1", maxConnections: 4 });
  await server.start();
  databaseUrl = `postgresql://postgres:postgres@${server.getServerConn()}/postgres?sslmode=disable`;
  await migrate();
  db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl, max: 1 }), log: [] });
}, 40000);

afterAll(async () => {
  await db?.$disconnect();
  await server?.stop();
  await engine?.close();
});

beforeEach(async () => {
  await db.$executeRaw`TRUNCATE ipo_analysis_claims, ipo_document_pdfs, ipo_analyses, ipo_documents, ipo_issues, ipo_source_snapshots, research_allowance_uses, jobs CASCADE`;
});

function syntheticPdf(label = "synthetic") {
  return Buffer.from(`%PDF-1.4\n% ${label} fixture only\n1 0 obj\n<<>>\nendobj\n%%EOF\n`, "latin1");
}

function validPdf(pageCount = 2) {
  const objects: string[] = [];
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  const kids = Array.from({ length: pageCount }, (_, index) => `${3 + index * 2} 0 R`);
  objects[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${pageCount} >>`;
  for (let index = 0; index < pageCount; index++) {
    objects[2 + index * 2] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${4 + index * 2} 0 R >>`;
    objects[3 + index * 2] = "<< /Length 0 >>\nstream\n\nendstream";
  }
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

function legacyAssessment() {
  return {
    reviewPriority: "WATCH",
    summary: { text: "Legacy excerpt summary.", evidenceIds: ["page:1"] },
    performance: { text: "Legacy excerpt performance.", evidenceIds: ["page:1"] },
    useOfProceeds: { text: "Legacy excerpt proceeds.", evidenceIds: ["page:1"] },
    valuation: { text: "Not available in the extracted excerpts.", evidenceIds: [] },
    risks: [{ text: "Legacy excerpt risk.", evidenceIds: ["page:1"] }],
    uncertainties: ["Legacy excerpt-only review."],
  };
}

function fullAssessment(pageCount = 3) {
  const last = Math.max(1, pageCount);
  return {
    reviewPriority: "WORTH_A_CLOSER_LOOK" as const,
    summary: { text: "Complete offer document summary.", evidenceIds: ["page:1"] },
    performance: { text: "Complete financial performance review.", evidenceIds: ["page:1", `page:${last}`] },
    financialMetrics: [{
      label: "Revenue from operations",
      value: "₹1,000 million",
      period: "FY2025",
      evidenceIds: ["page:1"],
    }],
    useOfProceeds: { text: "Complete objects of the issue.", evidenceIds: ["page:1"] },
    valuation: { text: "Not disclosed in the supplied PDF.", evidenceIds: [] },
    risks: [{ text: "Complete document risk.", evidenceIds: ["page:1"] }],
    uncertainties: ["Synthetic fixture only."],
  };
}

function geminiResponse(output: unknown, finishReason = "STOP") {
  return new Response(JSON.stringify({
    candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(output) }] } }],
    usageMetadata: { promptTokenCount: 123, candidatesTokenCount: 45 },
  }));
}

async function createIssue(overrides: Record<string, unknown> = {}) {
  return db.ipoIssue.create({
    data: {
      sourceId: `source-${Math.random().toString(36).slice(2)}`,
      name: "Synthetic Industries",
      board: "Mainboard",
      exchanges: ["NSE", "BSE"],
      dates: { open: "2026-12-20", close: "2026-12-25", allotment: "2026-12-26", listing: "2026-12-30" },
      openDate: new Date("2026-12-20T00:00:00.000Z"),
      closeDate: new Date("2026-12-25T00:00:00.000Z"),
      sourceStatus: "open",
      ...overrides,
    },
  });
}

async function createDocument(issueId: string, options: {
  status?: string;
  pageCount?: number;
  url?: string;
  fileUrl?: string | null;
  pdfBytes?: Buffer | null;
  contentHash?: string;
  contentVersion?: string;
} = {}) {
  const bytes = options.pdfBytes ?? syntheticPdf();
  const contentHash = options.contentHash ?? sha256Hex(bytes);
  const pageCount = options.pageCount ?? 3;
  const url = options.url ?? "https://www.sebi.gov.in/attachdocs/synthetic.pdf";
  const urlHash = sha256Hex(url);
  const contentVersion = options.contentVersion ?? `ipo-full-pdf-v2:${contentHash}`;
  const document = await db.ipoDocument.create({
    data: {
      issueId,
      url,
      fileUrl: options.fileUrl === undefined ? url : options.fileUrl,
      host: new URL(url).hostname,
      kind: "RHP",
      title: "Synthetic RHP",
      urlHash,
      isCurrent: true,
      status: options.status ?? "extracted",
      contentHash,
      contentVersion,
      pageCount,
      byteSize: bytes.byteLength,
      fetchedAt: preparedAt,
      extractedAt: preparedAt,
      excerptCount: 0,
      excerptChars: 0,
      excerpts: [],
      extractionMeta: { inputMode: IPO_FULL_PDF_INPUT_MODE, fullPdf: true, fullPdfStored: true },
    },
  });
  if (options.pdfBytes !== null) {
    await db.ipoDocumentPdf.create({
      data: { documentId: document.id, sha256: contentHash, byteSize: bytes.byteLength, bytes: new Uint8Array(bytes) },
    });
  }
  return { document, bytes, contentHash, contentVersion };
}

async function createLegacyAnalysis(issueId: string, documentId: string, contentVersion: string, pageCount = 2) {
  return db.ipoAnalysis.create({
    data: {
      documentId,
      documentVersion: contentVersion,
      provider: "legacy-provider",
      model: "legacy-model",
      promptVersion: IPO_RESEARCH_PROMPT_VERSION,
      inputHash: "legacy-hash",
      inputSnapshot: {
        extractedPageCount: pageCount,
        includedExcerptCount: 1,
        contentTruncated: true,
        excerpts: [{ id: "page:1", page: 1, text: "Legacy revenue excerpt" }],
      },
      reviewPriority: "WATCH",
      assessment: legacyAssessment(),
      evidence: [{
        id: "page:1",
        page: 1,
        documentId,
        title: "Synthetic RHP",
        kind: "RHP",
        url: "https://www.sebi.gov.in/attachdocs/synthetic.pdf",
        fileUrl: null,
      }],
    },
  });
}

function budgetedGemini(fetcher: typeof fetch, model = "gemini-test-model") {
  return withDailyAllowance(
    db,
    createGeminiProvider({ GEMINI_API_KEY: "synthetic-secret", GEMINI_MODEL: model }, fetcher),
    limits,
    "ipo",
  );
}

function budgetedMock(analyzeIpo: NonNullable<ResearchProvider["analyzeIpo"]>) {
  const provider: ResearchProvider = {
    name: "gemini",
    model: "mock-gemini",
    analyze: async () => { throw new Error("ordinary analyze not used"); },
    analyzeIpo,
  };
  return withDailyAllowance(db, provider, limits, "ipo");
}

describe("IPO full-PDF native analysis", () => {
  it("sends the complete stored PDF once to Gemini, validates page citations, and dedupes across provider/model", async () => {
    const issue = await createIssue();
    const { document, bytes, contentHash } = await createDocument(issue.id, { pageCount: 3 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(3)));
    const result = await analyzeIpoDocument(db, document.id, budgetedGemini(fetcher));

    expect(result).toMatchObject({ status: "analyzed", documentId: document.id, reviewPriority: "WORTH_A_CLOSER_LOOK" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test-model:generateContent");
    expect(options?.redirect).toBe("error");
    expect(options?.headers).toMatchObject({ "x-goog-api-key": "synthetic-secret" });
    const rawBody = String(options?.body);
    expect(rawBody).not.toContain("synthetic-secret");
    const body = JSON.parse(rawBody);
    expect(body.systemInstruction.parts[0].text).toContain("complete official offer document PDF");
    expect(body.systemInstruction.parts[0].text).toContain("page:<number>");
    expect(body.contents[0].parts[0].inlineData).toEqual({
      mimeType: "application/pdf",
      data: bytes.toString("base64"),
    });
    const metadata = JSON.parse(body.contents[0].parts[1].text);
    expect(metadata).toMatchObject({ inputMode: "full_pdf", pageCount: 3, promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION });
    expect(metadata).not.toHaveProperty("excerpts");
    expect(body.generationConfig.responseSchema.properties.financialMetrics).toBeDefined();

    const row = await db.ipoAnalysis.findFirstOrThrow({ where: { documentId: document.id } });
    expect(row).toMatchObject({
      provider: "gemini",
      model: "gemini-test-model",
      promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
      inputMode: "full_pdf",
      coverage: { inputMode: "full_pdf", fullDocument: true, pageCount: 3, pdfSha256: contentHash, pdfByteSize: bytes.byteLength },
      inputTokens: 123,
      outputTokens: 45,
    });
    expect(row.inputSnapshot).not.toHaveProperty("pdfBytes");
    expect(JSON.stringify(row.inputSnapshot)).not.toContain(bytes.toString("base64"));
    expect((row.evidence as { page: number }[]).map((entry) => entry.page)).toEqual([1, 3]);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 1, pending: 0, failed: 0, attempts: 1 });

    const otherFetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(3)));
    const duplicate = await analyzeIpoDocument(db, document.id, budgetedGemini(otherFetcher, "gemini-other-model"));
    expect(duplicate.status).toBe("duplicate");
    expect(otherFetcher).not.toHaveBeenCalled();
    expect(await db.ipoAnalysis.count({ where: { documentId: document.id } })).toBe(1);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 1, attempts: 1 });
  });

  it("rejects citations outside the document page count and does not persist an assessment", async () => {
    const issue = await createIssue();
    const { document } = await createDocument(issue.id, { pageCount: 2 });
    const bad = fullAssessment(3);
    bad.summary.evidenceIds = ["page:3"];
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(bad));
    await expect(analyzeIpoDocument(db, document.id, budgetedGemini(fetcher))).rejects.toMatchObject({ code: "invalid_research_output" });
    expect(await db.ipoAnalysis.count({ where: { documentId: document.id } })).toBe(0);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 0, failed: 1, attempts: 1 });
  });

  it("refuses to call the full-document API without budget", async () => {
    const issue = await createIssue();
    const { document } = await createDocument(issue.id, { pageCount: 2 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(2)));
    const unbudgeted = createGeminiProvider({ GEMINI_API_KEY: "synthetic-secret", GEMINI_MODEL: "gemini-test-model" }, fetcher);
    await expect(analyzeIpoDocument(db, document.id, unbudgeted)).rejects.toMatchObject({ code: "ipo_budget_required" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ attempts: 0 });
  });

  it("blocks oversized page counts as an explicit pending error without spending allowance", async () => {
    const issue = await createIssue();
    const { document } = await createDocument(issue.id, { pageCount: 1001 });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(3)));
    const result = await analyzeIpoDocument(db, document.id, budgetedGemini(fetcher));
    expect(result).toMatchObject({ status: "blocked", code: "PDF_TOO_MANY_PAGES" });
    expect(fetcher).not.toHaveBeenCalled();
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ attempts: 0 });
    const updated = await db.ipoDocument.findUniqueOrThrow({ where: { id: document.id } });
    expect(updated.analysisErrorCode).toBe("PDF_TOO_MANY_PAGES");
    expect(updated.analysisErrorVersion).toBe(ipoAnalysisBlockVersion(document.contentVersion!));
    expect(await analyzeIpoDocument(db, document.id, budgetedGemini(fetcher))).toMatchObject({ status: "blocked", code: "PDF_TOO_MANY_PAGES" });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("safely refetches a missing PDF from the official allowlist and verifies its content hash", async () => {
    const issue = await createIssue();
    const { bytes, contentHash } = await createDocumentlessValues();
    const { document } = await createDocument(issue.id, {
      pageCount: 2,
      pdfBytes: null,
      contentHash,
      fileUrl: "https://www.sebi.gov.in/attachdocs/refetch.pdf",
      url: "https://www.sebi.gov.in/attachdocs/refetch.pdf",
    });
    const analyzeIpo = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>().mockResolvedValue({
      assessment: fullAssessment(2), inputTokens: 10, outputTokens: 20,
    });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(bytes, { status: 200, headers: { "content-type": "application/pdf" } }));
    const result = await analyzeIpoDocument(db, document.id, budgetedMock(analyzeIpo), undefined, { fetcher });
    expect(result).toMatchObject({ status: "analyzed" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBeInstanceOf(URL);
    expect(String(fetcher.mock.calls[0][0])).toBe("https://www.sebi.gov.in/attachdocs/refetch.pdf");
    expect(fetcher.mock.calls[0][1]).toMatchObject({ method: "GET", redirect: "manual" });
    expect(analyzeIpo).toHaveBeenCalledTimes(1);
    const stored = await db.ipoDocumentPdf.findUniqueOrThrow({ where: { documentId: document.id } });
    expect(stored).toMatchObject({ sha256: contentHash, byteSize: bytes.byteLength });
    expect(sha256Hex(new Uint8Array(stored.bytes))).toBe(contentHash);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 1, attempts: 1 });
  });

  it("blocks a refetched PDF whose content hash differs from the extracted document", async () => {
    const issue = await createIssue();
    const { contentHash } = await createDocumentlessValues("expected");
    const { document } = await createDocument(issue.id, {
      pageCount: 2,
      pdfBytes: null,
      contentHash,
      fileUrl: "https://www.sebi.gov.in/attachdocs/refetch-mismatch.pdf",
      url: "https://www.sebi.gov.in/attachdocs/refetch-mismatch.pdf",
    });
    const analyzeIpo = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(syntheticPdf("different"), { status: 200 }));
    const result = await analyzeIpoDocument(db, document.id, budgetedMock(analyzeIpo), undefined, { fetcher });
    expect(result).toMatchObject({ status: "blocked", code: "PDF_CONTENT_HASH_MISMATCH" });
    expect(analyzeIpo).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(await db.ipoDocumentPdf.count()).toBe(0);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ attempts: 0 });
  });
});

async function createDocumentlessValues(label = "refetch") {
  const bytes = syntheticPdf(label);
  const contentHash = sha256Hex(bytes);
  return { bytes, contentHash };
}

describe("IPO legacy retention, new documents, SME exclusion and source refresh", () => {
  it("retains and accurately labels a legacy excerpt analysis until a full-document review succeeds", async () => {
    const issue = await createIssue();
    const { document, contentVersion } = await createDocument(issue.id, { pageCount: 3 });
    const legacy = await createLegacyAnalysis(issue.id, document.id, contentVersion, 3);

    const before = await getIpoIssueDetail(db, issue.id, new Date("2026-12-22T06:00:00Z"));
    expect(before?.issue.analysis).toMatchObject({
      id: legacy.id,
      inputMode: "excerpts",
      fullDocument: false,
    });
    expect(before?.issue.analysis?.coverageLabel).toContain("Legacy excerpt-only review");
    expect(before?.issue.analysis?.coverageLabel).toContain("not a full-PDF review");
    expect(before?.issue.pendingReason).toContain("Legacy excerpt-only analysis shown");
    expect(before?.issue.analysis?.financialMetrics).toEqual([]);

    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(3)));
    expect(await analyzeIpoDocument(db, document.id, budgetedGemini(fetcher))).toMatchObject({ status: "analyzed" });
    const after = await getIpoIssueDetail(db, issue.id, new Date("2026-12-22T06:00:00Z"));
    expect(after?.issue.analysis).toMatchObject({
      inputMode: "full_pdf",
      fullDocument: true,
      coverageLabel: expect.stringContaining("Full-document review"),
    });
    expect(after?.issue.analysis?.coverageLabel).toContain("complete 3-page PDF");
    expect(after?.issue.analysis?.financialMetrics).toHaveLength(1);
    expect(after?.issue.pendingReason).toBeNull();
    expect(await db.ipoAnalysis.count({ where: { documentId: document.id } })).toBe(2);
    expect(await db.ipoAnalysis.findUnique({ where: { id: legacy.id } })).not.toBeNull();
  });

  it("requires a new full-document analysis for a new document that supersedes the old one", async () => {
    const issue = await createIssue();
    const first = await createDocument(issue.id, { pageCount: 2, url: "https://www.sebi.gov.in/attachdocs/old.pdf" });
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => geminiResponse(fullAssessment(2)));
    const provider = budgetedGemini(fetcher);
    await analyzeIpoDocument(db, first.document.id, provider);

    await db.ipoDocument.update({ where: { id: first.document.id }, data: { isCurrent: false } });
    const second = await createDocument(issue.id, { pageCount: 2, url: "https://www.sebi.gov.in/attachdocs/new.pdf" });
    const result = await analyzeIpoDocument(db, second.document.id, provider);
    expect(result).toMatchObject({ status: "analyzed", documentId: second.document.id });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(await db.ipoAnalysis.count()).toBe(2);
  });

  it("skips SME document fetch, analysis, queued jobs and stored-analysis display without spending allowance", async () => {
    const issue = await createIssue({ board: "SME", name: "SME Synthetic" });
    const pendingDoc = await createDocument(issue.id, { status: "pending", pageCount: 2 });
    const fetcher = vi.fn<typeof fetch>();
    expect(await fetchAndExtractIssueDocument(db, pendingDoc.document.id, { fetcher })).toEqual({ status: "skipped" });
    expect(fetcher).not.toHaveBeenCalled();
    expect((await db.ipoDocument.findUniqueOrThrow({ where: { id: pendingDoc.document.id } })).attempts).toBe(0);

    const extracted = await createDocument(issue.id, { status: "extracted", pageCount: 2, url: "https://www.sebi.gov.in/attachdocs/sme.pdf" });
    await createLegacyAnalysis(issue.id, extracted.document.id, extracted.contentVersion, 2);
    const analyze = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>();
    const provider = budgetedMock(analyze);
    expect(await analyzeIpoDocument(db, extracted.document.id, provider)).toMatchObject({ status: "skipped_sme" });
    expect(analyze).not.toHaveBeenCalled();
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 0, pending: 0, failed: 0, attempts: 0 });

    await enqueueJob(db, {
      kind: "ipo.analyze",
      dedupeKey: "ipo-analyze-sme-noop",
      payload: { documentId: extracted.document.id },
      maxAttempts: 3,
    });
    expect(await runJobOnce(db, "test-worker", createJobHandlers(db))).toMatchObject({ status: "succeeded", kind: "ipo.analyze" });
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 0, attempts: 0 });
    expect(await db.ipoAnalysis.count({ where: { documentId: extracted.document.id } })).toBe(1);

    const detail = await getIpoIssueDetail(db, issue.id, new Date("2026-12-22T06:00:00Z"));
    expect(detail?.issue).toMatchObject({ board: "SME", researchDisabled: true, analysis: null, pendingReason: null });
    expect(await db.ipoAnalysis.count({ where: { documentId: extracted.document.id } })).toBe(1);
  });

  it("does not auto-enqueue completed or explicitly blocked full analyses, and never creates SME documents", async () => {
    const completedIssue = await createIssue({ sourceId: "completed-issue" });
    const completedDoc = await createDocument(completedIssue.id, {
      pageCount: 2,
      url: "https://www.sebi.gov.in/attachdocs/completed.pdf",
    });
    await db.ipoAnalysis.create({
      data: {
        documentId: completedDoc.document.id,
        documentVersion: completedDoc.contentVersion,
        provider: "gemini",
        model: "fixture-model",
        promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
        inputMode: IPO_FULL_PDF_INPUT_MODE,
        coverage: { inputMode: IPO_FULL_PDF_INPUT_MODE, fullDocument: true, pageCount: 2 },
        dedupeKey: `completed:${completedDoc.document.id}`,
        inputHash: "completed-hash",
        inputSnapshot: {},
        reviewPriority: "WATCH",
        assessment: {},
        evidence: [],
      },
    });

    const blockedIssue = await createIssue({ sourceId: "blocked-issue" });
    const blockedDoc = await createDocument(blockedIssue.id, {
      pageCount: 2,
      url: "https://www.sebi.gov.in/attachdocs/blocked.pdf",
    });
    await db.ipoDocument.update({
      where: { id: blockedDoc.document.id },
      data: { analysisErrorCode: "PDF_TOO_MANY_PAGES", analysisErrorVersion: ipoAnalysisBlockVersion(blockedDoc.contentVersion) },
    });

    const sourcePayload = {
      meta: { version: "1", dataset: "ipos", updated_at: "2026-12-22T00:00:00Z" },
      issues: [
        {
          id: "completed-issue", name: "Completed Issue", board: "Mainboard", exchanges: ["NSE"],
          dates: { open: "2026-12-20", close: "2026-12-25" }, status: "open",
          documents: [{ kind: "RHP", title: "Completed RHP", filed_on: "2026-12-19", url: "https://www.sebi.gov.in/attachdocs/completed.pdf" }],
        },
        {
          id: "blocked-issue", name: "Blocked Issue", board: "Mainboard", exchanges: ["BSE"],
          dates: { open: "2026-12-20", close: "2026-12-25" }, status: "open",
          documents: [{ kind: "RHP", title: "Blocked RHP", filed_on: "2026-12-19", url: "https://www.sebi.gov.in/attachdocs/blocked.pdf" }],
        },
        {
          id: "sme-issue", name: "SME Issue", board: "SME", exchanges: ["NSE"],
          dates: { open: "2026-12-20", close: "2026-12-25" }, status: "open",
          documents: [{ kind: "RHP", title: "SME RHP", filed_on: "2026-12-19", url: "https://www.sebi.gov.in/attachdocs/sme-refresh.pdf" }],
        },
      ],
      filings: [],
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(sourcePayload), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await refreshIpoSource(db, { fetcher, at: preparedAt, analyze: true });
    expect(await db.job.count()).toBe(0);
    const sme = await db.ipoIssue.findUniqueOrThrow({ where: { sourceId: "sme-issue" }, include: { documents: true } });
    expect(sme.documents).toHaveLength(0);
    expect(await db.ipoDocument.count()).toBe(2);
  });

  it("refetches legacy insufficient/failed documents with the current full-PDF extractor and keeps current failures controlled", async () => {
    const issue = await createIssue();
    const pdf = validPdf(2);
    const hash = sha256Hex(pdf);
    const legacy = await createDocument(issue.id, {
      status: "insufficient",
      pdfBytes: null,
      contentHash: hash,
      contentVersion: `ipo-pages-v1:${hash}`,
      pageCount: 1,
    });
    await db.ipoDocument.update({ where: { id: legacy.document.id }, data: { extractVersion: "ipo-pages-v1" } });
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(pdf, { status: 200, headers: { "content-type": "application/pdf" } }));
    const result = await fetchAndExtractIssueDocument(db, legacy.document.id, { fetcher, at: preparedAt });
    expect(result).toMatchObject({ status: "extracted" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const updated = await db.ipoDocument.findUniqueOrThrow({ where: { id: legacy.document.id } });
    expect(updated).toMatchObject({
      status: "extracted",
      extractVersion: IPO_EXTRACT_VERSION,
      pageCount: 2,
      errorCode: null,
    });
    expect(await db.ipoDocumentPdf.findUnique({ where: { documentId: legacy.document.id } })).not.toBeNull();

    const currentFailed = await createDocument(issue.id, {
      status: "failed",
      pdfBytes: null,
      url: "https://www.sebi.gov.in/attachdocs/current-failed.pdf",
    });
    await db.ipoDocument.update({ where: { id: currentFailed.document.id }, data: { extractVersion: IPO_EXTRACT_VERSION } });
    const blockedFetcher = vi.fn<typeof fetch>();
    expect(await fetchAndExtractIssueDocument(db, currentFailed.document.id, { fetcher: blockedFetcher, at: preparedAt }))
      .toEqual({ status: "skipped" });
    expect(blockedFetcher).not.toHaveBeenCalled();
  });

  it("schedules reextraction for legacy insufficient and legacy metadata-incomplete documents without blocking analysis", async () => {
    const insufficientIssue = await createIssue({ sourceId: "legacy-insufficient" });
    const insufficient = await createDocument(insufficientIssue.id, {
      status: "insufficient",
      pdfBytes: null,
      url: "https://www.sebi.gov.in/attachdocs/legacy-insufficient.pdf",
    });
    await db.ipoDocument.update({
      where: { id: insufficient.document.id },
      data: { extractVersion: "ipo-pages-v1", contentHash: null, pageCount: null, byteSize: null },
    });

    const missingIssue = await createIssue({ sourceId: "legacy-missing" });
    const missing = await createDocument(missingIssue.id, {
      status: "extracted",
      pdfBytes: null,
      url: "https://www.sebi.gov.in/attachdocs/legacy-missing.pdf",
    });
    await db.ipoDocument.update({
      where: { id: missing.document.id },
      data: { extractVersion: "ipo-pages-v1", contentHash: null, contentVersion: "ipo-pages-v1:legacy", pageCount: null, byteSize: null },
    });
    const analyze = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>();
    expect(await analyzeIpoDocument(db, missing.document.id, budgetedMock(analyze))).toMatchObject({ status: "not_ready" });
    expect(analyze).not.toHaveBeenCalled();
    expect((await db.ipoDocument.findUniqueOrThrow({ where: { id: missing.document.id } })).analysisErrorCode).toBeNull();

    const sourcePayload = {
      meta: { version: "1", dataset: "ipos", updated_at: "2026-12-22T00:00:00Z" },
      issues: [
        {
          id: "legacy-insufficient", name: "Legacy Insufficient", board: "Mainboard", exchanges: ["NSE"],
          dates: { open: "2026-12-20", close: "2026-12-25" }, status: "open",
          documents: [{ kind: "RHP", title: "Legacy Insufficient RHP", filed_on: "2026-12-19", url: "https://www.sebi.gov.in/attachdocs/legacy-insufficient.pdf" }],
        },
        {
          id: "legacy-missing", name: "Legacy Missing", board: "Mainboard", exchanges: ["BSE"],
          dates: { open: "2026-12-20", close: "2026-12-25" }, status: "open",
          documents: [{ kind: "RHP", title: "Legacy Missing RHP", filed_on: "2026-12-19", url: "https://www.sebi.gov.in/attachdocs/legacy-missing.pdf" }],
        },
      ],
      filings: [],
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(sourcePayload), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    await refreshIpoSource(db, { fetcher, at: preparedAt, analyze: true });
    const jobs = await db.job.findMany({ orderBy: { dedupeKey: "asc" } });
    expect(jobs.filter((job) => job.kind === "ipo.analyze")).toHaveLength(0);
    expect(jobs.filter((job) => job.kind === "ipo.document.fetch").map((job) => job.dedupeKey).sort()).toEqual([
      ipoDocumentFetchDedupeKey(insufficient.document.id, marketDate(preparedAt)),
      ipoDocumentFetchDedupeKey(missing.document.id, marketDate(preparedAt)),
    ].sort());
  });

  it("uses a durable in-flight claim so parallel workers send to the provider once", async () => {
    const issue = await createIssue();
    const { document } = await createDocument(issue.id, { pageCount: 2 });
    const analyze = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>().mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { assessment: fullAssessment(2), inputTokens: 10, outputTokens: 20 };
    });
    const provider = budgetedMock(analyze);
    const results = await Promise.all([
      analyzeIpoDocument(db, document.id, provider),
      analyzeIpoDocument(db, document.id, provider),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["analyzed", "in_progress"]);
    const inProgress = results.find((result) => result.status === "in_progress");
    expect(inProgress).toMatchObject({ status: "in_progress" });
    expect(inProgress?.status === "in_progress" ? inProgress.retryAfterMs : 0).toBeGreaterThan(0);
    expect(inProgress?.status === "in_progress" ? inProgress.claimLockedUntil : null).toBeInstanceOf(Date);
    expect(analyze).toHaveBeenCalledTimes(1);
    expect(await db.ipoAnalysis.count({ where: { documentId: document.id } })).toBe(1);
    expect(await db.ipoAnalysisClaim.count()).toBe(0);
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 1, attempts: 1 });

    const secondIssue = await createIssue();
    const second = await createDocument(secondIssue.id, { pageCount: 2, url: "https://www.sebi.gov.in/attachdocs/claim-second.pdf" });
    const dedupeKey = `full_pdf:${second.document.id}:${second.contentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}`;
    await db.ipoAnalysisClaim.create({
      data: {
        dedupeKey,
        documentId: second.document.id,
        documentVersion: second.contentVersion,
        promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
        lockedBy: "other-worker",
        lockedUntil: new Date(Date.now() + IPO_ANALYSIS_CLAIM_LEASE_MS),
      },
    });
    const secondAnalyze = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>().mockResolvedValue({
      assessment: fullAssessment(2), inputTokens: 10, outputTokens: 20,
    });
    expect(await analyzeIpoDocument(db, second.document.id, budgetedMock(secondAnalyze))).toMatchObject({ status: "in_progress" });
    expect(secondAnalyze).not.toHaveBeenCalled();
    await db.ipoAnalysisClaim.update({
      where: { dedupeKey },
      data: { createdAt: new Date(Date.now() - 2000), lockedUntil: new Date(Date.now() - 1000) },
    });
    expect(await analyzeIpoDocument(db, second.document.id, budgetedMock(secondAnalyze))).toMatchObject({ status: "analyzed" });
    expect(secondAnalyze).toHaveBeenCalledTimes(1);
    expect(await db.ipoAnalysisClaim.count()).toBe(0);
  });

  it("requeues a job pending after a held claim without consuming attempts or budget, then recovers after lease expiry", async () => {
    const issue = await createIssue();
    const { document, contentVersion } = await createDocument(issue.id, { pageCount: 2 });
    const dedupeKey = `full_pdf:${document.id}:${contentVersion}:${IPO_FULL_DOCUMENT_PROMPT_VERSION}`;
    await db.ipoAnalysisClaim.create({
      data: {
        dedupeKey,
        documentId: document.id,
        documentVersion: contentVersion,
        promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
        lockedBy: "crashed-worker",
        lockedUntil: new Date(Date.now() + 60_000),
      },
    });
    const job = await enqueueJob(db, {
      kind: "ipo.analyze",
      dedupeKey: ipoAnalyzeJobDedupeKey(document.id, contentVersion, marketDate(preparedAt)),
      payload: { documentId: document.id },
      maxAttempts: 3,
    });
    const saved = {
      fetch: globalThis.fetch,
      geminiKey: process.env.GEMINI_API_KEY,
      geminiModel: process.env.GEMINI_MODEL,
      provider: process.env.RESEARCH_PROVIDER,
      fallback: process.env.RESEARCH_FALLBACK_PROVIDER,
      groqKey: process.env.GROQ_API_KEY,
      assessmentLimit: process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT,
      attemptLimit: process.env.AI_DAILY_IPO_ATTEMPT_LIMIT,
    };
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => geminiResponse(fullAssessment(2)));
    process.env.GEMINI_API_KEY = "synthetic-secret";
    process.env.GEMINI_MODEL = "gemini-test-model";
    process.env.RESEARCH_PROVIDER = "gemini";
    process.env.RESEARCH_FALLBACK_PROVIDER = "none";
    process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT = "5";
    process.env.AI_DAILY_IPO_ATTEMPT_LIMIT = "5";
    vi.stubGlobal("fetch", fetcher);
    try {
      const first = await runJobOnce(db, "worker-before-lease", createJobHandlers(db));
      expect(first).toMatchObject({ status: "pending", jobId: job.id, kind: "ipo.analyze" });
      const pending = await db.job.findUniqueOrThrow({ where: { id: job.id } });
      expect(pending).toMatchObject({
        status: "pending",
        attempts: 0,
        completedAt: null,
        lastErrorCode: "IPO_ANALYSIS_IN_PROGRESS",
      });
      expect(pending.runAfter.getTime()).toBeGreaterThan(Date.now());
      expect(fetcher).not.toHaveBeenCalled();
      expect(await db.ipoAnalysis.count()).toBe(0);
      expect(await db.ipoAnalysisClaim.findUniqueOrThrow({ where: { dedupeKey } })).toMatchObject({ lockedBy: "crashed-worker" });
      expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 0, pending: 0, failed: 0, attempts: 0 });

      await db.ipoAnalysisClaim.update({
        where: { dedupeKey },
        data: { createdAt: new Date(Date.now() - 2000), lockedUntil: new Date(Date.now() - 1000) },
      });
      await db.job.update({ where: { id: job.id }, data: { runAfter: new Date(Date.now() - 1000) } });

      const second = await runJobOnce(db, "worker-after-lease", createJobHandlers(db));
      expect(second).toMatchObject({ status: "succeeded", jobId: job.id, kind: "ipo.analyze", attempt: 1 });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(await db.ipoAnalysis.count({ where: { documentId: document.id } })).toBe(1);
      expect(await db.ipoAnalysisClaim.count()).toBe(0);
      expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 1, attempts: 1 });
      expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "succeeded", attempts: 1 });
    } finally {
      vi.stubGlobal("fetch", saved.fetch);
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore("GEMINI_API_KEY", saved.geminiKey);
      restore("GEMINI_MODEL", saved.geminiModel);
      restore("RESEARCH_PROVIDER", saved.provider);
      restore("RESEARCH_FALLBACK_PROVIDER", saved.fallback);
      restore("GROQ_API_KEY", saved.groqKey);
      restore("AI_DAILY_IPO_ASSESSMENT_LIMIT", saved.assessmentLimit);
      restore("AI_DAILY_IPO_ATTEMPT_LIMIT", saved.attemptLimit);
    }
  });

  it("uses the canonical analyze job key for budget deferrals and releases the claim", async () => {
    const issue = await createIssue();
    const { document, contentVersion } = await createDocument(issue.id, { pageCount: 2 });
    const saved = {
      geminiKey: process.env.GEMINI_API_KEY,
      geminiModel: process.env.GEMINI_MODEL,
      provider: process.env.RESEARCH_PROVIDER,
      fallback: process.env.RESEARCH_FALLBACK_PROVIDER,
      assessmentLimit: process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT,
      attemptLimit: process.env.AI_DAILY_IPO_ATTEMPT_LIMIT,
    };
    process.env.GEMINI_API_KEY = "synthetic-secret";
    process.env.GEMINI_MODEL = "gemini-test-model";
    process.env.RESEARCH_PROVIDER = "groq";
    process.env.RESEARCH_FALLBACK_PROVIDER = "gemini";
    process.env.GROQ_API_KEY = "synthetic-groq-secret";
    process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT = "5";
    process.env.AI_DAILY_IPO_ATTEMPT_LIMIT = "0";
    try {
      await enqueueJob(db, {
        kind: "ipo.analyze",
        dedupeKey: "test:deferred-canonical",
        payload: { documentId: document.id },
        maxAttempts: 3,
      });
      expect(await runJobOnce(db, "deferred-worker", createJobHandlers(db))).toMatchObject({ status: "succeeded", kind: "ipo.analyze" });
      const deferred = await db.job.findFirstOrThrow({ where: { kind: "ipo.analyze", dedupeKey: { not: "test:deferred-canonical" } } });
      expect(deferred.dedupeKey).toBe(ipoAnalyzeJobDedupeKey(document.id, contentVersion, marketDate(deferred.runAfter)));
      expect(deferred.dedupeKey).not.toContain("deferred");
      expect(await db.ipoAnalysisClaim.count()).toBe(0);
      expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ attempts: 0 });
    } finally {
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore("GEMINI_API_KEY", saved.geminiKey);
      restore("GEMINI_MODEL", saved.geminiModel);
      restore("RESEARCH_PROVIDER", saved.provider);
      restore("RESEARCH_FALLBACK_PROVIDER", saved.fallback);
      restore("GROQ_API_KEY", undefined);
      restore("AI_DAILY_IPO_ASSESSMENT_LIMIT", saved.assessmentLimit);
      restore("AI_DAILY_IPO_ATTEMPT_LIMIT", saved.attemptLimit);
    }
  });

  it("attributes IPO results to Gemini and its actual model when Groq is the ordinary primary", async () => {
    const bytes = syntheticPdf("attribution");
    const sha = sha256Hex(bytes);
    const input: IpoResearchInput = {
      inputMode: "full_pdf",
      promptVersion: IPO_FULL_DOCUMENT_PROMPT_VERSION,
      ipo: {
        sourceId: "attr", name: "Attribution Issuer", brand: null, board: "Mainboard", exchanges: ["NSE"],
        symbols: { nse: null, bse: null }, isin: null, faceValue: null, priceBand: null, issuePrice: null,
        lotSize: null, minInvestment: null, sharesOffered: null, dates: {}, sourceStatus: "open",
      },
      document: {
        title: "RHP", kind: "RHP", url: "https://www.sebi.gov.in/attachdocs/attr.pdf", fileUrl: null,
        filedOn: null, extractedAt: null, contentVersion: `ipo-full-pdf-v2:${sha}`,
        pageCount: 2, pdfSha256: sha, pdfByteSize: bytes.byteLength,
      },
      pageCount: 2,
      pdfSha256: sha,
      pdfByteSize: bytes.byteLength,
    };
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(geminiResponse(fullAssessment(2)));
    const provider = createResearchProvider({
      RESEARCH_PROVIDER: "groq",
      RESEARCH_FALLBACK_PROVIDER: "gemini",
      GROQ_API_KEY: "synthetic-groq-secret",
      GROQ_MODEL: "openai/gpt-oss-20b",
      GEMINI_API_KEY: "synthetic-gemini-secret",
      GEMINI_MODEL: "gemini-actual-model",
    }, fetcher);
    const result = await provider.analyzeIpo!(input, { bytes, mimeType: "application/pdf" });
    expect(result).toMatchObject({ provider: "gemini", model: "gemini-actual-model" });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(String(fetcher.mock.calls[0][0])).toContain("/models/gemini-actual-model:generateContent");
  });

  it("blocks serialized requests above the conservative UTF-8 cap before budget or provider work", async () => {
    const issue = await createIssue();
    const large = Buffer.alloc(15 * 1024 * 1024 + 1024, 0x20);
    Buffer.from("%PDF-1.4\n", "latin1").copy(large, 0);
    const { document } = await createDocument(issue.id, {
      pageCount: 2,
      pdfBytes: large,
      url: "https://www.sebi.gov.in/attachdocs/request-cap.pdf",
    });
    const analyze = vi.fn<NonNullable<ResearchProvider["analyzeIpo"]>>();
    const result = await analyzeIpoDocument(db, document.id, budgetedMock(analyze));
    expect(result).toMatchObject({ status: "blocked", code: "GEMINI_REQUEST_TOO_LARGE" });
    expect(analyze).not.toHaveBeenCalled();
    expect(await getDailyAllowance(db, limits, "ipo")).toMatchObject({ success: 0, pending: 0, failed: 0, attempts: 0 });
    expect((await db.ipoDocument.findUniqueOrThrow({ where: { id: document.id } })).analysisErrorCode).toBe("GEMINI_REQUEST_TOO_LARGE");
  });

  it("preserves the sanitized provider HTTP status in job and allowance failure codes", async () => {
    const issue = await createIssue();
    const { document } = await createDocument(issue.id, { pageCount: 2 });
    const saved = {
      fetch: globalThis.fetch,
      geminiKey: process.env.GEMINI_API_KEY,
      geminiModel: process.env.GEMINI_MODEL,
      provider: process.env.RESEARCH_PROVIDER,
      fallback: process.env.RESEARCH_FALLBACK_PROVIDER,
      assessmentLimit: process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT,
      attemptLimit: process.env.AI_DAILY_IPO_ATTEMPT_LIMIT,
    };
    process.env.GEMINI_API_KEY = "synthetic-secret";
    process.env.GEMINI_MODEL = "gemini-test-model";
    process.env.RESEARCH_PROVIDER = "gemini";
    process.env.RESEARCH_FALLBACK_PROVIDER = "none";
    process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT = "5";
    process.env.AI_DAILY_IPO_ATTEMPT_LIMIT = "5";
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("provider error detail", { status: 429 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const job = await enqueueJob(db, {
        kind: "ipo.analyze",
        dedupeKey: "test:provider-http-status",
        payload: { documentId: document.id },
        maxAttempts: 3,
      });
      expect(await runJobOnce(db, "status-worker", createJobHandlers(db))).toMatchObject({
        status: "retry",
        jobId: job.id,
        errorCode: "IPO_ANALYSIS_HTTP_429",
      });
      expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
        status: "retry",
        lastErrorCode: "IPO_ANALYSIS_HTTP_429",
      });
      expect(await db.researchAllowanceUse.findFirstOrThrow({ where: { purpose: "ipo" } })).toMatchObject({
        provider: "gemini",
        model: "gemini-test-model",
        status: "failed",
        errorCode: "provider_http_error_429",
      });
      expect(await db.ipoAnalysis.count()).toBe(0);
    } finally {
      vi.stubGlobal("fetch", saved.fetch);
      const restore = (key: string, value: string | undefined) => {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      };
      restore("GEMINI_API_KEY", saved.geminiKey);
      restore("GEMINI_MODEL", saved.geminiModel);
      restore("RESEARCH_PROVIDER", saved.provider);
      restore("RESEARCH_FALLBACK_PROVIDER", saved.fallback);
      restore("AI_DAILY_IPO_ASSESSMENT_LIMIT", saved.assessmentLimit);
      restore("AI_DAILY_IPO_ATTEMPT_LIMIT", saved.attemptLimit);
    }
  });

  it("rejects noncanonical page citation IDs", () => {
    const schema = ipoFullDocumentSchemaFor(3);
    const canonical = fullAssessment(3);
    expect(schema.safeParse(canonical).success).toBe(true);
    for (const badId of ["page:01", "page:0", "page:1.0", "page:1 ", "page:+1"]) {
      const bad = { ...canonical, summary: { ...canonical.summary, evidenceIds: [badId] } };
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});
