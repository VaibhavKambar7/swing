// Deterministic screening decides when to spend AI allowance, not whether to buy.
// Headlines without a recognized event remain visible for manual review.
const eventPattern = /\b(?:earnings|results?|revenue|profits?|loss(?:es)?|guidance|acquisition|merger|demerger|buyback|dividend|fundrais(?:e|ing)|raises?|orders?|contracts?|wins?|defaults?|fraud|insolvency|bankruptcy|downgrade|upgrade|penalt(?:y|ies)|litigation|recall|shutdown|resigns?|resignation|subsid(?:y|ies)|tariffs?|policy|regulator|regulatory|approval|ban|sanctions?|tax|dut(?:y|ies))\b/i;
export function qualifyNews(title: string) {
  const normalized = title.normalize("NFKC").replace(/<[^>]*>/g, " ");
  if (/\b(?:apprentice|recruitment|merit list|admit card|exam results?|vacancies)\b/i.test(normalized) &&
      !/\b(?:earnings|revenue|profit|guidance|acquisition|fraud|default)\b/i.test(normalized)) {
    return { status: "routine" as const, reason: "NON_INVESTMENT_NEWS" };
  }
  if (eventPattern.test(normalized)) return { status: "keep" as const, reason: "POTENTIAL_NEWS_EVENT_UNVERIFIED" };
  return { status: "review" as const, reason: "NEWS_REQUIRES_MANUAL_REVIEW" };
}
