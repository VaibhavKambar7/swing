import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { marketDate } from "../market/calendar";
import { fetchBoundedIpoResource, IpoNetworkError } from "./network";
import { z } from "zod";

export const IPO_GMP_SOURCE = "ipoguru";
export const IPO_GMP_SOURCE_LABEL = "IPO Guru";
export const IPO_GMP_ATTRIBUTION_URL = "https://www.ipoguru.in/";
export const IPO_GURU_API_ORIGIN = "https://www.ipoguru.in";
export const IPO_GURU_API_PATH = "/api/v2/ipos?type=mainboard";
export const IPO_GURU_API_URL = `${IPO_GURU_API_ORIGIN}${IPO_GURU_API_PATH}`;
export const IPO_GURU_ME_URL = `${IPO_GURU_API_ORIGIN}/api/v2/me`;
export const IPO_GURU_ALLOWED_HOSTS = new Set(["www.ipoguru.in"]);
export const IPO_GMP_SLOT_IST = "17:15";
export const IPO_GMP_MAX_ATTEMPTS = 3;
export const IPO_GMP_MAX_BYTES = 2 * 1024 * 1024;
export const IPO_GMP_TIMEOUT_MS = 20_000;
export const IPO_GMP_MAX_ISSUES = 500;
export const IPO_GMP_MIN_INTERVAL_MS = 60_000;
export const IPO_GMP_DAILY_REQUEST_LIMIT = 10;
export const IPO_GMP_SCOPE_TTL_MS = 15 * 60 * 1000;
export const IPO_GMP_SCOPE_REARM_MS = 15 * 60 * 1000;
export const IPO_GMP_MAX_SCOPE_REARMS = 1;

const safeCodePattern = /^[A-Z][A-Z0-9_]{0,99}$/;

function safeCode(value: string): string {
  return safeCodePattern.test(value) ? value : "IPO_GMP_SOURCE_ERROR";
}

export class IpoGmpError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number,
  ) {
    super(`IPO GMP failed: ${safeCode(code)}`);
    this.name = "IpoGmpError";
  }
}

const dateStringSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  if (value < "1990-01-01" || value > "2100-12-31") return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Invalid calendar date");

const dateTimeStringSchema = z.string().trim().min(1).max(60).refine(
  (value) => Number.isFinite(new Date(value).getTime()),
  "Invalid timestamp",
);

const priceTextSchema = z.string().trim().max(30).refine(
  (value) => value === "" || /^-?\d{1,9}(?:\.\d{1,4})?$/.test(value),
  "Invalid GMP value",
);

const percentageTextSchema = z.string().trim().max(30).refine(
  (value) => value === "" || /^-?\d{1,7}(?:\.\d{1,4})?%?$/.test(value),
  "Invalid GMP percentage",
);

const gmpSchema = z.object({
  price: priceTextSchema.nullable().optional(),
  percentage: percentageTextSchema.nullable().optional(),
  updated_at: dateTimeStringSchema.nullable().optional(),
}).loose();

const sourceBoardSchema = z.enum(["Mainboard", "SME", "mainboard", "sme"]);

const boundedPriceSchema = z.union([
  z.number().finite().min(0).max(1_000_000_000),
  z.string().trim().regex(/^\d{1,9}(?:\.\d{1,4})?$/).transform((value) => Number(value)).refine(
    (value) => Number.isFinite(value) && value >= 0 && value <= 1_000_000_000,
    "Price out of bounds",
  ),
]).nullable().optional();

const sourceIssueSchema = z.object({
  slug: z.string().trim().min(1).max(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/),
  name: z.string().trim().min(1).max(300),
  type: sourceBoardSchema,
  status: z.string().trim().min(1).max(30).optional(),
  price_band: z.string().trim().max(60).nullable().optional(),
  price_min: boundedPriceSchema,
  price_max: boundedPriceSchema,
  open_date: dateStringSchema.nullable().optional(),
  close_date: dateStringSchema.nullable().optional(),
  gmp: gmpSchema.nullable().optional(),
}).loose().refine(
  (issue) => !issue.open_date || !issue.close_date || issue.open_date <= issue.close_date,
  "Issue dates must be ordered",
).refine(
  (issue) => issue.price_min == null || issue.price_max == null || issue.price_min <= issue.price_max,
  "Price band must be ordered",
);

