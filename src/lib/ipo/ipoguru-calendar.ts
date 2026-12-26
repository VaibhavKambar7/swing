import { createHash } from "node:crypto";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import {
  acquireIpoGmpRequest,
  IPO_GMP_MAX_ATTEMPTS,
  IPO_GURU_ALLOWED_HOSTS,
  IpoGmpError,
  normalizeSourceBoard,
  readIpoGuruApiKey,
} from "./gmp";
import { fetchBoundedIpoResource, IpoNetworkError, validateAllowedIpoUrl } from "./network";
import {
  IPO_GURU_CALENDAR_SOURCE_ID,
  IPO_GURU_CALENDAR_URL,
  reconcileSourceObservations,
  recordIpoSourceFailure,
  type IpoSourceObservation,
} from "./reconcile";
import { deriveIpoStatus } from "./status";

export const IPO_GURU_CALENDAR_MAX_BYTES = 4 * 1024 * 1024;
export const IPO_GURU_CALENDAR_TIMEOUT_MS = 20_000;
export const IPO_GURU_CALENDAR_MAX_ISSUES = 2000;
export const IPO_GURU_CALENDAR_MAX_ATTEMPTS = IPO_GMP_MAX_ATTEMPTS;

export class IpoGuruCalendarError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
  ) {
    super(`IPO Guru calendar refresh failed: ${safeCode(code)}`);
    this.name = "IpoGuruCalendarError";
  }
}

const safeCodePattern = /^[A-Z][A-Z0-9_]{0,99}$/;

function safeCode(value: string): string {
  return safeCodePattern.test(value) ? value : "IPO_GURU_CALENDAR_ERROR";
}

const dateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  if (value < "1990-01-01" || value > "2100-12-31") return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Invalid calendar date");

const boundedPriceSchema = z.union([
  z.number().finite().min(0).max(1_000_000_000),
  z.string().trim().regex(/^\d{1,9}(?:\.\d{1,4})?$/).transform((value) => Number(value)).refine(
    (value) => Number.isFinite(value) && value >= 0 && value <= 1_000_000_000,
    "Price out of bounds",
  ),
]).nullable().optional();

const boundedCountSchema = z.union([
  z.number().int().min(0).max(1_000_000_000),
  z.string().trim().regex(/^\d{1,10}$/).transform((value) => Number(value)).refine(
    (value) => Number.isInteger(value) && value >= 0 && value <= 1_000_000_000,
    "Count out of bounds",
  ),
]).nullable().optional();

const sourceBoardSchema = z.enum(["Mainboard", "SME", "mainboard", "sme"]);

const sourceIssueSchema = z.object({
  slug: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/),
  name: z.string().trim().min(1).max(300),
  type: sourceBoardSchema,
  status: z.string().trim().min(1).max(30).optional(),
  open_date: dateStringSchema.nullable().optional(),
  close_date: dateStringSchema.nullable().optional(),
  allotment_date: dateStringSchema.nullable().optional(),
  listing_date: dateStringSchema.nullable().optional(),
  price_band: z.string().trim().max(60).nullable().optional(),
  price_min: boundedPriceSchema,
  price_max: boundedPriceSchema,
  lot_size: boundedCountSchema,
  min_investment: boundedCountSchema,
  industry: z.string().trim().max(120).nullable().optional(),
  web_url: z.string().trim().min(1).max(3000).nullable().optional(),
}).loose().refine(
  (issue) => !issue.open_date || !issue.close_date || issue.open_date <= issue.close_date,
  "Issue dates must be ordered",
).refine(
  (issue) => issue.price_min == null || issue.price_max == null || issue.price_min <= issue.price_max,
  "Price band must be ordered",
);

const sourcePayloadSchema = z.object({
  success: z.literal(true),
  count: z.number().int().min(0).max(IPO_GURU_CALENDAR_MAX_ISSUES),
  data: z.array(sourceIssueSchema).max(IPO_GURU_CALENDAR_MAX_ISSUES),
}).loose().refine((payload) => payload.count === payload.data.length, "Source count mismatch");

export type IpoGuruCalendarIssue = z.infer<typeof sourceIssueSchema>;

export type FetchedIpoGuruCalendar = {
  issues: IpoGuruCalendarIssue[];
  sourceCount: number;
  contentHash: string;
};

