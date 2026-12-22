import { getDatabase } from "@/lib/db";
import { getDailyAllowance } from "@/lib/research/allowance";
import { loadRead } from "@/lib/dashboard/queries";
import { DefinitionList, Note, Panel } from "./components";
export async function AiAllowance() {
  const loaded = await loadRead(async () => {
    const db = getDatabase();
    const [research, ipo] = await Promise.all([getDailyAllowance(db), getDailyAllowance(db, undefined, "ipo")]);
    return { research, ipo };
  });
  return <Panel title="Daily AI allowance" subtitle="Shared by automatic research, manual requests, retries and fallback providers; IPO reviews use a separate reserved allowance">
    {loaded.ok ? <><DefinitionList values={{ "Day (IST)": loaded.data.research.day, "Research responses": `${loaded.data.research.success} / ${loaded.data.research.limits.assessments}`,
      "IPO review responses": `${loaded.data.ipo.success} / ${loaded.data.ipo.limits.assessments}`,
      "Reserved / in progress": loaded.data.research.pending + loaded.data.ipo.pending,
      "Research attempts": `${loaded.data.research.attempts} / ${loaded.data.research.limits.attempts}`,
      "IPO review attempts": `${loaded.data.ipo.attempts} / ${loaded.data.ipo.limits.attempts}`,
      "Failed attempts": loaded.data.research.failed + loaded.data.ipo.failed,
      "Additional requests available": loaded.data.research.remaining + loaded.data.ipo.remaining }} /></> : <Note>AI usage could not be read. Check the database and required migrations; unavailable usage never means unlimited allowance.</Note>}
    <Note>Limits reset at midnight IST. Valid responses count before final storage. Failed calls and fallback calls consume attempts. Interrupted reservations remain counted for the day. This is a request-count limit, not a currency spending limit.</Note>
  </Panel>;
}
