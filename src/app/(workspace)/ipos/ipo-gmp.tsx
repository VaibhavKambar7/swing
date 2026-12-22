import { time } from "@/components/dashboard/components";
import type { IpoGmpSnapshotView, IpoGmpStatusView } from "@/lib/ipo/gmp-queries";
import type { IpoGmpCommentaryView } from "@/lib/ipo/gmp-commentary";
import { formatIsoDate } from "./ipo-shared";
import styles from "./ipos.module.css";

function gmpNumber(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatRupees(value: string | null, missingLabel = "Missing"): string {
  const number = gmpNumber(value);
  if (number === null) return missingLabel;
  const absolute = Math.abs(number).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return `${number < 0 ? "−" : ""}₹${absolute}`;
}

function formatChange(change: string | null, percent: number | null): string {
  const number = gmpNumber(change);
  if (number === null) return "No prior reading";
  const absolute = Math.abs(number).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  const sign = number > 0 ? "+" : number < 0 ? "−" : "";
  const percentText = percent === null ? " · % n/a (prior 0)" : ` (${percent > 0 ? "+" : ""}${percent.toLocaleString("en-IN", { maximumFractionDigits: 2 })}%)`;
  return `${sign}₹${absolute}${percentText}`;
}

function stateLabel(state: IpoGmpStatusView["state"]): string {
  if (state === "fresh") return "GMP fresh";
  if (state === "partial") return "GMP partial";
  if (state === "stale") return "GMP stale";
  if (state === "failed") return "GMP refresh failed";
  if (state === "scope_missing") return "GMP unavailable";
  return "GMP not collected";
}

function stateClass(state: IpoGmpStatusView["state"]): string {
  if (state === "fresh") return styles.gmpFresh;
  if (state === "partial" || state === "stale") return styles.gmpStale;
  if (state === "failed" || state === "scope_missing") return styles.gmpFailed;
  return styles.gmpMuted;
}

export function GmpAttribution({ status }: { status: IpoGmpStatusView }) {
  return (
    <a className={styles.gmpAttribution} href={status.attributionUrl} target="_blank" rel="noreferrer">
      GMP source: {status.sourceLabel} ↗
    </a>
  );
}

export function IpoGmpStrip({ status, summary }: { status: IpoGmpStatusView; summary: string }) {
  return (
    <div className={styles.gmpStrip} aria-label="Mainboard GMP status">
      <span className={`${styles.gmpBadge} ${stateClass(status.state)}`}>{stateLabel(status.state)}</span>
      <span className={styles.gmpStripText}><strong>Daily GMP summary (deterministic, unofficial):</strong> {summary}</span>
      <GmpAttribution status={status} />
    </div>
  );
}

export function IpoGmpCompact({ gmp }: { gmp: IpoGmpSnapshotView | null }) {
  if (!gmp) {
    return (
      <div className={styles.gmpCompact}>
        <span className={styles.gmpLabel}>GMP · unofficial</span>
        <span className={styles.gmpValueMuted}>No observation yet</span>
        <span className={styles.gmpMeta}>History starts with the first stored observation.</span>
      </div>
    );
  }
  const missing = gmp.status !== "available";
  return (
    <div className={styles.gmpCompact}>
      <span className={styles.gmpLabel}>GMP · unofficial</span>
      <span className={missing ? styles.gmpValueMuted : styles.gmpValue}>
        {missing ? "Missing" : formatRupees(gmp.signedGmp)}
      </span>
      <span className={styles.gmpMeta}>
        {missing ? "No GMP reading in this observation." : `Change ${formatChange(gmp.change, gmp.changePercent)}`}
      </span>
      <span className={styles.gmpMeta}>
        {gmp.quoteAt ? `Quote ${time(gmp.quoteAt)}` : "Quote time not stated"}
        {gmp.quoteDateMismatch && gmp.quoteDateIST ? ` · quote date ${formatIsoDate(gmp.quoteDateIST)}` : ""}
        {gmp.stale ? " · stale" : ""}
      </span>
    </div>
  );
}

export function IpoGmpDetail({ history, status }: { history: IpoGmpSnapshotView[]; status: IpoGmpStatusView }) {
  return (
    <section className={styles.detailSection}>
      <div className={styles.gmpDetailHead}>
        <h2 className={styles.detailHeading}>GMP observations · Mainboard only</h2>
        <GmpAttribution status={status} />
      </div>
      <p className={styles.gmpNotice}>
        Unofficial grey-market premium, separate from the offer-document review. History begins with the first stored observation; earlier days are not inferred. A zero reading is shown as ₹0, not missing.
      </p>
      {history.length ? (
        <div className={styles.gmpTableWrap}>
          <table className={styles.gmpTable}>
            <thead>
              <tr>
                <th>Session day</th>
                <th>GMP</th>
                <th>Change</th>
                <th>Source quote</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {[...history].reverse().map((row) => (
                <tr key={row.id}>
                  <td>{formatIsoDate(row.day)}</td>
                  <td>{row.status === "available" ? formatRupees(row.signedGmp) : "Missing"}</td>
                  <td>{row.status === "available" ? formatChange(row.change, row.changePercent) : "—"}</td>
                  <td>
                    {row.quoteAt ? time(row.quoteAt) : "Not stated"}
                    {row.quoteDateMismatch && row.quoteDateIST ? ` · date ${formatIsoDate(row.quoteDateIST)}` : ""}
                  </td>
                  <td>
                    {row.status === "available" ? "Observed" : "Missing"}
                    {row.errorCode ? ` · ${row.errorCode}` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className={styles.gmpNotice}>No GMP observations stored for this issue yet.</p>
      )}
    </section>
  );
}


export function IpoGmpAiNote({ commentary }: { commentary: IpoGmpCommentaryView }) {
  return (
    <section className={styles.gmpAiNote} aria-label="Daily AI GMP commentary">
      <div className={styles.gmpDetailHead}>
        <h2 className={styles.detailHeading}>Daily AI GMP commentary · unofficial</h2>
        <a className={styles.gmpAttribution} href="https://www.ipoguru.in/" target="_blank" rel="noreferrer">GMP source: IPO Guru ↗</a>
      </div>
      <p className={styles.gmpAiText}>{commentary.commentary}</p>
      {commentary.uncertainties.length > 0 && (
        <ul className={styles.gmpAiList}>
          {commentary.uncertainties.map((entry, index) => <li key={`${commentary.id}:uncertainty:${index}`}>{entry}</li>)}
        </ul>
      )}
      <p className={styles.gmpAiMeta}>
        Grounded only in stored Mainboard GMP snapshots for {formatIsoDate(commentary.day)}; not the offer-document review.
        {commentary.runStatus ? ` Run status: ${commentary.runStatus}.` : ""}
        {commentary.staleCount ? ` Stale readings: ${commentary.staleCount}.` : ""}
        {commentary.quoteDateMismatchCount ? ` Quote-date mismatches: ${commentary.quoteDateMismatchCount}.` : ""}
        Generated {time(commentary.createdAt)} by {commentary.provider}/{commentary.model} ({commentary.promptVersion}) using the ordinary research allowance.
        GMP is unofficial and not investment advice.
      </p>
    </section>
  );
}
