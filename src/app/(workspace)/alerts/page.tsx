import Link from "next/link";
import type { ReactNode } from "react";
import { getDatabase } from "@/lib/db";
import { getFrontendAlerts, alertFiltersSchema, type FrontendAlert } from "@/lib/dashboard/alerts";
import { priorityReason } from "@/lib/dashboard/alert-priority";
import { loadRead } from "@/lib/dashboard/queries";
import { Badge, Empty, Header, time, Unavailable } from "@/components/dashboard/components";
import { ClickableRow } from "@/components/dashboard/clickable-row";
import styles from "./alerts.module.css";

function alertHref(item: FrontendAlert) {
  return item.kind === "briefing" ? `/briefings/${item.id}` : `/inbox/${item.kind}/${item.id}`;
}

function sourceLabel(item: FrontendAlert) {
  if (item.kind === "briefing") return "Daily briefing";
  if (item.kind === "movement") return "Price movement";
  return item.source?.startsWith("news-search:") ? "News · unverified" : "Official announcement";
}

function AlertTable({ items, showReason = false }: { items: FrontendAlert[]; showReason?: boolean }) {
  return <div className={styles.tableWrap}><table><thead><tr><th>Stock / type</th><th>Case</th><th>Priority</th><th>Recorded</th></tr></thead><tbody>{items.map((item) => {
    const href = alertHref(item);
    const reason = showReason ? priorityReason(item.priorityCategory) : null;
    return <ClickableRow key={`${item.kind}:${item.id}`} href={href} className={`${styles.row} ${item.isRead ? styles.readRow : styles.unreadRow}`}>
      <td className={styles.stockCell}><span className={styles.symbol}>{item.symbol ?? (item.kind === "briefing" ? "Daily report" : "Unmatched")}</span><span className={styles.caption}>{sourceLabel(item)}</span></td>
      <td className={styles.titleCell}>
        <div className={styles.stateRow}><span className={styles.reviewState}>{item.isRead ? <span className={styles.readLabel}>Read</span> : <><span className={styles.unreadDot} aria-hidden="true" /><span className={styles.unreadLabel}>Unread</span></>}</span></div>
        <Link className={styles.itemTitle} href={href}>{item.title}</Link>
        {reason && <p className={styles.priorityReason}>{reason}</p>}
        {item.summary && <p className={styles.rowSummary}>{item.summary}</p>}
      </td>
      <td className={styles.priorityCell}>
        {item.isTopPriority && <span className={styles.topBadge}><span className={styles.topBadgeDot} aria-hidden="true" />Top priority</span>}
        {item.kind === "briefing" ? <Badge value="unknown" label="Report" /> : <Badge value={item.classification} />}
      </td>
      <td className={styles.timeCell}>{time(item.recordedAt)}</td>
    </ClickableRow>;
  })}</tbody></table></div>;
}

export default async function Alerts({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const parsed = alertFiltersSchema.safeParse(await searchParams);
  if (!parsed.success) return <div className={styles.alertsPage}><Header title="Alerts" description="Your frontend alert feed." /><Empty title="Invalid filters"><Link href="/alerts">Reset filters</Link></Empty></div>;
  const filters = parsed.data;
  const loaded = await loadRead(() => getFrontendAlerts(getDatabase(), filters));
  const pageUrl = (page: number) => `/alerts?${new URLSearchParams({ read: filters.read, page: String(page) })}`;
  let content: ReactNode;
  if (!loaded.ok) {
    content = <Unavailable />;
  } else {
    const topItems = loaded.data.items.filter((item) => item.isTopPriority);
    const regularItems = loaded.data.items.filter((item) => !item.isTopPriority);
    content = <>
      <div className={styles.summaryBar}><span><strong>{loaded.data.total}</strong>alerts in this view</span><span><strong>{loaded.data.unread}</strong>unread across your selected categories</span><span><strong>{loaded.data.topTotal}</strong>Top priority</span></div>
      {loaded.data.items.length === 0 ? <section className={styles.section}>
        <div className={styles.sectionHead}><div><span className={styles.sectionEyebrow}>Alerts</span><h2 className={styles.sectionTitle}>Nothing in this view</h2><p className={styles.sectionNote}>All alert lists are newest first, after any qualifying Top priority cases.</p></div></div>
        <Empty title="No alerts match this view">Change your preferences or check the full <Link href="/inbox">research inbox</Link>. If you selected watched stocks only, add stocks to your <Link href="/watchlist">watchlist</Link>.</Empty>
      </section> : <>
        {topItems.length > 0 && <section className={styles.topSection} aria-labelledby="top-priority-heading">
          <div className={styles.sectionHead}>
            <div><span className={styles.sectionEyebrow}>Top priority</span><h2 id="top-priority-heading" className={styles.sectionTitle}>Strong cases to review first</h2><p className={styles.sectionNote}>Recent official exchange filings only: documented material contracts with relative significance and delivery context, or operations-led profit growth with improving margin and cash-flow evidence. Never promoted from AI summaries, news or price alone.</p></div>
            <span className={styles.sectionCount}>{topItems.length} on this page{loaded.data.topTotal > topItems.length ? ` · ${loaded.data.topTotal} in this view` : ""}</span>
          </div>
          <AlertTable items={topItems} showReason />
        </section>}
        {regularItems.length > 0 && <section className={styles.section} aria-labelledby="regular-alerts-heading">
          <div className={styles.sectionHead}>
            <div><span className={styles.sectionEyebrow}>{topItems.length ? "Regular list" : "Alerts"}</span><h2 id="regular-alerts-heading" className={styles.sectionTitle}>{topItems.length ? "All other alerts" : "Newest alerts first"}</h2><p className={styles.sectionNote}>{loaded.data.total} alerts in this view · {loaded.data.unread} unread across your selected categories. Preferences, history and read filters apply to the full paginated list.</p></div>
            <span className={styles.sectionCount}>{regularItems.length} on this page</span>
          </div>
          <AlertTable items={regularItems} />
        </section>}
      </>}
      <div className={styles.pagination}><span>Page {filters.page} · up to 25 alerts</span><div className={styles.paginationLinks}>{filters.page > 1 && <Link className={styles.pageLink} href={pageUrl(filters.page - 1)}>← Previous</Link>}{filters.page * 25 < loaded.data.total && <Link className={styles.pageLink} href={pageUrl(filters.page + 1)}>Next →</Link>}</div></div>
    </>;
  }
  return <div className={styles.alertsPage}>
    <Header title="Alerts" description="Research and reports selected by your saved preferences." />
    <form className={styles.filters} method="GET" action="/alerts"><label>Review state<select name="read" defaultValue={filters.read}><option value="all">All alerts</option><option value="unread">Unread</option><option value="read">Read</option></select></label><button className="button primary" type="submit">Apply</button><Link className={styles.preferencesLink} href="/settings">Alert preferences ↗</Link></form>
    {content}
    {/* Legacy alert feed note retained reversibly: <Note>Alerts appear from stored records when you load or refresh. Preferences affect this feed; they do not delete source records or stop background research. Email and Telegram are not used. Top priority is limited to recent official filings with documented contract or operating-result evidence; every other alert remains available in the paginated regular list.</Note> */}
  </div>;
}
