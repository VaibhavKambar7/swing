import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client";
import {
  fetchBoundedIpoResource,
  IpoNetworkError,
  IPO_OFFICIAL_HOSTS,
  validateOfficialIpoUrl,
} from "./network";
import {
  IPO_FULL_PDF_INPUT_MODE,
  IPO_FULL_PDF_MAX_BYTES,
  isIpoResearchEnabled,
  type IpoDocumentCandidate,
} from "./schema";

export const IPO_EXTRACT_VERSION = "ipo-full-pdf-v2";

export type IpoExtractionState = {
  extractVersion?: string | null;
  status: string;
  contentVersion?: string | null;
  contentHash?: string | null;
  pageCount?: number | null;
  byteSize?: number | null;
};

export function needsIpoDocumentReextract(document: IpoExtractionState): boolean {
  if (document.extractVersion === IPO_EXTRACT_VERSION) return false;
  if (document.status === "insufficient" || document.status === "failed") return true;
  if (document.status === "extracted") {
    return !document.contentVersion ||
      !document.contentHash ||
      document.pageCount === null ||
      document.pageCount === undefined ||
      document.pageCount < 1 ||
      document.byteSize === null ||
      document.byteSize === undefined ||
      document.byteSize < 1;
  }
  return false;
}

export function ipoDocumentFetchDedupeKey(documentId: string, day: string): string {
  return `ipo:document:fetch:${documentId}:${IPO_EXTRACT_VERSION}:${day}`;
}
export const IPO_DOCUMENT_MAX_BYTES = IPO_FULL_PDF_MAX_BYTES;
export const IPO_HTML_MAX_BYTES = 2 * 1024 * 1024;
export const IPO_TEXT_MAX_BYTES = 5 * 1024 * 1024;
export const IPO_MAX_EXCERPTS = 16;
export const IPO_MAX_EXCERPT_CHARS = 52_000;
export const IPO_MAX_PER_PAGE_CHARS = 3_600;
export const IPO_MIN_EXCERPTS = 2;
export const IPO_MIN_EXCERPT_CHARS = 800;
const FETCH_TIMEOUT_MS = 30_000;
const EXTRACTION_TIMEOUT_MS = 45_000;

export class IpoDocumentError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
  ) {
    super(`IPO document processing failed: ${code}`);
    this.name = "IpoDocumentError";
  }
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

const documentKinds: Record<string, { kind: string; priority: number }> = {
  prospectus: { kind: "Prospectus", priority: 0 },
  "final prospectus": { kind: "Prospectus", priority: 0 },
  rhp: { kind: "RHP", priority: 1 },
  "red herring prospectus": { kind: "RHP", priority: 1 },
  drhp: { kind: "DRHP", priority: 2 },
  udrhp: { kind: "UDRHP", priority: 2 },
};

// Only final/red-herring offer documents are eligible; addenda, notices and
// abridged marketing documents are intentionally excluded.
export function selectOfficialDocument(candidates: IpoDocumentCandidate[]): IpoDocumentCandidate | null {
  let best: { candidate: IpoDocumentCandidate; priority: number; filedOn: string } | null = null;
  for (const candidate of candidates) {
    const kind = documentKinds[candidate.kind.trim().toLowerCase()];
    if (!kind) continue;
    const validUrl = validateOfficialIpoUrl(candidate.url);
    if (!validUrl) continue;
    const filedOn = candidate.filedOn ?? "";
    if (!best ||
      kind.priority < best.priority ||
      (kind.priority === best.priority && filedOn > best.filedOn)) {
      best = { candidate: { ...candidate, url: validUrl.href, kind: kind.kind, title: candidate.title.trim().slice(0, 500) }, priority: kind.priority, filedOn };
    }
  }
  return best?.candidate ?? null;
}