const sourcePayloadSchema = z.object({
  success: z.literal(true),
  count: z.number().int().min(0).max(IPO_GMP_MAX_ISSUES),
  data: z.array(sourceIssueSchema).max(IPO_GMP_MAX_ISSUES),
}).loose().refine((payload) => payload.count === payload.data.length, "Source count mismatch");

const meDataSchema = z.object({
  plan: z.string().trim().min(1).max(60).optional(),
  scopes: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
}).loose();

const mePayloadSchema = z.object({
  success: z.literal(true),
  plan: z.string().trim().min(1).max(60).optional(),
  scopes: z.array(z.string().trim().min(1).max(80)).max(100).optional(),
  data: meDataSchema.optional(),
}).loose().refine(
  (payload) => Array.isArray(payload.scopes) || Array.isArray(payload.data?.scopes),
  "Missing key scopes",
);

export type IpoGuruKeyInfo = { plan: string | null; scopes: string[] };

export type IpoGuruGmpIssue = z.infer<typeof sourceIssueSchema>;

export type FetchedIpoGuruGmp = {
  issues: IpoGuruGmpIssue[];
  sourceCount: number;
  bytesHash?: string;
};

export function readIpoGuruApiKey(value: string | undefined = process.env.IPO_GURU_API_KEY): string | null {
  const key = value?.trim();
  if (!key || key.length > 512 || /[\r\n\t]/.test(key)) return null;
  return key;
}

function keyFingerprint(value: string | null | undefined): string | null {
  const key = readIpoGuruApiKey(value ?? undefined);
  return key ? createHash("sha256").update(key).digest("hex") : null;
}

function networkError(error: IpoNetworkError): IpoGmpError {
  if (error.code === "HTTP_ERROR" && (error.httpStatus === 401 || error.httpStatus === 403)) {
    return new IpoGmpError("IPO_GMP_AUTH_FAILED", false);
  }
  if (error.code === "HTTP_RETRYABLE") return new IpoGmpError("IPO_GMP_HTTP_RETRYABLE", true);
  if (error.code === "FETCH_TIMEOUT" || error.code === "EMPTY_RESPONSE") return new IpoGmpError("IPO_GMP_FETCH_RETRYABLE", true);
  if (error.code === "RESPONSE_TOO_LARGE") return new IpoGmpError("IPO_GMP_RESPONSE_TOO_LARGE", false);
  if (error.code === "UNSAFE_URL" || error.code === "UNSAFE_REDIRECT" || error.code === "INVALID_REDIRECT") {
    return new IpoGmpError("IPO_GMP_UNSAFE_ORIGIN", false);
  }
  return new IpoGmpError("IPO_GMP_HTTP_ERROR", false);
}

export async function fetchIpoGuruKeyInfo(options: {
  apiKey: string | null | undefined;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<IpoGuruKeyInfo> {
  const apiKey = readIpoGuruApiKey(options.apiKey ?? undefined);
  if (!apiKey) throw new IpoGmpError("IPO_GMP_CONFIGURATION_REQUIRED", false);
  let fetched;
  try {
    fetched = await fetchBoundedIpoResource(IPO_GURU_ME_URL, {
      fetcher: options.fetcher,
      signal: options.signal,
      allowedHosts: IPO_GURU_ALLOWED_HOSTS,
      maxBytes: 256 * 1024,
      timeoutMs: IPO_GMP_TIMEOUT_MS,
      maxRedirects: 1,
      headers: { Accept: "application/json", "X-API-KEY": apiKey },
    });
  } catch (error) {
    if (error instanceof IpoNetworkError) throw networkError(error);
    throw new IpoGmpError("IPO_GMP_KEY_CHECK_FAILED", true);
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes));
  } catch {
    throw new IpoGmpError("IPO_GMP_INVALID_KEY_JSON", true);
  }
  const parsed = mePayloadSchema.safeParse(json);
  if (!parsed.success) throw new IpoGmpError("IPO_GMP_INVALID_KEY_DATA", false);
  const scopes = parsed.data.data?.scopes ?? parsed.data.scopes ?? [];
  const plan = parsed.data.data?.plan ?? parsed.data.plan ?? null;
  return { plan, scopes: [...new Set(scopes)] };
}

