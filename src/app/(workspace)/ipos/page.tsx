import Link from "next/link";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { marketDate } from "@/lib/market/calendar";
import { Header, Unavailable } from "@/components/dashboard/components";
import {
  getIpoTracker,
  ipoFiltersSchema,
  type IpoIssueView,
} from "@/lib/ipo/queries";
import {
  getIpoGmpDailySummary,
  getIpoGmpOverview,
  type IpoGmpSnapshotView,
  type IpoGmpStatusState,
} from "@/lib/ipo/gmp-queries";
import {
  formatCount,
  formatIsoDate,
  formatMinimumInvestment,
  ipoGuruAttribution,
  ipoIssueVerification,
  IpoSourceStrip,
  ipoResearchPaused,
  isIpoGuruOnly,
  oneSentence,
  opensInLabel,
  priorityClass,
} from "./ipo-shared";
import { IpoGmpCompact } from "./ipo-gmp";
import { IpoReminderPanel } from "./ipo-reminders";
import styles from "./ipos.module.css";

function gmpStateLabel(state: IpoGmpStatusState): string {
  if (state === "fresh") return "GMP fresh";
  if (state === "partial") return "GMP partial";
  if (state === "stale") return "GMP stale";
  if (state === "failed") return "GMP refresh failed";
  if (state === "scope_missing") return "GMP not available";
  return "GMP not collected";
}

function gmpStateClass(state: IpoGmpStatusState): string {
  if (state === "fresh") return styles.gmpFresh;
  if (state === "partial" || state === "stale") return styles.gmpStale;
  if (state === "failed" || state === "scope_missing") return styles.gmpFailed;
  return styles.gmpMuted;
}

function gmpSummaryVisible(state: IpoGmpStatusState): boolean {
  return state === "fresh" || state === "partial" || state === "stale" || state === "failed";
}

function IssueCard({
  issue,
  scope,
  board,
  gmp,
  today,
  researchPaused,
  guruAttribution,
  anchorId,
}: {
  issue: IpoIssueView;
  scope: "open" | "upcoming";
  board: "mainboard" | "sme";
  gmp: IpoGmpSnapshotView | null;
  today: string;
  researchPaused: boolean;
  guruAttribution: { href: string; text: string };
  anchorId?: string;
}) {
  const analysis = issue.analysis;
  const paused = !issue.researchDisabled && !analysis && researchPaused;
  const href = `/ipos/${issue.id}?board=${board}`;
  const summary = issue.researchDisabled
    ? "SME issue · information only. No AI research, priority or GMP."
    : analysis
      ? oneSentence(analysis.summary.text) || issue.pendingReason || "Background review is pending."
      : paused
        ? "Background research is paused on this server; no review is stored yet."
        : issue.pendingReason ?? "Background review is pending.";
  const opensLabel = scope === "upcoming" ? opensInLabel(issue.dates.open, today) : null;
  const flags = ipoIssueVerification(issue).flags;
  const guruOnly = isIpoGuruOnly(issue);

  return (
    <article id={anchorId} className={styles.scanCard}>
      <div className={styles.scanTop}>
        <div>
          <div className={styles.scanMeta}>
            <span className={`${styles.tag} ${issue.board === "SME" ? styles.tagAmber : styles.tagGreen}`}>{issue.board}</span>
            {issue.closesToday && <span className={styles.closingToday}>Closes today</span>}
            {opensLabel && <span className={styles.opensBadge}>{opensLabel}</span>}
          </div>
          <h2 className={styles.scanName}>
            <Link href={href}>{issue.name}</Link>
          </h2>
        </div>
        {issue.researchDisabled ? (
          <span className={`${styles.priority} ${styles.priorityPending}`} aria-label="Research status">
            SME · Info only
          </span>
        ) : (
          <span
            className={`${styles.priority} ${analysis ? priorityClass(analysis.reviewPriority) : paused ? styles.priorityLow : styles.priorityPending}`}
            aria-label={analysis ? "Review priority" : "Research status"}
          >
            {analysis ? analysis.priorityLabel : paused ? "Research paused" : "Pending"}
          </span>
        )}
      </div>

      {flags.length > 0 && (
        <div className={styles.verifyFlags} aria-label="Source verification">
          {flags.map((flag) => <span key={flag} className={styles.verifyFlag}>{flag}</span>)}
        </div>
      )}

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
          <dt>Lot size</dt>
          <dd>{formatCount(issue.lotSize, " shares")}</dd>
        </div>
        <div>
          <dt>Min. investment (as stated)</dt>
          <dd>{formatMinimumInvestment(issue.minInvestment)}</dd>
        </div>
      </dl>

      <p className={styles.scanSummary}>{summary}</p>

      {issue.board === "Mainboard" && <IpoGmpCompact gmp={gmp} />}

      <div className={styles.scanFooter}>
        {!issue.researchDisabled && analysis && (
          <span className={styles.docMeta}>
            {analysis.fullDocument ? "Full PDF review" : "Legacy excerpt-only review"}
          </span>
        )}
        {guruOnly && (
          <a className={styles.issueAttribution} href={guruAttribution.href} target="_blank" rel="noreferrer">
            {guruAttribution.text} ↗
          </a>
        )}
        <Link className={styles.viewResearch} href={href}>{issue.researchDisabled ? "View offer facts →" : "View research →"}</Link>
      </div>
    </article>
  );
}