function networkError(error: IpoNetworkError): IpoGuruCalendarError {
  if (error.code === "HTTP_ERROR" && (error.httpStatus === 401 || error.httpStatus === 403)) {
    return new IpoGuruCalendarError("IPO_GURU_AUTH_FAILED", false);
  }
  if (error.code === "HTTP_ERROR" && error.httpStatus === 402) {
    return new IpoGuruCalendarError("IPO_GURU_SCOPE_MISSING", false);
  }
  if (error.code === "HTTP_RETRYABLE" && error.httpStatus === 429) {
    return new IpoGuruCalendarError("IPO_GURU_RATE_LIMITED", true, 60_000);
  }
  if (error.code === "HTTP_RETRYABLE") return new IpoGuruCalendarError("IPO_GURU_HTTP_RETRYABLE", true);
  if (error.code === "FETCH_TIMEOUT" || error.code === "EMPTY_RESPONSE") return new IpoGuruCalendarError("IPO_GURU_FETCH_RETRYABLE", true);
  if (error.code === "RESPONSE_TOO_LARGE") return new IpoGuruCalendarError("IPO_GURU_RESPONSE_TOO_LARGE", false);
  if (error.code === "UNSAFE_URL" || error.code === "UNSAFE_REDIRECT" || error.code === "INVALID_REDIRECT") {
    return new IpoGuruCalendarError("IPO_GURU_UNSAFE_ORIGIN", false);
  }
  return new IpoGuruCalendarError("IPO_GURU_HTTP_ERROR", false);
}

function keyFingerprint(value: string | null | undefined): string | null {
  const key = readIpoGuruApiKey(value ?? undefined);
  return key ? createHash("sha256").update(key).digest("hex") : null;
}

export async function fetchIpoGuruCalendar(options: {
  apiKey: string | null | undefined;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<FetchedIpoGuruCalendar> {
  const apiKey = readIpoGuruApiKey(options.apiKey ?? undefined);
  if (!apiKey) throw new IpoGuruCalendarError("IPO_GURU_CALENDAR_CONFIGURATION_REQUIRED", false);

  let fetched;
  try {
    fetched = await fetchBoundedIpoResource(IPO_GURU_CALENDAR_URL, {
      fetcher: options.fetcher,
      signal: options.signal,
      allowedHosts: IPO_GURU_ALLOWED_HOSTS,
      maxBytes: IPO_GURU_CALENDAR_MAX_BYTES,
      timeoutMs: IPO_GURU_CALENDAR_TIMEOUT_MS,
      maxRedirects: 1,
      headers: { Accept: "application/json", "X-API-KEY": apiKey },
    });
  } catch (error) {
    if (error instanceof IpoNetworkError) throw networkError(error);
    throw new IpoGuruCalendarError("IPO_GURU_FETCH_FAILED", true);
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes));
  } catch {
    throw new IpoGuruCalendarError("IPO_GURU_INVALID_SOURCE_JSON", true);
  }
  const parsed = sourcePayloadSchema.safeParse(json);
  if (!parsed.success) throw new IpoGuruCalendarError("IPO_GURU_INVALID_SOURCE_DATA", false);
  const slugs = new Set<string>();
  for (const issue of parsed.data.data) {
    if (slugs.has(issue.slug)) throw new IpoGuruCalendarError("IPO_GURU_INVALID_SOURCE_DATA", false);
    slugs.add(issue.slug);
  }
  return {
    issues: parsed.data.data,
    sourceCount: parsed.data.data.length,
    contentHash: createHash("sha256").update(fetched.bytes).digest("hex"),
  };
}

function toDate(value: string | null | undefined): Date | null {
  return value ? new Date(`${value}T00:00:00.000Z`) : null;
}

function sourceStatusFor(raw: IpoGuruCalendarIssue, openDate: Date, closeDate: Date, listingDate: Date | null): string {
  const supplied = raw.status?.trim().toLowerCase();
  if (supplied) return supplied;
  return deriveIpoStatus({ openDate, closeDate, listingDate }, openDate);
}