export async function fetchIpoGuruGmp(options: {
  apiKey: string | null | undefined;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}): Promise<FetchedIpoGuruGmp> {
  const apiKey = readIpoGuruApiKey(options.apiKey ?? undefined);
  if (!apiKey) throw new IpoGmpError("IPO_GMP_CONFIGURATION_REQUIRED", false);

  let fetched;
  try {
    fetched = await fetchBoundedIpoResource(IPO_GURU_API_URL, {
      fetcher: options.fetcher,
      signal: options.signal,
      allowedHosts: IPO_GURU_ALLOWED_HOSTS,
      maxBytes: IPO_GMP_MAX_BYTES,
      timeoutMs: IPO_GMP_TIMEOUT_MS,
      maxRedirects: 2,
      headers: { Accept: "application/json", "X-API-KEY": apiKey },
    });
  } catch (error) {
    if (error instanceof IpoNetworkError) throw networkError(error);
    throw new IpoGmpError("IPO_GMP_FETCH_FAILED", true);
  }

  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes));
  } catch {
    throw new IpoGmpError("IPO_GMP_INVALID_SOURCE_JSON", true);
  }

  const parsed = sourcePayloadSchema.safeParse(json);
  if (!parsed.success) throw new IpoGmpError("IPO_GMP_INVALID_SOURCE_DATA", false);
  const slugs = new Set<string>();
  for (const issue of parsed.data.data) {
    if (slugs.has(issue.slug)) throw new IpoGmpError("IPO_GMP_INVALID_SOURCE_DATA", false);
    slugs.add(issue.slug);
  }
  return { issues: parsed.data.data, sourceCount: parsed.data.data.length };
}

export function normalizeSourceBoard(value: "Mainboard" | "SME" | "mainboard" | "sme"): "Mainboard" | "SME" {
  return value === "Mainboard" || value === "mainboard" ? "Mainboard" : "SME";
}

export function canonicalCompanyName(value: string): string {
  let normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  normalized = normalized
    .replace(/\b(?:private|pvt)\s+(?:limited|ltd)\b$/, "")
    .replace(/\b(?:limited liability partnership|limited|ltd|llp)\b$/, "")
    .trim();
  return normalized.replace(/\s+/g, " ");
}

