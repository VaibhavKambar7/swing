import Link from "next/link";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { Header, Note, Unavailable, time } from "@/components/dashboard/components";
import {
  getIpoTracker,
  ipoFiltersSchema,
  type IpoCitation,
  type IpoIssueView,
  type IpoSectionView,
  type IpoTrackerData,
} from "@/lib/ipo/queries";
import { IPO_REVIEW_PRIORITY_LABELS } from "@/lib/ipo/schema";
import styles from "./ipos.module.css";

function formatIsoDate(value: string | null | undefined): string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return "Not stated";
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime())) return "Not stated";
  return new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", day: "2-digit", month: "short", year: "numeric" }).format(parsed);
}

function formatCount(value: number | null, suffix = ""): string {
  if (value === null) return "Not stated";
  return `${value.toLocaleString("en-IN")}${suffix}`;
}

function formatShares(value: string | null): string {
  if (!value) return "Not stated";
  const parsed = Number(value);
  return Number.isFinite(parsed) ? `${parsed.toLocaleString("en-IN")} shares` : `${value} shares`;
}

function citationHref(citation: IpoCitation): string {
  const base = citation.fileUrl ?? citation.url;
  return /\.pdf(?:$|[?#])/i.test(base) ? `${base}#page=${citation.page}` : base;
}

function Citations({ citations }: { citations: IpoCitation[] }) {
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

function ReviewSection({ label, section }: { label: string; section: IpoSectionView }) {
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

function priorityClass(priority: string | undefined): string {
  if (priority === "WORTH_A_CLOSER_LOOK") return styles.priorityLook;
  if (priority === "WATCH") return styles.priorityWatch;
  if (priority === "LOW_PRIORITY") return styles.priorityLow;
  return styles.priorityPending;
}

function sourceBadgeClass(state: IpoTrackerData["source"]["state"]): string {
  if (state === "fresh") return styles.sourceFresh;
  if (state === "stale") return styles.sourceStale;
  return styles.sourceUnavailable;
}

function sourceBadgeLabel(state: IpoTrackerData["source"]["state"]): string {
  if (state === "fresh") return "Fresh cache";
  if (state === "stale") return "Stale cache";
  return "Source not cached";
}

function IssueCard({ issue }: { issue: IpoIssueView }) {
  const analysis = issue.analysis;
  const document = issue.document;
  const officialLinks = [
    issue.rhpUrl ? { url: issue.rhpUrl, label: "SEBI RHP ↗" } : null,
    issue.drhpUrl ? { url: issue.drhpUrl, label: "SEBI DRHP ↗" } : null,
  ].filter((entry): entry is { url: string; label: string } => entry !== null);

  return (
    <article className={styles.card}>
      <div className={styles.cardTop}>
        <div>
          <div className={styles.tags}>
            <span className={`${styles.tag} ${issue.board === "SME" ? styles.tagAmber : styles.tagGreen}`}>{issue.board}</span>
            {issue.exchanges.map((exchange) => <span key={exchange} className={styles.tag}>{exchange}</span>)}
            {issue.symbolNse && <span className={styles.tag}>NSE: {issue.symbolNse}</span>}
            {issue.symbolBse && <span className={styles.tag}>BSE: {issue.symbolBse}</span>}
            {issue.isin && <span className={styles.tag}>ISIN {issue.isin}</span>}
          </div>
          <h2 className={styles.name}>{issue.name}</h2>
          {issue.brand && <p className={styles.brand}>Brand: {issue.brand}</p>}
          {issue.industry && <p className={styles.brand}>Industry: {issue.industry}</p>}
        </div>
        <span className={`${styles.priority} ${priorityClass(analysis?.reviewPriority)}`} aria-label="Review priority">
          {analysis ? analysis.priorityLabel : "Pending"}
        </span>
      </div>

      <div className={styles.issueGrid}>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Price band</span>
          <strong className={styles.statValue}>{issue.priceBand?.text ?? "Not stated"}</strong>
          {issue.issuePrice && <span className={styles.statSub}>Final issue price {issue.issuePrice.text}</span>}
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Lot size / minimum</span>
          <strong className={styles.statValue}>{formatCount(issue.lotSize, " shares")}</strong>
          <span className={styles.statSub}>{issue.minInvestment === null ? "Minimum not stated" : `₹${issue.minInvestment.toLocaleString("en-IN")} minimum investment`}</span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Bidding window (IST)</span>
          <strong className={styles.statValue}>{formatIsoDate(issue.dates.open)} – {formatIsoDate(issue.dates.close)}</strong>
          <span className={styles.statSub}>
            Allotment {formatIsoDate(issue.dates.allotment)} · Listing {formatIsoDate(issue.dates.listing)}
          </span>
        </div>
        <div className={styles.stat}>
          <span className={styles.statLabel}>Issue size</span>
          <strong className={styles.statValue}>{formatShares(issue.sharesOffered)}</strong>
          <span className={styles.statSub}>Source status: {issue.sourceStatus || "unknown"}</span>
        </div>
      </div>

      <div className={styles.docRow}>
        <span className={styles.docLabel}>Official offer document</span>
        {document ? (
          <>
            <a className={styles.docLink} href={document.url} target="_blank" rel="noreferrer">
              {document.kind} · {document.title} ↗
            </a>
            {document.fileUrl && document.fileUrl !== document.url && (
              <a className={styles.docSecondary} href={document.fileUrl} target="_blank" rel="noreferrer">PDF ↗</a>
            )}
            <span className={styles.docMeta}>
              {document.status === "extracted"
                ? `Extracted ${document.excerptCount} page excerpts${document.pageCount ? ` from ${document.pageCount} pages` : ""}`
                : document.status === "pending" ? "Fetch/extraction pending" : document.status === "insufficient" ? "Insufficient financial text" : "Fetch/extraction failed"}
              {document.errorCode ? ` · ${document.errorCode}` : ""}
            </span>
          </>
        ) : (
          <span className={styles.docMeta}>No official RHP/prospectus link found in the cached source.</span>
        )}
        {officialLinks.map((link) => <a key={link.url} className={styles.docSecondary} href={link.url} target="_blank" rel="noreferrer">{link.label}</a>)}
      </div>

      {issue.about && <p className={styles.about}>{issue.about}</p>}

      {analysis ? (
        <details className={styles.review}>
          <summary className={styles.reviewSummary}>
            <span>Review rationale &amp; page evidence</span>
            <span className={styles.reviewHint}>Performance, use of proceeds, valuation, risks</span>
          </summary>
          <div className={styles.reviewBody}>
            <ReviewSection label="Summary" section={analysis.summary} />
            <div className={styles.sectionGrid}>
              <ReviewSection label="Performance · revenue, profit, cash flow, debt" section={analysis.performance} />
              <ReviewSection label="Use of proceeds" section={analysis.useOfProceeds} />
              <ReviewSection label="Valuation (where available)" section={analysis.valuation} />
            </div>
            <div className={styles.section}>
              <span className={styles.sectionLabel}>Risks</span>
              <ul className={styles.riskList}>
                {analysis.risks.map((risk, index) => (
                  <li key={`${analysis.id}:risk:${index}`} className={styles.riskItem}>
                    {risk.text}
                    <Citations citations={risk.citations} />
                  </li>
                ))}
              </ul>
            </div>
            {analysis.uncertainties.length > 0 && (
              <div className={styles.section}>
                <span className={styles.sectionLabel}>Uncertainties &amp; limits</span>
                <ul className={styles.riskList}>
                  {analysis.uncertainties.map((entry, index) => <li key={`${analysis.id}:uncertainty:${index}`} className={styles.riskItem}>{entry}</li>)}
                </ul>
              </div>
            )}
            <p className={styles.provenance}>
              Background review using extracted excerpts from the current document version. Review priorities are research leads, not investment advice. Verify the original document before acting.
              <span> · {analysis.provider}/{analysis.model} · {time(analysis.createdAt)}</span>
            </p>
          </div>
        </details>
      ) : (
        <div className={styles.pendingBox}>
          <span className={styles.pendingLabel}>Pending</span>
          <span>{issue.pendingReason ?? "Official document evidence or background review is pending."}</span>
          {document?.errorCode && <code className={styles.pendingCode}>{document.errorCode}</code>}
        </div>
      )}
    </article>
  );
}

export default async function Ipos({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const parsed = ipoFiltersSchema.safeParse(await searchParams);
  if (!parsed.success) {
    return (
      <>
        <Header eyebrow="PRIMARY MARKET" title="IPOs" description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE." />
        <div className={styles.page}>
          <div className={styles.emptyState}>
            <h2 className={styles.emptyTitle}>These filters are not valid</h2>
            <p className={styles.emptyText}>Use Open or Upcoming. <Link href="/ipos">Reset filters</Link></p>
          </div>
        </div>
      </>
    );
  }
  const loaded = await loadRead(() => getIpoTracker(getDatabase(), parsed.data));
  if (!loaded.ok) {
    return (
      <>
        <Header eyebrow="PRIMARY MARKET" title="IPOs" description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE." />
        <Unavailable />
      </>
    );
  }
  const data = loaded.data;
  const otherScope = data.filters.scope === "open" ? "upcoming" : "open";
  const otherLabel = otherScope === "open" ? "Open" : "Upcoming";
  const otherCount = data.counts[otherScope];

  return (
    <>
      <Header
        eyebrow="PRIMARY MARKET"
        title="IPOs"
        description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE. Each issue keeps its official offer-document evidence and review priority."
      />
      <div className={styles.page}>
        <div className={styles.sourceBar}>
          <div>
            <span className={`${styles.sourceBadge} ${sourceBadgeClass(data.source.state)}`}>{sourceBadgeLabel(data.source.state)}</span>
            <p className={styles.sourceText}>
              Source: <a href={data.source.docsUrl} target="_blank" rel="noreferrer">rahulgokhale.in — free IPO JSON API</a> (no key; updated once daily; attribution to rahulgokhale.in).
              Facts belong to the original SEBI, NSE and BSE documents.
            </p>
          </div>
          <dl className={styles.sourceMeta}>
            <div><dt>Last successful refresh</dt><dd>{time(data.source.lastSuccessAt)}</dd></div>
            <div><dt>Source updated</dt><dd>{time(data.source.sourceUpdatedAt)}</dd></div>
            {data.source.lastErrorCode && <div><dt>Last refresh error</dt><dd>{data.source.lastErrorCode}</dd></div>}
          </dl>
        </div>

        <div className={styles.filterRow}>
          <nav className={styles.tabs} aria-label="IPO status filter">
            <Link
              href="/ipos?scope=open"
              className={`${styles.tab} ${data.filters.scope === "open" ? styles.tabActive : ""}`}
              aria-current={data.filters.scope === "open" ? "page" : undefined}
            >
              Open <span className={styles.tabCount}>{data.counts.open}</span>
            </Link>
            <Link
              href="/ipos?scope=upcoming"
              className={`${styles.tab} ${data.filters.scope === "upcoming" ? styles.tabActive : ""}`}
              aria-current={data.filters.scope === "upcoming" ? "page" : undefined}
            >
              Upcoming <span className={styles.tabCount}>{data.counts.upcoming}</span>
            </Link>
          </nav>
          <span className={styles.filterNote}>Only validated issues with confirmed open and close dates are cached.</span>
        </div>

        {data.items.length ? (
          <div className={styles.list}>
            {data.items.map((issue) => <IssueCard key={issue.id} issue={issue} />)}
          </div>
        ) : (
          <div className={styles.emptyState}>
            <h2 className={styles.emptyTitle}>
              {data.source.state === "unavailable"
                ? "No cached IPO source yet"
                : `No ${data.filters.scope} IPOs in the cached source`}
            </h2>
            <p className={styles.emptyText}>
              {data.source.state === "unavailable"
                ? "Enable the worker IPO job and refresh later. This page reads only the stored cache and never calls the source or AI."
                : otherCount > 0
                  ? <Link href={`/ipos?scope=${otherScope}`}>View {otherCount} {otherLabel.toLowerCase()} IPOs →</Link>
                  : "The cached source currently has no open or confirmed upcoming issues. Check the original source before concluding that no issue exists."}
            </p>
          </div>
        )}

        <p className={styles.pageNote}>
          <strong>How to read this:</strong> {IPO_REVIEW_PRIORITY_LABELS.WORTH_A_CLOSER_LOOK}, {IPO_REVIEW_PRIORITY_LABELS.WATCH} and {IPO_REVIEW_PRIORITY_LABELS.LOW_PRIORITY} are background review priorities based on extracted offer-document excerpts. <strong>Pending</strong> means official document evidence or analysis is not yet available; no priority is inferred without evidence. Dates are shown in IST. Original SEBI, NSE and BSE documents prevail.
        </p>
      </div>
      <Note>
        Cached once daily through the worker. Official document links are restricted to SEBI/NSE/BSE hosts and extraction is bounded. No AI runs from this page.
      </Note>
    </>
  );
}
