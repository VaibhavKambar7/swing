import { randomUUID } from "node:crypto";
import { submitJob } from "@/app/(workspace)/system/controls/actions";
import { SubmitButton } from "@/components/dashboard/submit-button";
import { Pagination, pageNumber } from "@/components/dashboard/pagination";
import { ResearchEvidence } from "@/components/dashboard/research-evidence";
import { MarketContextView } from "@/components/dashboard/market-context";
// import { FeedbackForm } from "@/components/dashboard/feedback-form";
import { ReadToggle } from "@/components/dashboard/read-toggle";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDatabase } from "@/lib/db";
import { getResearchDetail, loadRead } from "@/lib/dashboard/queries";
import { Badge, DefinitionList, Header, Note, Panel, time, Unavailable } from "@/components/dashboard/components";
export default async function ResearchDetail({ params, searchParams }: { params: Promise<{ kind: string; id: string }>; searchParams: Promise<{ page?: string }> }) {
  const { kind, id } = await params;
  const page = pageNumber((await searchParams).page);
  const loaded = await loadRead(() => getResearchDetail(getDatabase(), kind, id, page));
  if (!loaded.ok) return <><Header title="Research detail" description="Stored source material and its research history." /><Unavailable /></>;
  const item = loaded.data;
  if (!item) notFound();
  return <><Link className="back-link" href="/inbox">← Back to inbox</Link><Header eyebrow={`${item.symbol} · ${item.kind === "movement" ? "PRICE MOVEMENT" : item.sourceKind === "news" ? "NEWS · UNVERIFIED" : "ANNOUNCEMENT"}`} title={item.title} description="Review the original source alongside the latest stored research." />
  {item.kind === "announcement" && item.meta["Issuer matching"] !== "matched" && item.research.length > 0 && <Note>Company matching is unresolved. Stored assessments are historical and do not establish a current stock-specific assessment for this record.</Note>}
  {item.sourceKind === "news" && <Note>This is third-party reporting collected through Google News RSS. The stored headline and snippet do not establish that the full article was read or its claims verified.</Note>}
  <Panel title="Research this record"><form className="management-form" action={submitJob}><input type="hidden" name="kind" value={item.kind === "movement" ? "movements.research" : "announcements.research-item"} /><input type="hidden" name={item.kind === "movement" ? "signalId" : "feedItemId"} value={item.id} /><input type="hidden" name="requestId" value={randomUUID()} />{item.kind === "movement" && <label><input type="checkbox" name="analyze" value="yes" /> Also run AI research (uses provider quota)</label>}<label><input type="checkbox" name="confirm" value="yes" required /> {item.kind === "movement" ? "Queue evidence linking for this movement" : "Queue AI research for this record (requires an eligible matched source and uses provider quota)"}</label><SubmitButton>Queue research</SubmitButton></form></Panel>
  {page === 1 && <><ReadToggle key={`${item.id}:${item.readVersion}:${item.isRead}`} kind={item.kind} id={item.id} version={item.readVersion} isRead={item.isRead} />
  {/* <Panel title="Your feedback" subtitle="Saved for this reviewed version; it does not alter the assessment"><FeedbackForm key={`${item.id}:${item.readVersion}:${item.feedback?.useful}`} kind={item.kind} id={item.id} version={item.readVersion} feedback={item.feedback} /></Panel> */}</>}
  <div className="detail-grid"><div><Panel title="Research assessments" subtitle="Five versions per page · model output is not independently verified">{item.research.length ? item.research.map((research, index) => <article key={research.id} className="assessment"><div className="assessment-top"><Badge value={research.classification} /><span>{index === 0 && page === 1 ? "Latest assessment" : "Previous assessment"}</span></div><h3>Summary</h3><p>{research.summary}</p>{research.significance && <><h3>Potential significance</h3><p>{research.significance}</p></>}<div className="assessment-columns"><div><h3>Risks</h3>{research.risks.length ? <ul>{research.risks.map((risk, i) => <li key={i}>{risk}</li>)}</ul> : <p className="muted">No risks recorded.</p>}</div><div><h3>Uncertainties</h3>{research.uncertainties.length ? <ul>{research.uncertainties.map((risk, i) => <li key={i}>{risk}</li>)}</ul> : <p className="muted">No uncertainties recorded.</p>}</div></div><ResearchEvidence value={research.evidence} /><div className="assessment-provenance">{research.provider} / {research.model} · {research.promptVersion} · {time(research.createdAt)}</div></article>) : <div className="empty-inline"><Badge value="PENDING" /><h3>No research assessment stored</h3><p>The source remains available for review. Reading this page does not run AI.</p></div>}</Panel>
  <Pagination page={page} hasNext={item.research.length === 5} base={`/inbox/${kind}/${id}`} />
  {item.kind === "movement" && <MarketContextView value={item.marketContext} />}
  {item.sourceText && <Panel title="Original description" subtitle="Source text is displayed as text, including publisher markup"><div className="source-text">{item.sourceText}</div></Panel>}</div>
  <div><Panel title="Source evidence" subtitle="A time association does not establish a cause"><div className="evidence-list">{item.evidence.length ? item.evidence.map((source, i) => <div key={i}><span className="small-label">SOURCE {i + 1}</span><strong>{source.title}</strong>{source.url ? <a className="text-link" href={source.url} target="_blank" rel="noopener noreferrer">Open original source ↗</a> : <span className="muted">No valid source link recorded</span>}</div>) : <p className="empty-inline">No announcement evidence linked. A catalyst has not been established.</p>}</div></Panel><Panel title="Record context"><DefinitionList values={item.meta} /></Panel><Panel title="Timeline"><DefinitionList values={Object.fromEntries(Object.entries(item.facts).map(([key, at]) => [key, time(at)]))} /></Panel></div></div><Note>These are research priorities, not buy/sell instructions. Retained source links and timestamps make the assessment reviewable.</Note></>;
}