function extractPdfLinks(html: string, baseUrl: URL): string[] {
  const links = new Set<string>();
  const decoded = html.replaceAll("&amp;", "&");
  const matches = decoded.match(/https?:\/\/[^\s"'<>\\]+?\.pdf(?:\?[^\s"'<>\\]*)?/gi) ?? [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[),.;]+$/, "");
    const url = validateOfficialIpoUrl(cleaned, baseUrl);
    if (url) links.add(url.href);
  }
  return [...links];
}

export function chooseOfficialPdfLink(links: string[]): string | null {
  let best: { url: string; score: number } | null = null;
  for (const link of links) {
    const url = validateOfficialIpoUrl(link);
    if (!url) continue;
    let score = 0;
    if (/\/attachdocs\//i.test(url.pathname)) score += 10;
    if (/\/commondocs\//i.test(url.pathname)) score += 3;
    if (/_ap_p\.pdf$/i.test(url.pathname)) score -= 4;
    if (/abridged/i.test(url.pathname)) score -= 4;
    if (!best || score > best.score) best = { url: url.href, score };
  }
  return best?.url ?? null;
}

export async function resolveOfficialPdfUrl(
  originalUrl: string,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<string> {
  const valid = validateOfficialIpoUrl(originalUrl);
  if (!valid) throw new IpoDocumentError("UNSAFE_DOCUMENT_URL", false);
  if (/\.pdf$/i.test(valid.pathname)) return valid.href;

  let html: string;
  try {
    const page = await fetchBoundedIpoResource(valid.href, {
      fetcher: options.fetcher,
      signal: options.signal,
      allowedHosts: IPO_OFFICIAL_HOSTS,
      maxBytes: IPO_HTML_MAX_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: { Accept: "text/html, application/xhtml+xml" },
    });
    html = new TextDecoder("utf-8", { fatal: false }).decode(page.bytes);
  } catch (error) {
    if (error instanceof IpoNetworkError) throw new IpoDocumentError(error.code, error.retryable);
    throw error;
  }

  const pdfUrl = chooseOfficialPdfLink(extractPdfLinks(html, valid));
  if (!pdfUrl) throw new IpoDocumentError("NO_OFFICIAL_PDF", false);
  return pdfUrl;
}

type PageText = { page: number; text: string };

function normalizePageText(value: string): string {
  return value
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function splitPdfPages(text: string): PageText[] {
  const rawPages = text.split("\f");
  if (rawPages.length > 1 && !rawPages[rawPages.length - 1]?.trim()) rawPages.pop();
  return rawPages.map((page, index) => ({ page: index + 1, text: normalizePageText(page) }));
}

function runPdfInfo(inputPath: string, signal?: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const child = spawn("pdfinfo", [inputPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    let total = 0;
    const finish = (error?: Error, value?: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(value ?? 0);
    };
    const kill = () => {
      try { child.kill("SIGKILL"); } catch { /* process already exited */ }
    };
    const timer = setTimeout(() => {
      kill();
      finish(new IpoDocumentError("PDF_PAGE_COUNT_TIMEOUT", true));
    }, EXTRACTION_TIMEOUT_MS);
    const onAbort = () => {
      kill();
      finish(signal?.reason instanceof Error ? signal.reason : new IpoDocumentError("PDF_PAGE_COUNT_CANCELLED", false));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(new IpoDocumentError(error.code === "ENOENT" ? "PDF_PAGE_COUNT_UNAVAILABLE" : "PDF_PAGE_COUNT_FAILED", false));
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > 64 * 1024) {
        kill();
        finish(new IpoDocumentError("PDF_PAGE_COUNT_TOO_LARGE", false));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", () => undefined);
    child.on("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new IpoDocumentError("PDF_PAGE_COUNT_UNAVAILABLE", false));
        return;
      }
      const output = Buffer.concat(chunks, total).toString("utf8");
      const match = /^\s*Pages:\s+(\d{1,6})\s*$/m.exec(output);
      const pages = match ? Number(match[1]) : NaN;
      if (!Number.isInteger(pages) || pages < 1) {
        finish(new IpoDocumentError("PDF_PAGE_COUNT_UNAVAILABLE", false));
        return;
      }
      finish(undefined, pages);
    });
  });
}

export function extractPdfPageCount(bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
  return mkdtemp(join(tmpdir(), "swing-ipo-")).then((directory) => {
    const inputPath = join(directory, "document.pdf");
    return writeFile(inputPath, bytes, { mode: 0o600 })
      .then(() => runPdfInfo(inputPath, signal))
      .finally(() => rm(directory, { recursive: true, force: true }).catch(() => undefined));
  });
}

export async function loadVerifiedIpoPdf(
  db: PrismaClient,
  document: {
    id: string;
    url: string;
    fileUrl: string | null;
    contentHash: string | null;
  },
  options: { fetcher?: typeof fetch; signal?: AbortSignal; at?: Date } = {},
): Promise<{ bytes: Uint8Array; sha256: string; byteSize: number; source: "stored" | "refetched" }> {
  const expected = document.contentHash;
  if (!expected || !/^[0-9a-f]{64}$/.test(expected)) throw new IpoDocumentError("PDF_HASH_UNAVAILABLE", false);
  const stored = await db.ipoDocumentPdf.findUnique({ where: { documentId: document.id } });
  if (stored) {
    const bytes = new Uint8Array(stored.bytes);
    const validSize = bytes.byteLength > 0 && bytes.byteLength <= IPO_DOCUMENT_MAX_BYTES;
    const hash = validSize ? sha256Hex(bytes) : "";
    const validPdf = validSize && Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-");
    if (validPdf && stored.sha256 === expected && stored.byteSize === bytes.byteLength && hash === expected) {
      return { bytes, sha256: hash, byteSize: bytes.byteLength, source: "stored" };
    }
  }

  const original = validateOfficialIpoUrl(document.url);
  if (!original) throw new IpoDocumentError("UNSAFE_DOCUMENT_URL", false);
  const storedFileUrl = document.fileUrl ? validateOfficialIpoUrl(document.fileUrl) : null;
  const pdfUrl = storedFileUrl?.href ?? await resolveOfficialPdfUrl(original.href, {
    fetcher: options.fetcher,
    signal: options.signal,
  });

  let bytes: Uint8Array;
  try {
    const pdf = await fetchBoundedIpoResource(pdfUrl, {
      fetcher: options.fetcher,
      signal: options.signal,
      allowedHosts: IPO_OFFICIAL_HOSTS,
      maxBytes: IPO_DOCUMENT_MAX_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      headers: { Accept: "application/pdf" },
    });
    bytes = pdf.bytes;
  } catch (error) {
    if (error instanceof IpoNetworkError) throw new IpoDocumentError(error.code, error.retryable);
    throw error;
  }
  if (!Buffer.from(bytes.subarray(0, 1024)).toString("latin1").includes("%PDF-")) {
    throw new IpoDocumentError("NOT_A_PDF", false);
  }
  const hash = sha256Hex(bytes);
  if (hash !== expected) throw new IpoDocumentError("PDF_CONTENT_HASH_MISMATCH", false);
  const at = options.at ?? new Date();
  await db.ipoDocumentPdf.upsert({
    where: { documentId: document.id },
    create: { documentId: document.id, sha256: hash, byteSize: bytes.byteLength, bytes: Buffer.from(bytes), storedAt: at },
    update: { sha256: hash, byteSize: bytes.byteLength, bytes: Buffer.from(bytes), storedAt: at },
  });
  return { bytes, sha256: hash, byteSize: bytes.byteLength, source: "refetched" };
}

const keywordGroups = [
  {
    weight: 5,
    patterns: [
      /objects? of the (?:issue|offer)/i,
      /use of proceeds/i,
      /utilisation of proceeds/i,
      /utilization of proceeds/i,
      /deployment of proceeds/i,
      /net proceeds/i,
    ],
  },
  {
    weight: 4,
    patterns: [
      /restated financial statements?/i,
      /statement of profit and loss/i,
      /profit (?:after|before) tax/i,
      /profit for the (?:year|period)/i,
      /revenue from operations/i,
      /total revenue/i,
      /operating revenue/i,
      /\bebitda\b/i,
      /cash (?:flow|flows)/i,
      /net cash/i,
      /borrowings?/i,
      /indebtedness/i,
      /total debt/i,
      /debt[- ]to[- ]equity/i,
      /finance costs?/i,
      /interest coverage/i,
      /net worth/i,
      /total equity/i,
      /diluted earnings per share/i,
      /earnings per share/i,
    ],
  },
  {
    weight: 4,
    patterns: [
      /basis of issue price/i,
      /issue price/i,
      /price[- ]to[- ]earnings/i,
      /\bp\/e\b/i,
      /valuation/i,
      /market capitali[sz]ation/i,
      /enterprise value/i,
      /ev\/ebitda/i,
    ],
  },
  {
    weight: 3,
    patterns: [
      /risk factors?/i,
      /internal risks?/i,
      /external risks?/i,
      /material adverse/i,
      /contingent liabilit/i,
      /litigation/i,
      /regulatory risk/i,
    ],
  },
];

function countMatches(text: string, pattern: RegExp): number {
  const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
  return text.match(new RegExp(pattern.source, flags))?.length ?? 0;
}

function pageScore(text: string): number {
  if (!text) return 0;
  let score = 0;
  for (const group of keywordGroups) {
    let hits = 0;
    for (const pattern of group.patterns) hits += Math.min(3, countMatches(text, pattern));
    if (hits > 0) score += group.weight * Math.min(3, hits);
  }
  if (/\d/.test(text) && /(?:₹|rs\.?|lakh|million|crore|%|ebitda|revenue|profit|cash|debt|borrowings?)/i.test(text)) score += 2;
  return score;
}

function pageSnippet(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const regex = new RegExp(keywordGroups.flatMap((group) => group.patterns.map((pattern) => pattern.source)).join("|"), "gi");
  const windows: [number, number][] = [];
  for (const match of text.matchAll(regex)) {
    const index = match.index ?? 0;
    windows.push([Math.max(0, index - 700), Math.min(text.length, index + 1800)]);
    if (windows.length >= 12) break;
  }
  if (!windows.length) return text.slice(0, maxChars).trim();

  windows.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const window of windows) {
    const last = merged[merged.length - 1];
    if (last && window[0] <= last[1] + 200) last[1] = Math.max(last[1], window[1]);
    else merged.push([...window]);
  }

  let output = "";
  for (const [start, end] of merged) {
    const piece = text.slice(start, end).trim();
    if (!piece) continue;
    const separator = output ? "\n" : "";
    if (output.length + separator.length + piece.length > maxChars) {
      const remaining = maxChars - output.length - separator.length;
      if (remaining > 120) output += separator + piece.slice(0, remaining).trim();
      break;
    }
    output += separator + piece;
  }
  return (output || text.slice(0, maxChars)).trim().slice(0, maxChars);
}

export type IpoExcerpt = { id: string; page: number; text: string };
export type IpoExcerptBuild = {
  excerpts: IpoExcerpt[];
  totalPages: number;
  totalChars: number;
  relevantPages: number;
  excerptChars: number;
  truncated: boolean;
  sufficient: boolean;
};

export function buildIpoExcerpts(pages: PageText[]): IpoExcerptBuild {
  const scored = pages
    .map((page) => ({ ...page, score: pageScore(page.text) }))
    .filter((page) => page.text.length > 0);
  const totalChars = scored.reduce((sum, page) => sum + page.text.length, 0);
  const relevant = scored.filter((page) => page.score > 0).sort((a, b) => b.score - a.score || a.page - b.page);

  const selected: IpoExcerpt[] = [];
  let excerptChars = 0;
  let remaining = IPO_MAX_EXCERPT_CHARS;
  let pageTruncated = false;
  for (const page of relevant) {
    if (selected.length >= IPO_MAX_EXCERPTS || remaining < 400) break;
    const maxChars = Math.min(IPO_MAX_PER_PAGE_CHARS, remaining);
    const text = pageSnippet(page.text, maxChars);
    if (text.length < 100) continue;
    if (text.length < page.text.length) pageTruncated = true;
    selected.push({ id: `page:${page.page}`, page: page.page, text });
    excerptChars += text.length;
    remaining -= text.length;
  }
  selected.sort((a, b) => a.page - b.page);
  const truncated = pageTruncated || scored.length > selected.length || pages.length > selected.length;
  const sufficient = selected.length >= IPO_MIN_EXCERPTS && excerptChars >= IPO_MIN_EXCERPT_CHARS;
  return {
    excerpts: selected,
    totalPages: pages.length,
    totalChars,
    relevantPages: relevant.length,
    excerptChars,
    truncated,
    sufficient,
  };
}

export type ProcessedDocumentResult = {
  status: "extracted" | "insufficient" | "already_extracted" | "skipped";
  contentVersion?: string;
};

const documentIdSchema = z.string().uuid();

export async function fetchAndExtractIssueDocument(
  db: PrismaClient,
  documentId: string,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; at?: Date } = {},
): Promise<ProcessedDocumentResult> {
  if (!documentIdSchema.safeParse(documentId).success) throw new IpoDocumentError("INVALID_DOCUMENT_ID", false);
  const at = options.at ?? new Date();
  const document = await db.ipoDocument.findUnique({ where: { id: documentId }, include: { issue: true } });
  if (!document) throw new IpoDocumentError("DOCUMENT_NOT_FOUND", true);
  if (!isIpoResearchEnabled(document.issue.board)) return { status: "skipped" };
  if (!document.isCurrent) return { status: "skipped" };
  const needsReextract = needsIpoDocumentReextract(document);
  if (document.status === "extracted" && document.contentVersion && !needsReextract) {
    return { status: "already_extracted", contentVersion: document.contentVersion };
  }
  if ((document.status === "insufficient" || document.status === "failed") && !needsReextract) {
    return { status: "skipped" };
  }

  await db.ipoDocument.update({ where: { id: documentId }, data: { attempts: { increment: 1 }, updatedAt: at } });

  try {
    const original = validateOfficialIpoUrl(document.url);
    if (!original) throw new IpoDocumentError("UNSAFE_DOCUMENT_URL", false);
    const pdfUrl = await resolveOfficialPdfUrl(original.href, { fetcher: options.fetcher, signal: options.signal });

    let pdfBytes: Uint8Array;
    try {
      const pdf = await fetchBoundedIpoResource(pdfUrl, {
        fetcher: options.fetcher,
        signal: options.signal,
        allowedHosts: IPO_OFFICIAL_HOSTS,
        maxBytes: IPO_DOCUMENT_MAX_BYTES,
        timeoutMs: FETCH_TIMEOUT_MS,
        headers: { Accept: "application/pdf" },
      });
      pdfBytes = pdf.bytes;
    } catch (error) {
      if (error instanceof IpoNetworkError) throw new IpoDocumentError(error.code, error.retryable);
      throw error;
    }

    const prefix = Buffer.from(pdfBytes.subarray(0, 1024)).toString("latin1");
    if (!prefix.includes("%PDF-")) throw new IpoDocumentError("NOT_A_PDF", false);

    const contentHash = sha256Hex(pdfBytes);
    const contentVersion = `${IPO_EXTRACT_VERSION}:${contentHash}`;
    const pageCount = await extractPdfPageCount(pdfBytes, options.signal);
    const extractionMeta = {
      inputMode: IPO_FULL_PDF_INPUT_MODE,
      fullPdf: true,
      fullPdfStored: true,
      pageCount,
      pdfSha256: contentHash,
      pdfByteSize: pdfBytes.byteLength,
      extractor: "pdfinfo",
      extractVersion: IPO_EXTRACT_VERSION,
      truncated: false,
    };

    await db.$transaction(async (tx) => {
      await tx.ipoDocumentPdf.upsert({
        where: { documentId },
        create: { documentId, sha256: contentHash, byteSize: pdfBytes.byteLength, bytes: Buffer.from(pdfBytes), storedAt: at },
        update: { sha256: contentHash, byteSize: pdfBytes.byteLength, bytes: Buffer.from(pdfBytes), storedAt: at },
      });
      await tx.ipoDocument.update({
        where: { id: documentId },
        data: {
          status: "extracted",
          errorCode: null,
          fileUrl: pdfUrl,
          contentHash,
          contentVersion,
          extractVersion: IPO_EXTRACT_VERSION,
          pageCount,
          excerptCount: 0,
          excerptChars: 0,
          excerpts: [],
          extractionMeta,
          byteSize: pdfBytes.byteLength,
          fetchedAt: at,
          extractedAt: at,
          updatedAt: at,
          analysisErrorCode: null,
          analysisErrorVersion: null,
        },
      });
    });
    return { status: "extracted", contentVersion };
  } catch (error) {
    const known = error instanceof IpoDocumentError
      ? error
      : error instanceof IpoNetworkError
        ? new IpoDocumentError(error.code, error.retryable)
        : null;
    if (known) {
      await db.ipoDocument.update({
        where: { id: documentId },
        data: known.retryable
          ? { errorCode: known.code, updatedAt: at }
          : { status: "failed", errorCode: known.code, extractVersion: IPO_EXTRACT_VERSION, updatedAt: at },
      }).catch(() => undefined);
      throw known;
    }
    throw error;
  }
}
