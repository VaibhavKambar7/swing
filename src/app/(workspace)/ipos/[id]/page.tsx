import { Fragment } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDatabase } from "@/lib/db";
import { loadRead } from "@/lib/dashboard/queries";
import { Header, Unavailable, time } from "@/components/dashboard/components";
import {
  getIpoIssueDetail,
  ipoIdSchema,
} from "@/lib/ipo/queries";
import { getIpoGmpHistory, getIpoGmpStatus } from "@/lib/ipo/gmp-queries";
import {
  Citations,
  extractionCoverageLabel,
  formatBytes,
  formatCount,
  formatIsoDate,
  formatMinimumInvestment,
  formatShares,
  ipoGuruAttribution,
  ipoIssueVerification,
  ipoResearchPaused,
  IpoSourceStrip,
  isIpoGuruOnly,
  officialLinks,
  priorityClass,
  ReviewSection,
  sourceHealth,
  sourceStateLabel,
} from "../ipo-shared";
import { IpoGmpDetail } from "../ipo-gmp";
import { IpoFollowButton } from "../ipo-reminders";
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
  const rawBoard = typeof query.board === "string" ? query.board : null;
  const board = rawBoard === "mainboard" || rawBoard === "sme" ? rawBoard : null;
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
  const researchPaused = ipoResearchPaused();
  const backAnchor = issue.status === "open" ? "#open" : issue.status === "upcoming" ? "#upcoming" : "";
  const backHref = `/ipos${board ? `?board=${board}` : ""}${backAnchor}`;
  const gmpData = issue.board === "Mainboard"
    ? await loadRead(async () => {
      const [history, status] = await Promise.all([
        getIpoGmpHistory(getDatabase(), issue.id),
        getIpoGmpStatus(getDatabase()),
      ]);
      return { history, status };
    })
    : null;
  const analysis = issue.analysis;
  const document = issue.document;
  const links = officialLinks(issue);
  const guruOnly = isIpoGuruOnly(issue);
  const guruAttribution = ipoGuruAttribution(source);
  const verification = ipoIssueVerification(issue);
  const offerFacts: { label: string; value: string }[] = [
    { label: "Board", value: issue.board },
    ...(issue.exchanges.length
      ? [{ label: "Exchanges", value: issue.exchanges.join(" / ") }]
      : guruOnly ? [{ label: "Exchanges", value: "Not provided by IPO Guru" }] : []),
    ...(issue.symbolNse ? [{ label: "NSE symbol", value: issue.symbolNse }] : []),
    ...(issue.symbolBse ? [{ label: "BSE symbol", value: issue.symbolBse }] : []),
    ...(issue.isin ? [{ label: "ISIN", value: issue.isin }] : []),
    ...(issue.industry ? [{ label: "Industry", value: issue.industry }] : []),
    { label: "Price band", value: issue.priceBand?.text ?? "Not stated" },
    ...(issue.issuePrice ? [{ label: "Final issue price", value: issue.issuePrice.text }] : []),
    ...(issue.faceValue !== null ? [{ label: "Face value", value: `₹${issue.faceValue.toLocaleString("en-IN")}` }] : []),
    { label: "Lot size", value: formatCount(issue.lotSize, " shares") },
    { label: "Min. investment (as stated)", value: formatMinimumInvestment(issue.minInvestment) },
    { label: "Issue size", value: formatShares(issue.sharesOffered) },
    { label: "Bidding opens (IST)", value: formatIsoDate(issue.dates.open) },
    { label: "Bidding closes (IST)", value: formatIsoDate(issue.dates.close) },
    { label: "Allotment", value: formatIsoDate(issue.dates.allotment) },
    { label: "Listing", value: formatIsoDate(issue.dates.listing) },
  ];


  return (
    <>
      <Header title={issue.name} eyebrow="" />
      <div className={styles.page}>
        <div className={styles.detailTop}>
          <Link className={styles.backLink} href={backHref}>← Back to IPOs</Link>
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
            {issue.researchDisabled ? (
              <span className={`${styles.priority} ${styles.priorityPending}`} aria-label="Research status">
                SME · Info only
              </span>
            ) : (
              <span
                className={`${styles.priority} ${analysis ? priorityClass(analysis.reviewPriority) : researchPaused ? styles.priorityLow : styles.priorityPending}`}
                aria-label={analysis ? "Review priority" : "Research status"}
              >
                {analysis ? analysis.priorityLabel : researchPaused ? "Research paused" : "Pending"}
              </span>
            )}
          </div>

          <div className={styles.followSlot}>
            <IpoFollowButton issueId={issue.id} />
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
              <dt>Lot size</dt>
              <dd>{formatCount(issue.lotSize, " shares")}</dd>
            </div>
            <div>
              <dt>Min. investment (as stated)</dt>
              <dd>{formatMinimumInvestment(issue.minInvestment)}</dd>
            </div>
          </dl>

          {(verification.flags.length > 0 || guruOnly) && (
            <div className={styles.verifyNotice}>
              <div className={styles.verifyFlags} aria-label="Source verification">
                {verification.flags.map((flag) => <span key={flag} className={styles.verifyFlag}>{flag}</span>)}
                {guruOnly && <span className={`${styles.verifyFlag} ${styles.verifyFlagInfo}`}>IPO Guru only</span>}
              </div>
              {verification.details.map((detail) => (
                <p key={detail} className={styles.verifyDetail}>{detail}</p>
              ))}
              {guruOnly && (
                <p className={styles.verifyDetail}>
                  Only IPO Guru lists this issue; its calendar data does not include exchanges or official RHP/DRHP offer documents.{" "}
                  <a className={styles.inlineAttribution} href={guruAttribution.href} target="_blank" rel="noreferrer">
                    {guruAttribution.text} ↗
                  </a>
                </p>
              )}
            </div>
          )}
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
            <p className={styles.docMeta}>
              {guruOnly
                ? "IPO Guru calendar data does not include official RHP or DRHP links."
                : "No official RHP or prospectus link was found in the cached source."}
            </p>
          )}
          {links.length > 0 && (
            <p className={styles.docLinks}>
              {links.map((link) => <a key={link.url} className={styles.docSecondary} href={link.url} target="_blank" rel="noreferrer">{link.label}</a>)}
            </p>
          )}
        </section>

        <section className={styles.detailSection}>
          <h2 className={styles.detailHeading}>Assessment &amp; page evidence</h2>
          {issue.researchDisabled ? (
            <div className={styles.pendingBox}>
              <span className={styles.pendingLabel}>SME · Info only</span>
              <span>SME IPO is shown for information only. AI research, investment priority and GMP are disabled for SME issues; offer facts are shown.</span>
            </div>
          ) : analysis ? (
            <>
              {!analysis.fullDocument && (
                <div className={styles.pendingBox}>
                  <span className={styles.pendingLabel}>Legacy excerpt-only review</span>
                  <span>{analysis.coverageLabel}. {issue.pendingReason ?? "A full-document PDF review is pending."}</span>
                </div>
              )}
              <ReviewSection label="Summary" section={analysis.summary} />
              <div className={styles.sectionGrid}>
                <ReviewSection label="Performance &amp; financials · revenue, profit, cash flow, debt" section={analysis.performance} />
                <ReviewSection label="Use of proceeds" section={analysis.useOfProceeds} />
                <ReviewSection label="Valuation (where disclosed)" section={analysis.valuation} />
              </div>
              {analysis.financialMetrics.length > 0 && (
                <div className={styles.section}>
                  <span className={styles.sectionLabel}>Disclosed financials</span>
                  <dl className={styles.offerGrid}>
                    {analysis.financialMetrics.map((metric, index) => (
                      <div key={`${analysis.id}:metric:${index}`}>
                        <dt>{metric.label} · {metric.period}</dt>
                        <dd>{metric.value}<Citations citations={metric.citations} /></dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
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
                {analysis.fullDocument ? "Full-document review" : "Legacy excerpt-only review"} by {analysis.provider}/{analysis.model} · {time(analysis.createdAt)}.
                {" "}{analysis.coverageLabel}. Review priorities are research leads, not investment advice. Verify the original document before acting.
              </p>
            </>
          ) : researchPaused ? (
            <div className={styles.pendingBox}>
              <span className={styles.pendingLabel}>Research paused</span>
              <span>Background research is paused on this server; no review is stored for this issue yet.</span>
              {(document?.reviewErrorCode ?? document?.errorCode) && (
                <code className={styles.pendingCode}>{document.reviewErrorCode ?? document.errorCode}</code>
              )}
            </div>
          ) : (
            <div className={styles.pendingBox}>
              <span className={styles.pendingLabel}>Pending</span>
              <span>{issue.pendingReason ?? "Official document evidence or background review is pending."}</span>
              {(document?.reviewErrorCode ?? document?.errorCode) && (
                <code className={styles.pendingCode}>{document.reviewErrorCode ?? document.errorCode}</code>
              )}
            </div>
          )}
        </section>

        {gmpData?.ok && <IpoGmpDetail history={gmpData.data.history} status={gmpData.data.status} />}

        <details className={styles.techDetails}>
          <summary className={styles.techSummary}>Source &amp; extraction details</summary>
          <div className={styles.techBody}>
            <dl className={styles.techList}>
              {source.sources.map((entry) => (
                <Fragment key={entry.id}>
                  <div>
                    <dt>{entry.label} cache state</dt>
                    <dd>
                      {sourceStateLabel(sourceHealth(entry))}
                      {entry.lastSuccessAt ? ` · updated ${time(entry.lastSuccessAt)}` : ""}
                    </dd>
                  </div>
                  <div><dt>{entry.label} source updated</dt><dd>{time(entry.sourceUpdatedAt)}</dd></div>
                  {entry.lastAttemptAt && <div><dt>{entry.label} last refresh attempt</dt><dd>{time(entry.lastAttemptAt)}</dd></div>}
                  {entry.lastErrorCode && <div><dt>{entry.label} last refresh error</dt><dd><code className={styles.pendingCode}>{entry.lastErrorCode}</code></dd></div>}
                </Fragment>
              ))}
              <div><dt>Upstream source status</dt><dd>{issue.sourceStatus || "Not stated"}</dd></div>
              {document ? (
                <>
                  <div><dt>Document status</dt><dd>{document.status}</dd></div>
                  {document.errorCode && <div><dt>Document error</dt><dd><code className={styles.pendingCode}>{document.errorCode}</code></dd></div>}
                  {document.reviewErrorCode && <div><dt>Review error</dt><dd><code className={styles.pendingCode}>{document.reviewErrorCode}</code></dd></div>}
                  <div><dt>Pages</dt><dd>{document.pageCount === null ? "Not stated" : document.pageCount.toLocaleString("en-IN")}</dd></div>
                  <div><dt>Full PDF storage</dt><dd>{document.fullPdfStored ? `Stored · ${formatBytes(document.pdfByteSize)}` : "Not stored yet"}</dd></div>
                  <div><dt>Document coverage</dt><dd>{extractionCoverageLabel(document)}{document.extractionTruncated === true ? " · legacy selection truncated" : ""}</dd></div>
                  {analysis && <div><dt>Review input mode</dt><dd>{analysis.inputMode === "full_pdf" ? "Full PDF (native)" : "Legacy excerpts"}</dd></div>}
                </>
              ) : (
                <div><dt>Document</dt><dd>No official document link in the cached source</dd></div>
              )}
            </dl>
          </div>
        </details>

        <IpoSourceStrip source={source} />
      </div>
    </>
  );
}