export function normalizeIpoGuruCalendarIssue(raw: IpoGuruCalendarIssue): IpoSourceObservation | null {
  if (!raw.open_date || !raw.close_date) return null;
  const openDate = toDate(raw.open_date);
  const closeDate = toDate(raw.close_date);
  if (!openDate || !closeDate) return null;
  const allotmentDate = raw.allotment_date ? toDate(raw.allotment_date) : null;
  const listingDate = raw.listing_date ? toDate(raw.listing_date) : null;
  const board = normalizeSourceBoard(raw.type);
  const min = raw.price_min ?? null;
  const max = raw.price_max ?? null;
  const priceBand = min !== null && max !== null && min >= 0 && max >= min
    ? {
      min,
      max,
      text: raw.price_band?.trim() || `₹${min} – ₹${max}`,
      currency: "INR",
    }
    : null;
  const trackerUrl = raw.web_url ? validateAllowedIpoUrl(raw.web_url, IPO_GURU_ALLOWED_HOSTS)?.href ?? null : null;
  const dates = {
    open: raw.open_date,
    close: raw.close_date,
    allotment: raw.allotment_date ?? null,
    allotment_expected: null,
    listing: raw.listing_date ?? null,
    listing_expected: null,
  };
  return {
    source: IPO_GURU_CALENDAR_SOURCE_ID,
    sourceId: raw.slug,
    createSourceId: `ipoguru:${raw.slug}`,
    documentCandidates: [],
    fields: {
      name: raw.name,
      brand: null,
      board,
      exchanges: [],
      symbolNse: null,
      symbolBse: null,
      isin: null,
      faceValue: null,
      priceBand,
      issuePrice: null,
      lotSize: raw.lot_size ?? null,
      minInvestment: raw.min_investment ?? null,
      sharesOffered: null,
      dates,
      openDate,
      closeDate,
      allotmentDate,
      listingDate,
      sourceStatus: sourceStatusFor(raw, openDate, closeDate, listingDate),
      industry: raw.industry ?? null,
      about: null,
      rhpUrl: null,
      drhpUrl: null,
      trackerUrl,
    },
  };
}

function quotaError(error: unknown): IpoGuruCalendarError {
  if (error instanceof IpoGmpError) {
    if (error.code === "IPO_GMP_RATE_LIMITED") {
      return new IpoGuruCalendarError("IPO_GURU_RATE_LIMITED", true, error.retryAfterMs);
    }
    if (error.code === "IPO_GMP_DAILY_QUOTA_GUARD") {
      return new IpoGuruCalendarError("IPO_GURU_DAILY_QUOTA_GUARD", false);
    }
  }
  return new IpoGuruCalendarError("IPO_GURU_QUOTA_FAILED", true);
}

export type RefreshIpoGuruCalendarResult = {
  status: "refreshed";
  day: string;
  observedAt: Date;
  sourceUpdatedAt: string;
  sourceCount: number;
  activeCount: number;
  skippedUndated: number;
  skippedInactive: number;
  createdCount: number;
  matchedCount: number;
  ambiguousCount: number;
  missingCount: number;
};