function toDateOnly(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

function isoDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function decimalValue(raw: string | null | undefined): Prisma.Decimal | null {
  if (raw == null) return null;
  const normalized = raw.trim().replace(/%$/, "");
  if (!normalized) return null;
  if (!/^-?\d{1,9}(?:\.\d{1,4})?$/.test(normalized)) return null;
  try {
    const decimal = new Prisma.Decimal(normalized);
    return decimal.isZero() ? new Prisma.Decimal(0) : decimal;
  } catch {
    return null;
  }
}

const storedPriceBandSchema = z.object({
  min: z.number().finite().nonnegative(),
  max: z.number().finite().nonnegative(),
}).loose();

function priceBandMatches(value: unknown, min: number | null | undefined, max: number | null | undefined): boolean {
  if (min == null || max == null) return false;
  const parsed = storedPriceBandSchema.safeParse(value);
  if (!parsed.success) return false;
  return Math.abs(parsed.data.min - min) < 1e-6 && Math.abs(parsed.data.max - max) < 1e-6;
}

export function planIpoGmpSlot(day: string): Date {
  return new Date(`${day}T${IPO_GMP_SLOT_IST}:00+05:30`);
}

function dayDate(day: string): Date {
  return toDateOnly(day);
}

export async function scheduleIpoGmpRefresh(
  db: PrismaClient,
  at = new Date(),
  options: { configured?: boolean } = {},
) {
  const day = marketDate(at);
  if (options.configured === false) return { status: "unconfigured" as const, day, slot: IPO_GMP_SLOT_IST };
  const slotAt = planIpoGmpSlot(day);
  if (at.getTime() < slotAt.getTime()) return { status: "not_due" as const, day, slot: IPO_GMP_SLOT_IST };
  const activeCount = await db.ipoIssue.count({
    where: {
      board: "Mainboard",
      openDate: { lte: dayDate(day) },
      closeDate: { gte: dayDate(day) },
    },
  });
  if (activeCount === 0) return { status: "no_active_mainboard" as const, day, slot: IPO_GMP_SLOT_IST, activeCount };
  const dedupeKey = `ipo:gmp:${IPO_GMP_SOURCE}:${day}`;
  const created = await db.job.createMany({
    data: [{
      kind: "ipo.gmp.refresh",
      dedupeKey,
      payload: { day },
      maxAttempts: IPO_GMP_MAX_ATTEMPTS,
      runAfter: at,
    }],
    skipDuplicates: true,
  });
  return {
    status: created.count ? "enqueued" as const : "already_scheduled" as const,
    day,
    slot: IPO_GMP_SLOT_IST,
    activeCount,
    dedupeKey,
  };
}

type ExpectedIssue = {
  id: string;
  sourceId: string;
  name: string;
  board: string;
  priceBand: unknown;
  openDate: Date;
  closeDate: Date;
};

type SnapshotInsert = {
  source: string;
  sourceSlug: string | null;
  issueId: string | null;
  issueName: string | null;
  board: string | null;
  day: Date;
  observedAt: Date;
  quoteAt: Date | null;
  quoteDateIST: Date | null;
  signedGmp: Prisma.Decimal | null;
  percentage: Prisma.Decimal | null;
  rawPrice: string | null;
  status: string;
  errorCode: string | null;
  createdAt: Date;
};

function observationSnapshot(
  raw: IpoGuruGmpIssue,
  issue: ExpectedIssue | null,
  day: string,
  observedAt: Date,
  errorCode: string | null,
): SnapshotInsert {
  const quoteAt = raw.gmp?.updated_at ? new Date(raw.gmp.updated_at) : null;
  const quoteAtValid = quoteAt && Number.isFinite(quoteAt.getTime()) ? quoteAt : null;
  const quoteDate = quoteAtValid ? marketDate(quoteAtValid) : null;
  const signedGmp = decimalValue(raw.gmp?.price);
  const status = issue && signedGmp !== null ? "available" : issue ? "missing" : "unmatched";
  return {
    source: IPO_GMP_SOURCE,
    sourceSlug: raw.slug,
    issueId: issue?.id ?? null,
    issueName: issue?.name ?? raw.name,
    board: "Mainboard",
    day: dayDate(day),
    observedAt,
    quoteAt: quoteAtValid,
    quoteDateIST: quoteDate ? toDateOnly(quoteDate) : null,
    signedGmp: status === "available" ? signedGmp : null,
    percentage: decimalValue(raw.gmp?.percentage),
    rawPrice: raw.gmp?.price ?? null,
    status,
    errorCode: issue ? (status === "missing" ? "SOURCE_GMP_MISSING" : errorCode) : errorCode ?? "SOURCE_UNMATCHED",
    createdAt: observedAt,
  };
}

async function recordFailedRun(db: PrismaClient, day: string, observedAt: Date, code: string) {
  const dayValue = dayDate(day);
  try {
    const existing = await db.ipoGmpRun.findUnique({ where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } } });
    if (existing?.status === "success") return;
    await db.ipoGmpRun.upsert({
      where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } },
      create: {
        source: IPO_GMP_SOURCE,
        day: dayValue,
        status: "failed",
        errorCode: safeCode(code),
        observedAt,
        lastAttemptAt: observedAt,
        lastSuccessAt: null,
        sourceCount: 0,
        mainboardCount: 0,
        smeExcludedCount: 0,
        activeSourceCount: 0,
        matchedCount: 0,
        availableCount: 0,
        missingCount: 0,
        unmatchedCount: 0,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      update: {
        status: "failed",
        errorCode: safeCode(code),
        observedAt,
        lastAttemptAt: observedAt,
        updatedAt: observedAt,
      },
    });
  } catch {
    // Source failure recording must not mask the original safe error code.
  }
}

