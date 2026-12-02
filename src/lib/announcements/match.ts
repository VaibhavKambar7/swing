import { supportedFeedWhere } from "./coverage";
import type { PrismaClient } from "../../generated/prisma/client";

type MatchInstrument = { id: string; symbol: string; name: string; bseCode?: string | null };
export type StockMatch =
  | { status: "matched"; instrumentId: string }
  | { status: "unmatched" | "ambiguous"; instrumentId: null };

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim()
    .replace(/\s+/g, " ")
    .replace(/\bltd\b/g, "limited");
}

function withoutLegalSuffix(value: string) {
  return value.replace(/ limited$/, "");
}

export function matchAnnouncement(title: string, instruments: MatchInstrument[]): StockMatch {
  // NSE issuer headings usually use "Company - Subject". Restrict matching to
  // this heading: a company mentioned in the body is not necessarily the issuer.
  const issuer = normalize(title.replace(/^\s*NSE\s*:\s*/i, "").split(/\s+[-–—]\s+|[:|]/, 1)[0]);
  if (!issuer) return { status: "unmatched", instrumentId: null };
  const candidates = instruments.filter((instrument) => {
    const name = normalize(instrument.name);
    return issuer === normalize(instrument.symbol) || issuer === name ||
      withoutLegalSuffix(issuer) === withoutLegalSuffix(name);
  });
  const ids = [...new Set(candidates.map((candidate) => candidate.id))];
  if (ids.length === 1) return { status: "matched", instrumentId: ids[0] };
  return { status: ids.length ? "ambiguous" : "unmatched", instrumentId: null };
}

export function matchNews(title: string, instruments: MatchInstrument[]): StockMatch {
  const headline = ` ${normalize(title)} `;
  const ids = instruments.filter((instrument) => {
    const name = withoutLegalSuffix(normalize(instrument.name));
    const escaped = instrument.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return (name.length >= 6 && headline.includes(` ${name} `)) ||
      (instrument.symbol.length >= 3 && new RegExp(`(?:^|[^A-Za-z0-9&-])${escaped}(?=$|[^A-Za-z0-9&-])`).test(title));
  }).map((i) => i.id);
  const unique = [...new Set(ids)];
  // A ticker occurrence is not enough to resolve both parties in a deal (for
  // example a named subsidiary acquiring another company). Until multi-company
  // links are supported, retain these headlines for explicit review.
  const unresolvedDeal = /\b(?:acquisition|acquir(?:e[sd]?|ing)|merger|merges? with|stake in|buy(?:s|ing)? stake|takeover|loan deal|from[^.!?]*\band\b)\b/i.test(title);
  if (unique.length && unresolvedDeal) return { status: "ambiguous", instrumentId: null };
  return unique.length === 1 ? { status: "matched", instrumentId: unique[0] } : { status: unique.length ? "ambiguous" : "unmatched", instrumentId: null };
}

export async function matchStoredAnnouncements(db: PrismaClient, recheckNews = false) {
  const instruments = await db.instrument.findMany({
    where: { exchange: "NSE", kind: "equity", active: true, inUniverse: true },
    select: { id: true, symbol: true, name: true, bseCode: true },
  });
  if (!instruments.length) throw new Error("No active NSE stocks in the universe; seed or configure stocks first");
  const counts = { matched: 0, unmatched: 0, ambiguous: 0 };
  let cursor: string | undefined;
  while (true) {
    const items = await db.feedItem.findMany({
      where: { AND: [supportedFeedWhere, ...(recheckNews ? [{ source: { startsWith: "news-search:" } }] : [])], OR: [{ matchStatus: { not: "matched" } }, ...(recheckNews ? [{ source: { startsWith: "news-search:" } }] : [])], ...(cursor ? { id: { gt: cursor } } : {}) },
      orderBy: { id: "asc" }, take: 100, select: { id: true, title: true, source: true, issuerCode: true },
    });
    if (!items.length) break;
    for (const item of items) {
      const codes = item.issuerCode ? instruments.filter((i) => i.bseCode === item.issuerCode) : [];
      const match: StockMatch = item.issuerCode
        ? codes.length === 1 ? { status: "matched", instrumentId: codes[0].id } : { status: codes.length ? "ambiguous" : "unmatched", instrumentId: null }
        : item.source.startsWith("news-search:") ? matchNews(item.title, instruments) : matchAnnouncement(item.title, instruments);
      const result = await db.feedItem.updateMany({
        // A concurrent run must not overwrite an already established match.
        where: { id: item.id, ...(recheckNews && item.source.startsWith("news-search:") ? {} : { matchStatus: { not: "matched" } }) },
        data: { matchStatus: match.status, instrumentId: match.instrumentId, matchCheckedAt: new Date(),
          ...(match.status !== "matched" ? { relevanceStatus: "pending", relevanceReason: null, relevanceRuleVersion: null, relevanceCheckedAt: null } : {}),
        },
      });
      counts[match.status] += result.count;
    }
    cursor = items[items.length - 1].id;
  }
  return counts;
}
