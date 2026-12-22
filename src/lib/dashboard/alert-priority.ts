// Conservative, evidence-first Top priority rules. Only recent official
// exchange filings can qualify; AI summaries, news, price and movements never
// promote an alert. Missing or ambiguous inputs fail closed.
export const TOP_PRIORITY_LOOKBACK_DAYS = 7;
export const TOP_PRIORITY_OFFICIAL_SOURCES = ["nse-announcements-rss", "bse-announcements"] as const;

export type TopPriorityCategory = "material_contract" | "operations_growth";
export type AlertPriorityAssessment = {
  priority: "top" | "standard";
  category: TopPriorityCategory | null;
  reason: string | null;
};

export type AlertPriorityInput = {
  kind: "announcement" | "movement" | "briefing";
  source?: string | null;
  title: string;
  description?: string | null;
  publishedAt?: Date | string | null;
};

export const TOP_PRIORITY_REASONS: Record<TopPriorityCategory, string> = {
  material_contract:
    "Recent official filing documents a confirmed material contract with explicit relative significance and delivery context.",
  operations_growth:
    "Recent official results document operations-led profit growth with improving operating margin and operating cash flow.",
};

export function priorityReason(category: TopPriorityCategory | null): string | null {
  return category ? TOP_PRIORITY_REASONS[category] : null;
}

const CONTRACT_CONFIRMED = /\b(?:awarded|awards?|secured?|secures?|received?|receives?|bagged?|bags?|won|wins?|entered\s+into|executed|signed)\b[^.!?]{0,120}\b(?:contract|purchase\s+order|work\s+order|order)\b|\b(?:contract|purchase\s+order|work\s+order|order)\b[^.!?]{0,120}\b(?:awarded|awards?|secured?|secures?|received?|receives?|bagged?|bags?|won|wins?|entered\s+into|executed|signed)\b/i;
const CONTRACT_UNCERTAIN = /\b(?:letter\s+of\s+intent|intent\s+letter|memorandum\s+of\s+understanding|mou|non[- ]?binding|expression\s+of\s+interest|proposed\s+(?:contract|order)|tender\s+(?:submitted|bid)|bid\s+submitted|under\s+negotiation)\b/i;
// Require the filing to quantify the contract itself against annual financials.
const CONTRACT_RELATIVE = /\b(?:contract|order)\s+(?:value\s+)?(?:represents?|equals?|is\s+equivalent\s+to)\s+(?:about\s+|approximately\s+)?[1-9][0-9]+(?:\.\d+)?\s*(?:%|percent\b|per\s+cent\b)\s+of\s+(?:the\s+company['’]s\s+)?(?:(?:fy\s*\d{2,4}|annual|last\s+(?:fiscal|financial)\s+year['’]s)\s+)(?:(?:consolidated|standalone)\s+)?(?:revenue|turnover)\b/i;
const CONTRACT_DELIVERY = /\b(?:deliver(?:y|ed|ies|ing)?|execut(?:e|es|ed|ing|ion)|complet(?:e|es|ed|ing|ion)|commission(?:ed|ing|s)?|suppl(?:y|ies|ied|ying)|hand(?:ed|ing)?\s+over|operationali[sz](?:e|ed|ation))\b[^.!?]{0,140}\b(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|eighteen|twenty[- ]?four)\s*(?:calendar\s+)?(?:days?|weeks?|months?|years?)\b|\b(?:deliver(?:y|ed|ies|ing)?|execut(?:e|es|ed|ing|ion)|complet(?:e|es|ed|ing|ion)|commission(?:ed|ing|s)?|suppl(?:y|ies|ied|ying)|hand(?:ed|ing)?\s+over|operationali[sz](?:e|ed|ation))\b[^.!?]{0,140}\b(?:by|before|until|during|through|within|over|from|in|starting|commencing)\b[^.!?]{0,70}\b(?:(?:19|20)\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,4}|q[1-4]\s*(?:fy\s*)?\d{2,4}|h[12]\s*(?:fy\s*)?\d{2,4}|fy\s*\d{2,4})\b/i;
const RESULTS_CONTEXT = /\b(?:financial\s+results?|results?\s+for\s+(?:the\s+)?(?:quarter|half|year|period)|unaudited\s+financial\s+results?|audited\s+financial\s+results?|quarter(?:ly)?\s+(?:and\s+half\s+year\s+)?results?|consolidated\s+(?:financial\s+)?results?|standalone\s+(?:financial\s+)?results?|earnings)\b/i;
const OPERATING_PROFIT_GROWTH = /\b(?:operating\s+profit|profit\s+from\s+operations|operating\s+income|ebitda|ebit|pbit)\b[^.!?]{0,100}\b(?:grew|growth|grows?|increased?|increases?|rose|rises?|up|jump(?:ed|s)?|expanded?|higher|improved?)\b[^.!?]{0,90}(?:\d+(?:\.\d+)?\s*(?:%(?![a-z0-9])|\bpercent\b|\bper\s+cent\b|x\b)|\bfrom\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?[^.!?]{0,50}\bto\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?)|\b(?:grew|growth|increased?|rose|up|jump(?:ed|s)?|expanded?|higher|improved?)\b[^.!?]{0,60}\b(?:operating\s+profit|profit\s+from\s+operations|operating\s+income|ebitda|ebit|pbit)\b[^.!?]{0,90}(?:\d+(?:\.\d+)?\s*(?:%(?![a-z0-9])|\bpercent\b|\bper\s+cent\b|x\b)|\bfrom\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?[^.!?]{0,50}\bto\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?)/i;
const MARGIN_IMPROVEMENT = /\b(?:operating|ebitda|ebit|pbit)\s+margin[s]?\b[^.!?]{0,80}\b(?:improved?|expanded?|rose|rises?|increased?|widened?|up|higher)\b[^.!?]{0,90}(?:(?:by\s+)?\d+(?:\.\d+)?\s*(?:bps|basis\s+points?|percentage\s+points?|ppt)\b|\bfrom\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%[^.!?]{0,30}\bto\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%|\bto\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%[^.!?]{0,40}\bfrom\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%|\d+(?:\.\d+)?\s*%[^.!?]{0,50}\b(?:vs\.?|versus|compared\s+(?:with|to)|against)\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%)|\b(?:operating|ebitda|ebit|pbit)\s+margin[s]?\b[^.!?]{0,80}\d+(?:\.\d+)?\s*%[^.!?]{0,60}\b(?:up|improved?|expanded?|higher|rose|increased?)\b[^.!?]{0,40}\b(?:from|vs\.?|versus|compared\s+(?:with|to))\b[^.!?]{0,30}\d+(?:\.\d+)?\s*%/i;
const CASH_FLOW_IMPROVEMENT = /\b(?:operating\s+cash\s+flow|cash\s+flow\s+from\s+operat(?:ing|ions)|net\s+cash\s+(?:generated\s+)?from\s+operating\s+activities)\b[^.!?]{0,100}\b(?:improved?|increased?|rose|grew|grows?|higher|turned\s+positive|positive\s+at|up)\b[^.!?]{0,90}(?:\d+(?:\.\d+)?\s*(?:%(?![a-z0-9])|\bpercent\b|\bper\s+cent\b|x\b)|\bfrom\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?[^.!?]{0,50}\bto\b[^.!?]{0,25}\d[\d,]*(?:\.\d+)?|\b(?:rs\.?|inr)\b[^.!?]{0,15}\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:crore|cr|million|mn|billion|bn)\b)/i;
const ONE_OFF_GAIN = /\b(?:exceptional|one[- ]?time|one[- ]?off|non[- ]?recurring|gain\s+on\s+sale|fair\s+value\s+gain|impairment\s+reversal|write[- ]?back|other\s+income|deferred\s+tax)\b/i;