async function recordScopeMissingRun(db: PrismaClient, day: string, observedAt: Date) {
  const dayValue = dayDate(day);
  try {
    const existing = await db.ipoGmpRun.findUnique({ where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } } });
    if (existing?.status === "success") return;
    await db.ipoGmpRun.upsert({
      where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } },
      create: {
        source: IPO_GMP_SOURCE,
        day: dayValue,
        status: "scope_missing",
        errorCode: "IPO_GMP_SCOPE_MISSING",
        observedAt,
        lastAttemptAt: observedAt,
        lastSuccessAt: null,
        sourceCount: 0,
        mainboardCount: 0,
        smeExcludedCount: 0,
        activeSourceCount: 0,
        matchedCount: 0,
        availableCount: 0,
        missingCount: 0,
        unmatchedCount: 0,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      update: {
        status: "scope_missing",
        errorCode: "IPO_GMP_SCOPE_MISSING",
        observedAt,
        lastAttemptAt: observedAt,
        updatedAt: observedAt,
      },
    });
  } catch {
    // Do not mask the permission state with a secondary storage error.
  }
}

export type RefreshIpoGmpResult = {
  status: "refreshed" | "no_active_mainboard" | "scope_missing" | "scope_ready_wait";
  day: string;
  plan?: string | null;
  observedAt: Date;
  nextEligibleAt?: Date;
  runStatus?: "success" | "partial";
  errorCode?: string | null;
  sourceCount?: number;
  mainboardCount?: number;
  smeExcludedCount?: number;
  activeSourceCount?: number;
  matchedCount?: number;
  availableCount?: number;
  missingCount?: number;
  unmatchedCount?: number;
  snapshotsInserted?: number;
};

export type IpoGmpApiStateView = {
  source: string;
  day: string;
  requestsUsed: number;
  nextRequestAt: Date | null;
  scopeCheckedDay: string | null;
  scopeHasGmp: boolean | null;
  scopePlan: string | null;
};

export async function readIpoGmpApiState(db: PrismaClient): Promise<IpoGmpApiStateView | null> {
  const state = await db.ipoGmpApiState.findUnique({ where: { source: IPO_GMP_SOURCE } });
  if (!state) return null;
  return {
    source: state.source,
    day: isoDay(state.day),
    requestsUsed: state.requestsUsed,
    nextRequestAt: state.nextRequestAt,
    scopeCheckedDay: state.scopeCheckedDay ? isoDay(state.scopeCheckedDay) : null,
    scopeHasGmp: state.scopeHasGmp,
    scopePlan: state.scopePlan,
  };
}

