import { time } from "@/components/dashboard/components";
import { getEnv } from "@/lib/config/env";
import type {
  IpoCitation,
  IpoDocumentView,
  IpoIssueView,
  IpoSectionView,
  IpoSourceStatusView,
  IpoSourceView,
} from "@/lib/ipo/queries";
import styles from "./ipos.module.css";

export const IPO_GURU_SOURCE_ID = "ipoguru-calendar-v1";
export const IPO_RAHUL_SOURCE_ID = "rahulgokhale-ipos-v1";
const IPO_GURU_ATTRIBUTION_URL_FALLBACK = "https://www.ipoguru.in/";
const IPO_GURU_ATTRIBUTION_TEXT_FALLBACK = "Data by IPO Guru";
const IPO_SOURCE_LABELS: Record<string, string> = {
  [IPO_RAHUL_SOURCE_ID]: "rahulgokhale.in",
  [IPO_GURU_SOURCE_ID]: "IPO Guru",
};

export function ipoResearchPaused(): boolean {
  try {
    return !getEnv().WORKER_IPO_AI_ENABLED;
  } catch {
    return true;
  }
}

export function calendarDaysBetween(fromDate: string, toDate: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) return null;
  const from = Date.parse(`${fromDate}T00:00:00.000Z`);
  const to = Date.parse(`${toDate}T00:00:00.000Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return Math.round((to - from) / 86_400_000);
}

export function opensInLabel(openDate: string, today: string): string | null {
  const days = calendarDaysBetween(today, openDate);
  if (days === null || days < 0) return null;
  if (days === 0) return "Opens today";
  if (days === 1) return "Opens tomorrow";
  return `Opens in ${days} days`;
}

export function formatIsoDate(value: string | null | undefined): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Not stated";
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime())) return "Not stated";
  return new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" }).format(parsed);
}

export function formatCount(value: number | null, suffix = ""): string {
  if (value === null) return "Not stated";
  return `${value.toLocaleString("en-IN")}${suffix}`;
}

export function formatShares(value: string | null): string {
  if (!value) return "Not stated";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${parsed.toLocaleString("en-IN")} shares` : `${value} shares`;
}

export function formatMinimumInvestment(value: number | null): string {
  return value === null ? "Not stated" : `₹${value.toLocaleString("en-IN")}`;
}

export function formatBytes(value: number | null): string {
  if (value === null) return "Not stated";
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} bytes`;
}

export function oneSentence(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  const match = normalized.match(/^.*?[.!?](?=\s|$)/);
  const sentence = match ? match[0] : normalized;
  return sentence.length > 240 ? `${sentence.slice(0, 237).trimEnd()}…` : sentence;
}

export function citationHref(citation: IpoCitation): string {
  const base = citation.fileUrl ?? citation.url;
  return /\.pdf(?:$|[?#])/i.test(base) ? `${base}#page=${citation.page}` : base;
}

export function Citations({ citations }: { citations: IpoCitation[] }) {
  const unique = citations.filter((citation, index, all) => all.findIndex((entry) => entry.id === citation.id) === index);
  if (!unique.length) return null;
  return (
    <span className={styles.citations}>
      {unique.map((citation) => (
        <a key={citation.id} href={citationHref(citation)} target="_blank" rel="noreferrer">
          p. {citation.page} ↗
        </a>
      ))}
    </span>
  );
}

export function ReviewSection({ label, section }: { label: string; section: IpoSectionView }) {
  return (
    <div className={styles.section}>
      <span className={styles.sectionLabel}>{label}</span>
      <p>
        {section.text}
        <Citations citations={section.citations} />
      </p>
    </div>
  );
}

export function priorityClass(priority: string | undefined): string {
  if (priority === "WORTH_A_CLOSER_LOOK") return styles.priorityLook;
  if (priority === "WATCH") return styles.priorityWatch;
  if (priority === "LOW_PRIORITY") return styles.priorityLow;
  return styles.priorityPending;
}

export type IpoSourceHealth = "fresh" | "stale" | "outage" | "unavailable";

export function ipoSourceName(id: string): string {
  return IPO_SOURCE_LABELS[id] ?? id;
}

export function sourceHealth(
  entry: Pick<IpoSourceStatusView, "state" | "lastErrorCode" | "lastSuccessAt">,
): IpoSourceHealth {
  if (entry.lastErrorCode) return entry.lastSuccessAt ? "outage" : "unavailable";
  if (entry.state === "fresh") return "fresh";
  if (entry.state === "stale") return "stale";
  return "unavailable";
}

