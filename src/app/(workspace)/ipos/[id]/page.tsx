import Link from "next/link";
import { notFound } from "next/navigation";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { Header, Unavailable, time } from "@/components/dashboard/components";
import {
  getIpoIssueDetail,
  ipoIdSchema,
} from "@/lib/ipo/queries";
import {
  Citations,
  formatCount,
  formatIsoDate,
  formatMinimumInvestment,
  formatShares,
  IpoSourceStrip,
  officialLinks,
  priorityClass,
  ReviewSection,
  sourceBadgeLabel,
} from "../ipo-shared";
import styles from "../ipos.module.css";

export default async function IpoDetail({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = await searchParams;
  const rawScope = typeof query.scope === "string" ? query.scope : null;
  const scope = rawScope === "open" || rawScope === "upcoming" ? rawScope : null;
  const backHref = scope ? `/ipos?scope=${scope}` : "/ipos";
  if (!ipoIdSchema.safeParse(id).success) notFound();

  const loaded = await loadRead(() => getIpoIssueDetail(getDatabase(), id));
  if (!loaded.ok) {
    return (
      <>
        <Header title="IPO" eyebrow="" />
        <Unavailable />
      </>
    );
  }
  if (!loaded.data) notFound();

  const { issue, source } = loaded.data;
  const analysis = issue.analysis;
  const document = issue.document;
  const links = officialLinks(issue);
  const offerFacts: { label: string; value: string }[] = [
    { label: "Board", value: issue.board },
    ...(issue.exchanges.length ? [{ label: "Exchanges", value: issue.exchanges.join(" / ") }] : []),
    ...(issue.symbolNse ? [{ label: "NSE symbol", value: issue.symbolNse }] : []),
    ...(issue.symbolBse ? [{ label: "BSE symbol", value: issue.symbolBse }] : []),
    ...(issue.isin ? [{ label: "ISIN", value: issue.isin }] : []),
    ...(issue.industry ? [{ label: "Industry", value: issue.industry }] : []),
    { label: "Price band", value: issue.priceBand?.text ?? "Not stated" },
    ...(issue.issuePrice ? [{ label: "Final issue price", value: issue.issuePrice.text }] : []),
    ...(issue.faceValue !== null ? [{ label: "Face value", value: `₹${issue.faceValue.toLocaleString("en-IN")}` }] : []),
    { label: "Lot size", value: formatCount(issue.lotSize, " shares") },
    { label: "Minimum investment", value: formatMinimumInvestment(issue.minInvestment) },
    { label: "Issue size", value: formatShares(issue.sharesOffered) },
    { label: "Bidding opens (IST)", value: formatIsoDate(issue.dates.open) },
    { label: "Bidding closes (IST)", value: formatIsoDate(issue.dates.close) },
    { label: "Allotment", value: formatIsoDate(issue.dates.allotment) },
    { label: "Listing", value: formatIsoDate(issue.dates.listing) },
  ];

  const coverage = document
    ? `${document.excerptCount} bounded page excerpts${document.pageCount ? ` from a ${document.pageCount}-page document` : ""} (${document.excerptChars.toLocaleString("en-IN")} chars)`
    : null;

  return (
    <>
      <Header title={issue.name} eyebrow="" />
      <div className={styles.page}>
        <div className={styles.detailTop}>
          <Link className={styles.backLink} href={backHref}>← Back to IPOs</Link>
          <IpoSourceStrip source={source} />
        </div>

        <section className={styles.detailHero}>
          <div className={styles.cardTop}>
            <div>
              <div className={styles.scanMeta}>
                <span className={`${styles.tag} ${issue.board === "SME" ? styles.tagAmber : styles.tagGreen}`}>{issue.board}</span>
                {issue.closesToday && <span className={styles.closingToday}>Closes today</span>}
              </div>
              {issue.brand && <p className={styles.brand}>Brand: {issue.brand}</p>}
            </div>
            <span className={`${styles.priority} ${priorityClass(analysis?.reviewPriority)}`} aria-label="Review priority">
              {analysis ? analysis.priorityLabel : "Pending"}
            </span>
          </div>

          <dl className={styles.detailFacts}>
            <div>
              <dt>Bidding window (IST)</dt>
              <dd>{formatIsoDate(issue.dates.open)} – {formatIsoDate(issue.dates.close)}</dd>
            </div>
            <div>
              <dt>Price band</dt>
              <dd>{issue.priceBand?.text ?? "Not stated"}</dd>
            </div>
            <div>
              <dt>Minimum investment</dt>
              <dd>{formatMinimumInvestment(issue.minInvestment)}</dd>
            </div>
          </dl>
        </section>

        <section className={styles.detailSection}>
          <h2 className={styles.detailHeading}>Offer details</h2>
          <dl className={styles.offerGrid}>
            {offerFacts.map((fact) => (
              <div key={fact.label}>
                <dt>{fact.label}</dt>
                <dd>{fact.value}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className={styles.detailSection}>
          <h2 className={styles.detailHeading}>Official offer document</h2>
          {document ? (
            <p className={styles.docRow}>
              <a className={styles.docLink} href={document.url} target="_blank" rel="noreferrer">
                {document.kind} · {document.title} ↗
              </a>
              {document.fileUrl && document.fileUrl !== document.url && (
                <a className={styles.docSecondary} href={document.fileUrl} target="_blank" rel="noreferrer">PDF ↗</a>
              )}
            </p>
          ) : (
            <p className={styles.docMeta}>No official RHP or prospectus link was found in the cached source.</p>
          )}
          {links.length > 0 && (
            <p className={styles.docLinks}>
              {links.map((link) => <a key={link.url} className={styles.docSecondary} href={link.url} target="_blank" rel="noreferrer">{link.label}</a>)}
            </p>
          )}
        </section>

        <section className={styles.detailSection}>
          <h2 className={styles.detailHeading}>Assessment &amp; page evidence</h2>
          {analysis ? (
            <>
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
                Background review by {analysis.provider}/{analysis.model} · {time(analysis.createdAt)}.
                {coverage ? ` Evidence coverage: ${coverage}.` : ""} This is a bounded excerpt review, not a full prospectus review. Review priorities are research leads, not investment advice. Verify the original document before acting.
              </p>
            </>
          ) : (
            <div className={styles.pendingBox}>
              <span className={styles.pendingLabel}>Pending</span>
              <span>{issue.pendingReason ?? "Official document evidence or background review is pending."}</span>
              {document?.errorCode && <code className={styles.pendingCode}>{document.errorCode}</code>}
            </div>
          )}
        </section>

        <details className={styles.techDetails}>
          <summary className={styles.techSummary}>Source &amp; extraction details</summary>
          <div className={styles.techBody}>
            <dl className={styles.techList}>
              <div><dt>Cache state</dt><dd>{sourceBadgeLabel(source.state)} · updated {time(source.lastSuccessAt)}</dd></div>
              <div><dt>Source updated</dt><dd>{time(source.sourceUpdatedAt)}</dd></div>
              {source.lastAttemptAt && <div><dt>Last refresh attempt</dt><dd>{time(source.lastAttemptAt)}</dd></div>}
              {source.lastErrorCode && <div><dt>Last refresh error</dt><dd><code className={styles.pendingCode}>{source.lastErrorCode}</code></dd></div>}
              <div><dt>Upstream source status</dt><dd>{issue.sourceStatus || "Not stated"}</dd></div>
              {document ? (
                <>
                  <div><dt>Document status</dt><dd>{document.status}</dd></div>
                  {document.errorCode && <div><dt>Document error</dt><dd><code className={styles.pendingCode}>{document.errorCode}</code></dd></div>}
                  <div><dt>Pages</dt><dd>{document.pageCount === null ? "Not stated" : document.pageCount.toLocaleString("en-IN")}</dd></div>
                  <div><dt>Excerpt coverage</dt><dd>{document.excerptCount.toLocaleString("en-IN")} excerpts · {document.excerptChars.toLocaleString("en-IN")} chars{document.extractionTruncated === true ? " · selection truncated" : document.extractionTruncated === false ? " · not truncated" : ""}</dd></div>
                </>
              ) : (
                <div><dt>Document</dt><dd>No official document link in the cached source</dd></div>
              )}
            </dl>
          </div>
        </details>
      </div>
    </>
  );
}