// Durable permit for one IPO Guru HTTP request. It counts /me diagnostics and
// /ipos fetches in the same 10/day budget and spaces them by 60 seconds.
export async function acquireIpoGmpRequest(db: PrismaClient, at: Date, fingerprint?: string | null): Promise<{ nextRequestAt: Date; requestsUsed: number }> {
  const day = marketDate(at);
  const dayValue = dayDate(day);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(584925)`;
    let state = await tx.ipoGmpApiState.findUnique({ where: { source: IPO_GMP_SOURCE } });
    if (!state) {
      state = await tx.ipoGmpApiState.create({
        data: { source: IPO_GMP_SOURCE, day: dayValue, requestsUsed: 0, keyFingerprint: fingerprint ?? null, updatedAt: at },
      });
    }
    if (fingerprint && state.keyFingerprint !== fingerprint) {
      state = await tx.ipoGmpApiState.update({
        where: { source: IPO_GMP_SOURCE },
        data: {
          keyFingerprint: fingerprint,
          scopeCheckedDay: null,
          scopeCheckedAt: null,
          scopeHasGmp: null,
          scopePlan: null,
          updatedAt: at,
        },
      });
    }
    const sameDay = isoDay(state.day) === day;
    const used = sameDay ? state.requestsUsed : 0;
    const nextRequestAt = sameDay ? state.nextRequestAt : null;
    if (used >= IPO_GMP_DAILY_REQUEST_LIMIT) throw new IpoGmpError("IPO_GMP_DAILY_QUOTA_GUARD", false);
    if (nextRequestAt && at.getTime() < nextRequestAt.getTime()) {
      throw new IpoGmpError("IPO_GMP_RATE_LIMITED", true, Math.max(1000, nextRequestAt.getTime() - at.getTime()));
    }
    const next = new Date(at.getTime() + IPO_GMP_MIN_INTERVAL_MS);
    await tx.ipoGmpApiState.update({
      where: { source: IPO_GMP_SOURCE },
      data: {
        day: dayValue,
        requestsUsed: used + 1,
        nextRequestAt: next,
        lastRequestAt: at,
        updatedAt: at,
      },
    });
    return { nextRequestAt: next, requestsUsed: used + 1 };
  }, { timeout: 10_000 });
}

async function readCachedScope(db: PrismaClient, day: string, at: Date, fingerprint: string | null): Promise<{ hasGmp: boolean; plan: string | null } | null> {
  const state = await db.ipoGmpApiState.findUnique({ where: { source: IPO_GMP_SOURCE } });
  if (!state || !state.scopeCheckedDay || isoDay(state.scopeCheckedDay) !== day || state.scopeHasGmp === null) return null;
  if (fingerprint && state.keyFingerprint !== fingerprint) return null;
  if (!state.scopeCheckedAt || at.getTime() - state.scopeCheckedAt.getTime() >= IPO_GMP_SCOPE_TTL_MS) return null;
  return { hasGmp: state.scopeHasGmp, plan: state.scopePlan };
}

async function saveCachedScope(db: PrismaClient, day: string, at: Date, info: IpoGuruKeyInfo, fingerprint: string | null): Promise<void> {
  const dayValue = dayDate(day);
  await db.ipoGmpApiState.upsert({
    where: { source: IPO_GMP_SOURCE },
    create: {
      source: IPO_GMP_SOURCE,
      day: dayValue,
      requestsUsed: 0,
      scopeCheckedDay: dayValue,
      scopeCheckedAt: at,
      scopeHasGmp: info.scopes.includes("gmp"),
      scopePlan: info.plan,
      keyFingerprint: fingerprint,
      updatedAt: at,
    },
    update: {
      scopeCheckedDay: dayValue,
      scopeCheckedAt: at,
      scopeHasGmp: info.scopes.includes("gmp"),
      scopePlan: info.plan,
      keyFingerprint: fingerprint,
      updatedAt: at,
    },
  });
}

function withRetryAfter(error: IpoGmpError, nextRequestAt: Date, observedAt: Date): IpoGmpError {
  if (!error.retryable || error.retryAfterMs !== undefined) return error;
  return new IpoGmpError(error.code, true, Math.max(1000, nextRequestAt.getTime() - observedAt.getTime()));
}

export async function refreshIpoGmp(
  db: PrismaClient,
  options: {
    day?: string;
    at?: Date;
    apiKey?: string | null;
    fetcher?: typeof fetch;
    signal?: AbortSignal;
  } = {},
): Promise<RefreshIpoGmpResult> {
  const observedAt = options.at ?? new Date();
  const day = options.day ?? marketDate(observedAt);
  if (!dateStringSchema.safeParse(day).success) throw new IpoGmpError("IPO_GMP_INVALID_DAY", false);
  const dayValue = dayDate(day);
  const expected = await db.ipoIssue.findMany({
    where: {
      board: "Mainboard",
      openDate: { lte: dayValue },
      closeDate: { gte: dayValue },
    },
    select: { id: true, sourceId: true, name: true, board: true, priceBand: true, openDate: true, closeDate: true },
    orderBy: [{ name: "asc" }, { id: "asc" }],
  });
  if (!expected.length) return { status: "no_active_mainboard", day, observedAt };

  const apiKey = options.apiKey ?? process.env.IPO_GURU_API_KEY;
  const fingerprint = keyFingerprint(apiKey);
  const cached = await readCachedScope(db, day, observedAt, fingerprint);
  if (!cached) {
    // Staged permission check: one /me request, then the caller must come back
    // after nextEligibleAt before any /ipos request.
    const permit = await acquireIpoGmpRequest(db, observedAt, fingerprint);
    let keyInfo: IpoGuruKeyInfo;
    try {
      keyInfo = await fetchIpoGuruKeyInfo({ apiKey, fetcher: options.fetcher, signal: options.signal });
    } catch (error) {
      const gmpError = error instanceof IpoGmpError ? error : new IpoGmpError("IPO_GMP_KEY_CHECK_FAILED", true);
      await recordFailedRun(db, day, observedAt, gmpError.code);
      throw withRetryAfter(gmpError, permit.nextRequestAt, observedAt);
    }
    await saveCachedScope(db, day, observedAt, keyInfo, fingerprint);
    if (!keyInfo.scopes.includes("gmp")) {
      await recordScopeMissingRun(db, day, observedAt);
      return { status: "scope_missing", day, observedAt, plan: keyInfo.plan };
    }
    return { status: "scope_ready_wait", day, observedAt, plan: keyInfo.plan, nextEligibleAt: permit.nextRequestAt };
  }
  if (!cached.hasGmp) {
    await recordScopeMissingRun(db, day, observedAt);
    return { status: "scope_missing", day, observedAt, plan: cached.plan };
  }

  const fetchPermit = await acquireIpoGmpRequest(db, observedAt, fingerprint);
  let fetched: FetchedIpoGuruGmp;
  try {
    fetched = await fetchIpoGuruGmp({ apiKey, fetcher: options.fetcher, signal: options.signal });
  } catch (error) {
    const gmpError = error instanceof IpoGmpError ? error : new IpoGmpError("IPO_GMP_FETCH_FAILED", true);
    await recordFailedRun(db, day, observedAt, gmpError.code);
    throw withRetryAfter(gmpError, fetchPermit.nextRequestAt, observedAt);
  }

  let smeExcludedCount = 0;
  const activeSource: IpoGuruGmpIssue[] = [];
  for (const raw of fetched.issues) {
    if (normalizeSourceBoard(raw.type) !== "Mainboard") {
      smeExcludedCount++;
      continue;
    }
    if (!raw.open_date || !raw.close_date) continue;
    if (day < raw.open_date || day > raw.close_date) continue;
    activeSource.push(raw);
  }

  const expectedByName = new Map<string, ExpectedIssue[]>();
  for (const issue of expected) {
    const key = canonicalCompanyName(issue.name);
    const list = expectedByName.get(key) ?? [];
    list.push(issue);
    expectedByName.set(key, list);
  }

  type Observation = { raw: IpoGuruGmpIssue; issue: ExpectedIssue | null; errorCode: string | null };
  const observations: Observation[] = activeSource.map((raw) => {
    const candidates = (expectedByName.get(canonicalCompanyName(raw.name)) ?? []).filter((issue) =>
      isoDay(issue.openDate) === raw.open_date &&
      isoDay(issue.closeDate) === raw.close_date &&
      priceBandMatches(issue.priceBand, raw.price_min, raw.price_max),
    );
    if (candidates.length === 1) return { raw, issue: candidates[0], errorCode: null };
    if (candidates.length > 1) return { raw, issue: null, errorCode: "AMBIGUOUS_MATCH" };
    return { raw, issue: null, errorCode: "NO_MATCH" };
  });

  const matchedByIssue = new Map<string, Observation[]>();
  for (const observation of observations) {
    if (!observation.issue) continue;
    const list = matchedByIssue.get(observation.issue.id) ?? [];
    list.push(observation);
    matchedByIssue.set(observation.issue.id, list);
  }
  for (const list of matchedByIssue.values()) {
    if (list.length <= 1) continue;
    for (const observation of list) {
      observation.issue = null;
      observation.errorCode = "AMBIGUOUS_MATCH";
    }
  }

  const snapshots: SnapshotInsert[] = observations.map((observation) =>
    observationSnapshot(observation.raw, observation.issue, day, observedAt, observation.errorCode),
  );
  const attributedIssueIds = new Set(observations.flatMap((observation) => observation.issue ? [observation.issue.id] : []));
  for (const issue of expected) {
    if (attributedIssueIds.has(issue.id)) continue;
    snapshots.push({
      source: IPO_GMP_SOURCE,
      sourceSlug: null,
      issueId: issue.id,
      issueName: issue.name,
      board: "Mainboard",
      day: dayValue,
      observedAt,
      quoteAt: null,
      quoteDateIST: null,
      signedGmp: null,
      percentage: null,
      rawPrice: null,
      status: "missing",
      errorCode: "SOURCE_ISSUE_MISSING",
      createdAt: observedAt,
    });
  }

  const availableCount = snapshots.filter((snapshot) => snapshot.issueId && snapshot.status === "available").length;
  const missingCount = snapshots.filter((snapshot) => snapshot.status === "missing").length;
  const unmatchedCount = snapshots.filter((snapshot) => snapshot.status === "unmatched").length;
  const matchedCount = snapshots.filter((snapshot) => snapshot.issueId !== null).length;
  const complete = availableCount === expected.length && unmatchedCount === 0 && missingCount === 0;
  const runStatus = complete ? "success" : "partial";
  const runErrorCode = complete ? null : unmatchedCount > 0 ? "SOURCE_UNMATCHED" : missingCount > 0 ? "SOURCE_GMP_MISSING" : "SOURCE_PARTIAL";

  let snapshotsInserted = 0;
  await db.$transaction(async (tx) => {
    const created = await tx.ipoGmpSnapshot.createMany({ data: snapshots, skipDuplicates: true });
    snapshotsInserted = created.count;
    const existing = await tx.ipoGmpRun.findUnique({ where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } } });
    if (existing?.status === "success") return;
    await tx.ipoGmpRun.upsert({
      where: { source_day: { source: IPO_GMP_SOURCE, day: dayValue } },
      create: {
        source: IPO_GMP_SOURCE,
        day: dayValue,
        status: runStatus,
        errorCode: runErrorCode,
        observedAt,
        lastAttemptAt: observedAt,
        lastSuccessAt: observedAt,
        sourceCount: fetched.sourceCount,
        mainboardCount: fetched.sourceCount - smeExcludedCount,
        smeExcludedCount,
        activeSourceCount: activeSource.length,
        matchedCount,
        availableCount,
        missingCount,
        unmatchedCount,
        createdAt: observedAt,
        updatedAt: observedAt,
      },
      update: {
        status: runStatus,
        errorCode: runErrorCode,
        observedAt,
        lastAttemptAt: observedAt,
        lastSuccessAt: observedAt,
        sourceCount: fetched.sourceCount,
        mainboardCount: fetched.sourceCount - smeExcludedCount,
        smeExcludedCount,
        activeSourceCount: activeSource.length,
        matchedCount,
        availableCount,
        missingCount,
        unmatchedCount,
        updatedAt: observedAt,
      },
    });
  }, { timeout: 20_000 });

  return {
    status: "refreshed",
    day,
    observedAt,
    runStatus,
    errorCode: runErrorCode,
    sourceCount: fetched.sourceCount,
    mainboardCount: fetched.sourceCount - smeExcludedCount,
    smeExcludedCount,
    activeSourceCount: activeSource.length,
    matchedCount,
    availableCount,
    missingCount,
    unmatchedCount,
    snapshotsInserted,
  };
}