export async function refreshIpoGuruCalendar(
  db: PrismaClient,
  options: {
    day?: string;
    at?: Date;
    apiKey?: string | null;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<RefreshIpoGuruCalendarResult> {
  const observedAt = options.at ?? new Date();
  const day = options.day ?? marketDate(observedAt);
  if (!dateStringSchema.safeParse(day).success) throw new IpoGuruCalendarError("IPO_GURU_INVALID_DAY", false);

  await db.ipoSourceSnapshot.upsert({
    where: { source: IPO_GURU_CALENDAR_SOURCE_ID },
    create: { source: IPO_GURU_CALENDAR_SOURCE_ID, sourceUrl: IPO_GURU_CALENDAR_URL, lastAttemptAt: observedAt, updatedAt: observedAt },
    update: { lastAttemptAt: observedAt, updatedAt: observedAt },
  });

  const apiKey = options.apiKey ?? process.env.IPO_GURU_API_KEY;
  if (!readIpoGuruApiKey(apiKey ?? undefined)) {
    const error = new IpoGuruCalendarError("IPO_GURU_CALENDAR_CONFIGURATION_REQUIRED", false);
    await recordIpoSourceFailure(db, IPO_GURU_CALENDAR_SOURCE_ID, IPO_GURU_CALENDAR_URL, observedAt, error.code);
    throw error;
  }

  let permit;
  try {
    permit = await acquireIpoGmpRequest(db, observedAt, keyFingerprint(apiKey));
  } catch (error) {
    const mapped = quotaError(error);
    await recordIpoSourceFailure(db, IPO_GURU_CALENDAR_SOURCE_ID, IPO_GURU_CALENDAR_URL, observedAt, mapped.code);
    throw mapped;
  }

  let fetched: FetchedIpoGuruCalendar;
  try {
    fetched = await fetchIpoGuruCalendar({ apiKey, fetcher: options.fetcher, signal: options.signal });
  } catch (error) {
    const mapped = error instanceof IpoGuruCalendarError
      ? error
      : new IpoGuruCalendarError("IPO_GURU_FETCH_FAILED", true);
    await recordIpoSourceFailure(db, IPO_GURU_CALENDAR_SOURCE_ID, IPO_GURU_CALENDAR_URL, observedAt, mapped.code);
    if (mapped.retryable) {
      const retryAfterMs = mapped.retryAfterMs
        ?? Math.max(1000, permit.nextRequestAt.getTime() - Date.now());
      throw new IpoGuruCalendarError(mapped.code, true, retryAfterMs);
    }
    throw mapped;
  }

  let skippedUndated = 0;
  let skippedInactive = 0;
  const observations: IpoSourceObservation[] = [];
  for (const raw of fetched.issues) {
    const observation = normalizeIpoGuruCalendarIssue(raw);
    if (!observation) {
      skippedUndated++;
      continue;
    }
    const lifecycle = deriveIpoStatus({
      openDate: observation.fields.openDate,
      closeDate: observation.fields.closeDate,
      listingDate: observation.fields.listingDate,
    }, observedAt);
    if (lifecycle !== "open" && lifecycle !== "upcoming") {
      skippedInactive++;
      continue;
    }
    observations.push(observation);
  }

  let reconciled;
  try {
    reconciled = await db.$transaction(async (tx) => {
      const result = await reconcileSourceObservations(tx, {
        source: IPO_GURU_CALENDAR_SOURCE_ID,
        observations,
        at: observedAt,
      });
      await tx.ipoSourceSnapshot.update({
        where: { source: IPO_GURU_CALENDAR_SOURCE_ID },
        data: {
          lastSuccessAt: observedAt,
          sourceUpdatedAt: observedAt,
          contentHash: fetched.contentHash,
          issueCount: observations.length,
          filingCount: 0,
          lastErrorCode: null,
          updatedAt: observedAt,
        },
      });
      return result;
    }, { timeout: 20_000 });
  } catch (error) {
    if (error instanceof IpoGuruCalendarError) throw error;
    await recordIpoSourceFailure(db, IPO_GURU_CALENDAR_SOURCE_ID, IPO_GURU_CALENDAR_URL, observedAt, "IPO_GURU_STORAGE_FAILED");
    throw new IpoGuruCalendarError("IPO_GURU_STORAGE_FAILED", true);
  }

  return {
    status: "refreshed",
    day,
    observedAt,
    sourceUpdatedAt: observedAt.toISOString(),
    sourceCount: fetched.sourceCount,
    activeCount: observations.length,
    skippedUndated,
    skippedInactive,
    createdCount: reconciled.createdCount,
    matchedCount: reconciled.matchedCount,
    ambiguousCount: reconciled.ambiguousCount,
    missingCount: reconciled.missingCount,
  };
}

export async function scheduleIpoGuruCalendarRefresh(
  db: PrismaClient,
  at = new Date(),
  options: { configured?: boolean } = {},
) {
  const day = marketDate(at);
  if (options.configured === false) return { status: "unconfigured" as const, day };
  const dedupeKey = `ipo:ipoguru:calendar:${day}`;
  const created = await db.job.createMany({
    data: [{
      kind: "ipo.ipoguru.refresh",
      dedupeKey,
      payload: { day },
      maxAttempts: IPO_GURU_CALENDAR_MAX_ATTEMPTS,
      runAfter: at,
    }],
    skipDuplicates: true,
  });
  return { status: created.count ? "enqueued" as const : "already_scheduled" as const, day, dedupeKey };
}
