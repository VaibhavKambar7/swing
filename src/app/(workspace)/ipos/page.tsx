import Link from "next/link";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { Header, Unavailable } from "@/components/dashboard/components";
import {
  getIpoTracker,
  ipoFiltersSchema,
  type IpoIssueView,
} from "@/lib/ipo/queries";
import {
  formatIsoDate,
  formatMinimumInvestment,
  IpoSourceStrip,
  oneSentence,
  priorityClass,
} from "./ipo-shared";
import styles from "./ipos.module.css";

function IssueCard({ issue, scope }: { issue: IpoIssueView; scope: "open" | "upcoming" }) {
  const analysis = issue.analysis;
  const href = `/ipos/${issue.id}?scope=${scope}`;
  const summary = analysis
    ? oneSentence(analysis.summary.text) || issue.pendingReason || "Background review is pending."
    : issue.pendingReason ?? "Background review is pending.";

  return (
    <article className={styles.scanCard}>
      <div className={styles.scanTop}>
        <div>
          <div className={styles.scanMeta}>
            <span className={`${styles.tag} ${issue.board === "SME" ? styles.tagAmber : styles.tagGreen}`}>{issue.board}</span>
            {issue.closesToday && <span className={styles.closingToday}>Closes today</span>}
          </div>
          <h2 className={styles.scanName}>
            <Link href={href}>{issue.name}</Link>
          </h2>
        </div>
        <span className={`${styles.priority} ${priorityClass(analysis?.reviewPriority)}`} aria-label="Review priority">
          {analysis ? analysis.priorityLabel : "Pending"}
        </span>
      </div>

      <dl className={styles.scanFacts}>
        <div className={styles.scanDateFact}>
          <dt>Bidding (IST)</dt>
          <dd>{formatIsoDate(issue.dates.open)} – {formatIsoDate(issue.dates.close)}</dd>
        </div>
        <div>
          <dt>Price band</dt>
          <dd>{issue.priceBand?.text ?? "Not stated"}</dd>
        </div>
        <div>
          <dt>Min. investment</dt>
          <dd>{formatMinimumInvestment(issue.minInvestment)}</dd>
        </div>
      </dl>

      <p className={styles.scanSummary}>{summary}</p>

      <div className={styles.scanFooter}>
        <Link className={styles.viewResearch} href={href}>View research →</Link>
      </div>
    </article>
  );
}

export default async function Ipos({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const parsed = ipoFiltersSchema.safeParse(await searchParams);
  if (!parsed.success) {
    return (
      <>
        {/* Legacy verbose header retained reversibly:
        <Header eyebrow="PRIMARY MARKET" title="IPOs" description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE." />
        */}
        <Header title="IPOs" />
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
        <Header title="IPOs" />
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
      {/* Legacy verbose header retained reversibly:
      <Header
        eyebrow="PRIMARY MARKET"
        title="IPOs"
        description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE. Each issue keeps its official offer-document evidence and review priority."
      />
      */}
      <Header title="IPOs" />
      <div className={styles.page}>
        {/* Legacy source metadata panel retained reversibly:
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
        */}
        <IpoSourceStrip source={data.source} />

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
          {/* Legacy filter note retained reversibly: <span className={styles.filterNote}>Only validated issues with confirmed open and close dates are cached.</span> */}
        </div>

        {data.items.length ? (
          <div className={styles.scanList}>
            {data.items.map((issue) => <IssueCard key={issue.id} issue={issue} scope={data.filters.scope} />)}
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

        {/* Legacy explanatory copy retained reversibly:
        <p className={styles.pageNote}>
          <strong>How to read this:</strong> {IPO_REVIEW_PRIORITY_LABELS.WORTH_A_CLOSER_LOOK}, {IPO_REVIEW_PRIORITY_LABELS.WATCH} and {IPO_REVIEW_PRIORITY_LABELS.LOW_PRIORITY} are background review priorities based on extracted offer-document excerpts. <strong>Pending</strong> means official document evidence or analysis is not yet available; no priority is inferred without evidence. Dates are shown in IST. Original SEBI, NSE and BSE documents prevail.
        </p>
        <Note>
          Cached once daily through the worker. Official document links are restricted to SEBI/NSE/BSE hosts and extraction is bounded. No AI runs from this page.
        </Note>
        */}
      </div>
    </>
  );
}
