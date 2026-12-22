import styles from "./loading-skeletons.module.css";

const rows = [0, 1, 2, 3, 4, 5];
const cards = [0, 1, 2, 3];

function Block({ className = "" }: { className?: string }) {
  return <span className={`${styles.block} ${styles.shimmer} ${className}`.trim()} />;
}

function LoadingStatus() {
  return <div className={styles.status}>
    <span className={styles.spinner} aria-hidden="true" />
    <span className="sr-only">Loading</span>
    <span aria-hidden="true">Loading</span>
  </div>;
}

function PageHeaderSkeleton() {
  return <div className={styles.header} aria-hidden="true">
    <Block className={styles.eyebrow} />
    <Block className={styles.title} />
    <Block className={styles.description} />
  </div>;
}

function PanelSkeleton({ count = 6, head = true }: { count?: number; head?: boolean }) {
  return <div className={styles.panel} aria-hidden="true">
    {head && <div className={styles.panelHead}>
      <Block className={styles.panelTitle} />
      <Block className={styles.panelSub} />
    </div>}
    <div className={styles.tableHead} />
    {rows.slice(0, count).map((index) => <div className={styles.row} key={index}>
      <div><Block className={styles.cellStrong} /><Block className={`${styles.cell} ${styles.cellSmall}`} /></div>
      <div><Block className={styles.cellStrong} /><Block className={styles.cell} /></div>
      <Block className={styles.badge} />
      <Block className={styles.cell} />
    </div>)}
  </div>;
}

export function WorkspaceLoading() {
  return <div className={styles.page} role="status" aria-live="polite" aria-busy="true">
    <LoadingStatus />
    <div className={styles.shell} aria-hidden="true">
      <PageHeaderSkeleton />
      <div className={styles.cards}>
        {cards.map((index) => <div className={styles.card} key={index}>
          <Block className={styles.cardLabel} />
          <Block className={styles.cardValue} />
          <Block className={styles.cardNote} />
        </div>)}
      </div>
      <PanelSkeleton count={5} />
    </div>
  </div>;
}

export function ListLoading({ variant }: { variant: "alerts" | "inbox" | "briefings" | "generic" }) {
  return <div className={styles.page} role="status" aria-live="polite" aria-busy="true">
    <LoadingStatus />
    <div className={styles.shell} aria-hidden="true">
      <PageHeaderSkeleton />
      {variant === "inbox" && <div className={styles.filters}>
        <Block className={`${styles.pill} ${styles.pillWide}`} />
        <Block className={styles.pill} />
        <Block className={`${styles.pill} ${styles.pillWide}`} />
        <Block className={styles.pill} />
        <Block className={styles.pillWide} />
      </div>}
      {variant === "alerts" && <div className={styles.summary}>
        <Block className={styles.summaryBar} />
        <Block className={styles.summaryBar} />
        <Block className={styles.summaryBar} />
      </div>}
      {variant === "alerts" ? <>
        <PanelSkeleton count={2} />
        <PanelSkeleton count={5} />
      </> : <PanelSkeleton count={variant === "briefings" ? 7 : 6} />}
      <div className={styles.pagination} aria-hidden="true">
        <Block className={styles.paginationBar} />
        <Block className={styles.buttonGhost} />
      </div>
    </div>
  </div>;
}

export function DetailLoading() {
  return <div className={styles.page} role="status" aria-live="polite" aria-busy="true">
    <LoadingStatus />
    <div className={styles.shell} aria-hidden="true">
      <PageHeaderSkeleton />
      <div className={styles.detailGrid}>
        <div className={styles.detailColumn}>
          <div className={styles.panel}>
            <div className={styles.detailHead}>
              <Block className={styles.panelTitle} />
              <Block className={styles.panelSub} />
            </div>
            <div className={styles.detailBody}>
              <Block className={styles.chip} />
              <Block className={`${styles.textLine} ${styles.textLineShort}`} />
              <Block className={styles.textLine} />
              <Block className={`${styles.textLine} ${styles.textLineMedium}`} />
              <Block className={styles.textLine} />
              <Block className={`${styles.textLine} ${styles.textLineShort}`} />
            </div>
          </div>
        </div>
        <div className={styles.detailColumn}>
          <div className={styles.panel}>
            <div className={styles.detailHead}>
              <Block className={styles.panelTitle} />
              <Block className={styles.panelSub} />
            </div>
            <div className={styles.detailBody}>
              <Block className={styles.textLine} />
              <Block className={`${styles.textLine} ${styles.textLineMedium}`} />
              <Block className={`${styles.textLine} ${styles.textLineShort}`} />
              <Block className={`${styles.textLine} ${styles.textLineMedium}`} />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>;
}