export const PRIORITY_PATTERN_SOURCES = {
  contractConfirmed: CONTRACT_CONFIRMED.source,
  contractUncertain: CONTRACT_UNCERTAIN.source,
  contractRelative: CONTRACT_RELATIVE.source,
  contractDelivery: CONTRACT_DELIVERY.source,
  resultsContext: RESULTS_CONTEXT.source,
  operatingProfitGrowth: OPERATING_PROFIT_GROWTH.source,
  marginImprovement: MARGIN_IMPROVEMENT.source,
  cashFlowImprovement: CASH_FLOW_IMPROVEMENT.source,
  oneOffGain: ONE_OFF_GAIN.source,
} as const;

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const point = Number(code);
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_match, code: string) => {
      const point = Number.parseInt(code, 16);
      return Number.isInteger(point) && point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : " ";
    })
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

export function normalizeBusinessText(value: unknown): string {
  if (typeof value !== "string") return "";
  return decodeEntities(value)
    .normalize("NFKC")
    .replace(/<[^>]*>/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function withinRecencyWindow(publishedAt: AlertPriorityInput["publishedAt"], at: Date): boolean {
  if (!publishedAt || !Number.isFinite(at.getTime())) return false;
  const published = publishedAt instanceof Date ? publishedAt : new Date(publishedAt);
  if (!Number.isFinite(published.getTime())) return false;
  const age = at.getTime() - published.getTime();
  return age >= 0 && age <= TOP_PRIORITY_LOOKBACK_DAYS * 86400000;
}

export function evaluateAlertPriority(input: AlertPriorityInput, at = new Date()): AlertPriorityAssessment {
  const standard: AlertPriorityAssessment = { priority: "standard", category: null, reason: null };
  if (input.kind !== "announcement") return standard;
  if (!input.source || !(TOP_PRIORITY_OFFICIAL_SOURCES as readonly string[]).includes(input.source)) return standard;
  if (!withinRecencyWindow(input.publishedAt, at)) return standard;

  const description = normalizeBusinessText(input.description);
  if (!description) return standard;
  const title = normalizeBusinessText(input.title);

  if (
    CONTRACT_CONFIRMED.test(description) &&
    !CONTRACT_UNCERTAIN.test(description) &&
    CONTRACT_RELATIVE.test(description) &&
    CONTRACT_DELIVERY.test(description)
  ) {
    return { priority: "top", category: "material_contract", reason: TOP_PRIORITY_REASONS.material_contract };
  }

  const context = `${title} ${description}`.trim();
  if (
    RESULTS_CONTEXT.test(context) &&
    OPERATING_PROFIT_GROWTH.test(description) &&
    MARGIN_IMPROVEMENT.test(description) &&
    CASH_FLOW_IMPROVEMENT.test(description) &&
    !ONE_OFF_GAIN.test(description)
  ) {
    return { priority: "top", category: "operations_growth", reason: TOP_PRIORITY_REASONS.operations_growth };
  }

  return standard;
}
