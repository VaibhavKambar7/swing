import { marketDate } from "../market/calendar";

export type IpoLifecycleStatus = "upcoming" | "open" | "awaiting" | "listed";
export type IpoSourceFreshness = "fresh" | "stale" | "unavailable";

export const IPO_SOURCE_FRESH_MS = 30 * 3600 * 1000;
export const IPO_SOURCE_UPDATED_FRESH_MS = 48 * 3600 * 1000;

function isoDate(value: Date | string): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

export function deriveIpoStatus(
  issue: { openDate: Date | string; closeDate: Date | string; listingDate?: Date | string | null },
  at = new Date(),
): IpoLifecycleStatus {
  const today = marketDate(at);
  const open = isoDate(issue.openDate);
  const close = isoDate(issue.closeDate);
  const listing = issue.listingDate ? isoDate(issue.listingDate) : null;
  if (today < open) return "upcoming";
  if (today <= close) return "open";
  if (listing && today >= listing) return "listed";
  return "awaiting";
}

export function ipoSourceFreshness(
  snapshot: { lastSuccessAt: Date | null; sourceUpdatedAt: Date | null } | null,
  at = new Date(),
): { state: IpoSourceFreshness; lastSuccessAt: Date | null; sourceUpdatedAt: Date | null } {
  if (!snapshot?.lastSuccessAt) {
    return { state: "unavailable", lastSuccessAt: null, sourceUpdatedAt: snapshot?.sourceUpdatedAt ?? null };
  }
  const fetchedAge = at.getTime() - snapshot.lastSuccessAt.getTime();
  const sourceAge = snapshot.sourceUpdatedAt ? at.getTime() - snapshot.sourceUpdatedAt.getTime() : null;
  const stale = fetchedAge > IPO_SOURCE_FRESH_MS || (sourceAge !== null && sourceAge > IPO_SOURCE_UPDATED_FRESH_MS);
  return {
    state: stale ? "stale" : "fresh",
    lastSuccessAt: snapshot.lastSuccessAt,
    sourceUpdatedAt: snapshot.sourceUpdatedAt,
  };
}