export function sourceStateClass(health: IpoSourceHealth): string {
  if (health === "fresh") return styles.sourceFresh;
  if (health === "stale") return styles.sourceStale;
  if (health === "outage") return styles.sourceOutage;
  return styles.sourceUnavailable;
}

export function sourceStateLabel(health: IpoSourceHealth): string {
  if (health === "fresh") return "Fresh cache";
  if (health === "stale") return "Stale cache";
  if (health === "outage") return "Refresh failed";
  return "Source not cached";
}

export function sourceErrorLabel(code: string): string {
  if (code === "IPO_GURU_CALENDAR_CONFIGURATION_REQUIRED" || code === "IPO_GURU_CONFIGURATION_REQUIRED") return "IPO Guru not configured";
  if (code === "IPO_GURU_AUTH_FAILED") return "IPO Guru key rejected";
  if (code === "IPO_GURU_SCOPE_MISSING") return "IPO Guru API permission missing";
  if (code === "IPO_GURU_RATE_LIMITED") return "IPO Guru rate limited";
  if (code === "IPO_GURU_DAILY_QUOTA_GUARD") return "IPO Guru daily quota reached";
  if (code.includes("RETRYABLE") || code.includes("TIMEOUT") || code.includes("HTTP")) return "Upstream unavailable";
  if (code.includes("INVALID") || code.includes("UNSAFE") || code.includes("TOO_LARGE")) return "Invalid source response";
  if (code.includes("STORAGE")) return "Storage failure";
  return "Refresh failed";
}

export function ipoSourceAttribution(entry: IpoSourceStatusView): { href: string; text: string } {
  if (entry.id === IPO_GURU_SOURCE_ID) {
    return {
      href: entry.attributionUrl ?? IPO_GURU_ATTRIBUTION_URL_FALLBACK,
      text: entry.attributionText ?? IPO_GURU_ATTRIBUTION_TEXT_FALLBACK,
    };
  }
  if (entry.attributionUrl) {
    return { href: entry.attributionUrl, text: entry.attributionText ?? `Source: ${entry.label}` };
  }
  return { href: entry.docsUrl, text: `Source: ${entry.label}` };
}

export function ipoGuruAttribution(source: IpoSourceView): { href: string; text: string } {
  const guru = source.sources.find((entry) => entry.id === IPO_GURU_SOURCE_ID);
  return {
    href: guru?.attributionUrl ?? IPO_GURU_ATTRIBUTION_URL_FALLBACK,
    text: guru?.attributionText ?? IPO_GURU_ATTRIBUTION_TEXT_FALLBACK,
  };
}

export function isIpoGuruOnly(
  issue: Pick<IpoIssueView, "provenance" | "reconciliationStatus" | "reconciliationReason">,
): boolean {
  if (issue.reconciliationReason === "ONLY_IPO_GURU") return true;
  return issue.provenance === IPO_GURU_SOURCE_ID && issue.reconciliationStatus === "single_source";
}

function joinNames(values: string[]): string {
  if (values.length <= 1) return values[0] ?? "";
  if (values.length === 2) return `${values[0]} and ${values[1]}`;
  return `${values.slice(0, -1).join(", ")} and ${values[values.length - 1]}`;
}

export type IpoIssueVerification = {
  flags: string[];
  details: string[];
};

export function ipoIssueVerification(
  issue: Pick<IpoIssueView, "provenance" | "reconciliationStatus" | "reconciliationReason" | "conflictFields" | "missingSources">,
): IpoIssueVerification {
  const conflictFields = new Set(issue.conflictFields);
  const reason = issue.reconciliationReason ?? "";
  if (!conflictFields.size && reason) {
    if (reason.includes("DATES")) conflictFields.add("openDate");
    if (reason.includes("PRICE")) conflictFields.add("priceBand");
    if (reason.includes("BOARD")) conflictFields.add("board");
    if (reason.includes("NAME")) conflictFields.add("name");
  }
  const provenance = ipoSourceName(issue.provenance);
  const flags: string[] = [];
  const conflicting: string[] = [];
  if (conflictFields.has("openDate") || conflictFields.has("closeDate")) {
    flags.push("Dates need verification");
    conflicting.push("bidding dates");
  }
  if (conflictFields.has("priceBand")) {
    flags.push("Price band needs verification");
    conflicting.push("price band");
  }
  if (conflictFields.has("board")) {
    flags.push("Board needs verification");
    conflicting.push("board");
  }
  if (conflictFields.has("name")) {
    flags.push("Name needs verification");
    conflicting.push("company name");
  }
  const details: string[] = [];
  if (conflicting.length) {
    const missingSet = new Set(issue.missingSources);
    const agreeingSources = [IPO_RAHUL_SOURCE_ID, IPO_GURU_SOURCE_ID]
      .filter((id) => !missingSet.has(id))
      .map(ipoSourceName);
    const disagreeing = agreeingSources.length >= 2 ? joinNames(agreeingSources) : "Sources";
    details.push(`${disagreeing} disagree on ${joinNames(conflicting)}; stored values are shown above.`);
  }
  if (issue.missingSources.length) {
    const missing = issue.missingSources.map(ipoSourceName);
    flags.push(`Missing from ${joinNames(missing)}`);
    details.push(`Not in ${joinNames(missing)} latest successful refresh; last stored details are kept from ${provenance}.`);
  } else if (issue.reconciliationStatus === "missing" || reason === "MISSING_FROM_SOURCES") {
    flags.push("Missing from sources");
    details.push("Not in the latest successful refresh of any source; stored details are kept for reference.");
  }
  return { flags, details };
}