export default async function Ipos({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const parsed = ipoFiltersSchema.safeParse({ board: typeof query.board === "string" ? query.board : undefined });
  if (!parsed.success) {
    return (
      <div className={styles.ipoWorkspace}>
        {/* Legacy verbose header retained reversibly:
        <Header eyebrow="PRIMARY MARKET" title="IPOs" description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE." />
        */}
        <Header title="IPOs" />
        <div className={styles.page}>
          <div className={styles.emptyState}>
            <h2 className={styles.emptyTitle}>These filters are not valid</h2>
            <p className={styles.emptyText}>Use Mainboard or SME. <Link href="/ipos">Reset filters</Link></p>
          </div>
        </div>
      </div>
    );
  }
  const board = parsed.data.board;
  const isSme = board === "sme";
  const at = new Date();
  const db = getDatabase();
  const [openLoaded, upcomingLoaded] = await Promise.all([
    loadRead(() => getIpoTracker(db, { board, scope: "open" }, at)),
    loadRead(() => getIpoTracker(db, { board, scope: "upcoming" }, at)),
  ]);
  if (!openLoaded.ok || !upcomingLoaded.ok) {
    return (
      <div className={styles.ipoWorkspace}>
        <Header title={isSme ? "SME IPOs" : "IPOs"} />
        <Unavailable />
      </div>
    );
  }
  const openData = openLoaded.data;
  const upcomingData = upcomingLoaded.data;
  const source = openData.source;
  const guruAttribution = ipoGuruAttribution(source);
  const sourceUnavailable = source.sources.length
    ? source.sources.every((entry) => !entry.lastSuccessAt)
    : source.state === "unavailable";
  const issueIds = [...openData.items, ...upcomingData.items].map((issue) => issue.id);
  const gmpLoaded = isSme
    ? null
    : await loadRead(() => getIpoGmpOverview(db, issueIds, at));
  const gmpSummaryLoaded = isSme
    ? null
    : await loadRead(() => getIpoGmpDailySummary(db, at));
  const gmp = gmpLoaded?.ok ? gmpLoaded.data : null;
  const gmpSummary = gmpSummaryLoaded?.ok ? gmpSummaryLoaded.data : null;
  const researchPaused = ipoResearchPaused();
  const today = marketDate(at);
  const boardLabel = isSme ? "SME" : "Mainboard";
  const boardHref = (nextBoard: "mainboard" | "sme") => `/ipos?board=${nextBoard}`;
  const closingToday = openData.items.filter((issue) => issue.closesToday);
  const closingTodayAnchorId = closingToday[0]?.id;

  return (
    <div className={styles.ipoWorkspace}>
      {/* Legacy verbose header retained reversibly:
      <Header
        eyebrow="PRIMARY MARKET"
        title="IPOs"
        description="Open and confirmed upcoming Mainboard and SME IPOs on NSE and BSE. Each issue keeps its official offer-document evidence and review priority."
      />
      */}
      <Header title={isSme ? "SME IPOs" : "IPOs"} />
      <div className={styles.page}>
        {/* Legacy source metadata panel retained reversibly:
        <div className={styles.sourceBar}>
          <div>
            <span className={`${styles.sourceBadge} ${sourceBadgeClass(source.state)}`}>{sourceBadgeLabel(source.state)}</span>
            <p className={styles.sourceText}>
              Source: <a href={source.docsUrl} target="_blank" rel="noreferrer">rahulgokhale.in — free IPO JSON API</a> (no key; updated once daily; attribution to rahulgokhale.in).
              Facts belong to the original SEBI, NSE and BSE documents.
            </p>
          </div>
          <dl className={styles.sourceMeta}>
            <div><dt>Last successful refresh</dt><dd>{time(source.lastSuccessAt)}</dd></div>
            <div><dt>Source updated</dt><dd>{time(source.sourceUpdatedAt)}</dd></div>
            {source.lastErrorCode && <div><dt>Last refresh error</dt><dd>{source.lastErrorCode}</dd></div>}
          </dl>
        </div>
        */}
        <div className={styles.filterRow}>
          <nav className={styles.tabs} aria-label="IPO board filter">
            <Link
              href={boardHref("mainboard")}
              className={`${styles.tab} ${!isSme ? styles.tabActive : ""}`}
              aria-current={!isSme ? "page" : undefined}
            >
              Mainboard
            </Link>
            <Link
              href={boardHref("sme")}
              className={`${styles.tab} ${isSme ? styles.tabActive : ""}`}
              aria-current={isSme ? "page" : undefined}
            >
              SME
            </Link>
          </nav>
          {closingToday.length > 0 && (
            <a className={styles.closesTodayLink} href="#closing-today">
              Closes today <span className={styles.closesTodayCount}>{closingToday.length}</span>
            </a>
          )}
        </div>

        <div className={styles.remindersSlot}>
          <IpoReminderPanel board={board} />
        </div>

        <div className={styles.ipoMain}>
          <section id="open" className={styles.boardSection} aria-labelledby="open-heading">
            <div className={styles.sectionHead}>
              <h2 id="open-heading" className={styles.sectionTitle}>
                Open <span className={styles.tabCount}>{openData.items.length}</span>
              </h2>
            </div>
            {openData.items.length ? (
              <div className={styles.scanList}>
                {openData.items.map((issue) => (
                  <IssueCard
                    key={issue.id}
                    issue={issue}
                    scope="open"
                    board={board}
                    gmp={gmp?.byIssue.get(issue.id) ?? null}
                    today={today}
                    researchPaused={researchPaused}
                    guruAttribution={guruAttribution}
                    anchorId={issue.id === closingTodayAnchorId ? "closing-today" : undefined}
                  />
                ))}
              </div>
            ) : (
              <p className={styles.emptyCompact}>
                {sourceUnavailable
                  ? "No cached IPO source yet."
                  : `No open ${boardLabel} IPOs in the cached sources.`}
              </p>
            )}
          </section>

          <section id="upcoming" className={styles.boardSection} aria-labelledby="upcoming-heading">
            <div className={styles.sectionHead}>
              <h2 id="upcoming-heading" className={styles.sectionTitle}>
                Upcoming <span className={styles.tabCount}>{upcomingData.items.length}</span>
              </h2>
            </div>
            {upcomingData.items.length ? (
              <div className={styles.scanList}>
                {upcomingData.items.map((issue) => (
                  <IssueCard
                    key={issue.id}
                    issue={issue}
                    scope="upcoming"
                    board={board}
                    gmp={gmp?.byIssue.get(issue.id) ?? null}
                    today={today}
                    researchPaused={researchPaused}
                    guruAttribution={guruAttribution}
                  />
                ))}
              </div>
            ) : (
              <p className={styles.emptyCompact}>
                {sourceUnavailable
                  ? "No cached IPO source yet."
                  : `No confirmed upcoming ${boardLabel} IPOs in the cached sources.`}
              </p>
            )}
          </section>
        </div>

        <div className={styles.pageFooters}>
          {!isSme && gmpSummary && (
            <div className={styles.gmpStrip} aria-label="Mainboard GMP status">
              <span className={styles.gmpStripLabel}>GMP · unofficial</span>
              <span className={`${styles.gmpBadge} ${gmpStateClass(gmpSummary.status.state)}`}>
                {gmpStateLabel(gmpSummary.status.state)}
              </span>
              {gmpSummaryVisible(gmpSummary.status.state) && (
                <span className={styles.gmpStripText}>{gmpSummary.summary}</span>
              )}
              <a className={styles.gmpAttribution} href={gmpSummary.status.attributionUrl} target="_blank" rel="noreferrer">
                GMP source: {gmpSummary.status.sourceLabel} ↗
              </a>
            </div>
          )}
          <IpoSourceStrip source={source} />
        </div>
      </div>
    </div>
  );
}
