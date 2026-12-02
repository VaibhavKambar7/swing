// Broad discovery feeds complement company filings; they are not exhaustive
// coverage of every constituent. Search results remain third-party evidence.
export const starterNewsSources = [
  { id: "news-india-corporate", name: "India corporate events", kind: "news-search", query: 'India (earnings OR acquisition OR "order win" OR contract OR default) when:1d' },
  { id: "news-india-policy", name: "India policy and sectors", kind: "news-search", query: 'India (subsidy OR tariff OR "government policy" OR regulation) (EV OR auto OR bank OR pharma OR energy) when:1d' },
];