export function sourceAttributionLink(entry: IpoSourceStatusView) {
  const attribution = ipoSourceAttribution(entry);
  return (
    <a className={styles.sourceAttribution} href={attribution.href} target="_blank" rel="noreferrer">
      {attribution.text} ↗
    </a>
  );
}

export function officialLinks(issue: { rhpUrl: string | null; drhpUrl: string | null; document: IpoDocumentView | null }) {
  const seen = new Set(issue.document ? [issue.document.url] : []);
  const links: { url: string; label: string }[] = [];
  for (const link of [
    issue.rhpUrl ? { url: issue.rhpUrl, label: "SEBI RHP ↗" } : null,
    issue.drhpUrl ? { url: issue.drhpUrl, label: "SEBI DRHP ↗" } : null,
  ]) {
    if (!link || seen.has(link.url)) continue;
    seen.add(link.url);
    links.push(link);
  }
  return links;
}

export function extractionCoverageLabel(document: IpoDocumentView): string {
  if (document.status === "extracted") {
    if (document.fullPdfStored) {
      const pages = document.pageCount ? `${document.pageCount} pages` : "page count not stated";
      return `Full official PDF stored (${pages}, ${formatBytes(document.pdfByteSize)})`;
    }
    if (document.excerptCount > 0) {
      const pages = document.pageCount ? ` from ${document.pageCount} pages` : "";
      return `Legacy excerpt extraction: ${document.excerptCount} page excerpts${pages} (${document.excerptChars.toLocaleString("en-IN")} chars; not full PDF)`;
    }
    return document.pageCount ? `PDF extracted (${document.pageCount} pages); full PDF bytes not stored yet` : "PDF extracted";
  }
  if (document.status === "pending") return "Fetch/extraction pending";
  if (document.status === "insufficient") return "Legacy excerpt extraction was insufficient";
  return "Fetch/extraction failed";
}

export function IpoSourceStrip({ source }: { source: IpoSourceView }) {
  const entries: IpoSourceStatusView[] = source.sources.length
    ? source.sources
    : [{
      id: IPO_RAHUL_SOURCE_ID,
      label: "rahulgokhale.in",
      state: source.state,
      lastAttemptAt: source.lastAttemptAt,
      lastSuccessAt: source.lastSuccessAt,
      sourceUpdatedAt: source.sourceUpdatedAt,
      lastErrorCode: source.lastErrorCode,
      sourceUrl: source.sourceUrl,
      docsUrl: source.docsUrl,
      attributionUrl: null,
      attributionText: null,
    }];
  return (
    <div className={styles.sourceStrip} aria-label="IPO data sources">
      {entries.map((entry) => {
        const health = sourceHealth(entry);
        return (
          <div key={entry.id} className={styles.sourceItem}>
            <span className={styles.sourceLabel}>{entry.label}</span>
            <span className={`${styles.sourceBadge} ${sourceStateClass(health)}`}>{sourceStateLabel(health)}</span>
            <span className={styles.sourceInlineText}>
              {entry.lastSuccessAt ? `Updated ${time(entry.lastSuccessAt)}` : "No successful refresh yet"}
            </span>
            {entry.lastErrorCode && (
              <span className={styles.sourceInlineError} title={entry.lastErrorCode}>
                {sourceErrorLabel(entry.lastErrorCode)}
              </span>
            )}
            {sourceAttributionLink(entry)}
          </div>
        );
      })}
    </div>
  );
}
