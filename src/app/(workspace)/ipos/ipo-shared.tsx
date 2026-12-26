import { time } from "@/components/dashboard/components";
import { getEnv } from "@/lib/config/env";
import type { IpoCitation, IpoDocumentView, IpoSectionView, IpoSourceView } from "@/lib/ipo/queries";
import styles from "./ipos.module.css";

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

export function sourceBadgeClass(state: IpoSourceView["state"]): string {
  if (state === "fresh") return styles.sourceFresh;
  if (state === "stale") return styles.sourceStale;
  return styles.sourceUnavailable;
}

export function sourceBadgeLabel(state: IpoSourceView["state"]): string {
  if (state === "fresh") return "Fresh cache";
  if (state === "stale") return "Stale cache";
  return "Source not cached";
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
  return (
    <div className={styles.sourceStrip}>
      <span className={`${styles.sourceBadge} ${sourceBadgeClass(source.state)}`}>{sourceBadgeLabel(source.state)}</span>
      <span className={styles.sourceInlineText}>Updated {time(source.lastSuccessAt)}</span>
      {source.lastErrorCode && <span className={styles.sourceInlineError}>Refresh error: {source.lastErrorCode}</span>}
      <a className={styles.sourceAttribution} href={source.docsUrl} target="_blank" rel="noreferrer">
        Source: rahulgokhale.in ↗
      </a>
    </div>
  );
}
