import { describe, expect, it } from "vitest";
import {
  evaluateAlertPriority,
  normalizeBusinessText,
  priorityReason,
  TOP_PRIORITY_REASONS,
  TOP_PRIORITY_LOOKBACK_DAYS,
} from "../src/lib/dashboard/alert-priority";

const at = new Date("2026-11-05T12:00:00Z");
const recent = new Date("2026-11-05T06:00:00Z");
const contractDescription = "Example Limited has secured a confirmed contract worth Rs 240 crore from NTPC. The contract represents 12% of FY26 consolidated revenue and is to be executed over 18 months.";
const growthDescription = "Example Limited reported unaudited financial results for the quarter ended September 30, 2026. Operating profit grew 35% to Rs 210 crore. Operating margin expanded from 12% to 15%. Operating cash flow improved to Rs 250 crore from Rs 180 crore.";

describe("Alerts Top priority rules", () => {
  it("promotes a recent official contract only with confirmation, relative significance and delivery context", () => {
    const result = evaluateAlertPriority({
      kind: "announcement",
      source: "nse-announcements-rss",
      title: "Example Limited",
      description: `<b>${contractDescription}</b> The order value is &#8377;240 crore.`,
      publishedAt: recent,
    }, at);
    expect(result).toEqual({
      priority: "top",
      category: "material_contract",
      reason: TOP_PRIORITY_REASONS.material_contract,
    });
    expect(priorityReason(result.category)).toBe(result.reason);
  });

  it("promotes only documented operations-led growth with margin and cash-flow evidence", () => {
    expect(evaluateAlertPriority({
      kind: "announcement",
      source: "nse-announcements-rss",
      title: "Example Limited - Financial Results",
      description: growthDescription,
      publishedAt: recent,
    }, at)).toEqual({
      priority: "top",
      category: "operations_growth",
      reason: TOP_PRIORITY_REASONS.operations_growth,
    });
  });

  it("fails closed for a contract headline without materiality or delivery details", () => {
    const cases = [
      "Example Limited has secured a confirmed contract worth Rs 240 crore from NTPC.",
      "Example Limited has secured a confirmed contract representing 12% of FY26 revenue.",
      "Example Limited has secured a confirmed contract to be executed over 18 months.",
      "Example Limited has entered into a non-binding memorandum of understanding for a proposed contract representing 12% of revenue to be executed over 18 months.",
    ];
    for (const description of cases) {
      expect(evaluateAlertPriority({ kind: "announcement", source: "nse-announcements-rss", title: "Example Limited", description, publishedAt: recent }, at).priority).toBe("standard");
    }
    expect(evaluateAlertPriority({ kind: "announcement", source: "nse-announcements-rss", title: "Example Limited has secured a confirmed contract", description: null, publishedAt: recent }, at).priority).toBe("standard");
  });

  it("rejects one-off gains, missing margin or cash-flow proof, and incomplete results", () => {
    const cases = [
      `${growthDescription} The quarter included an exceptional one-time gain on sale.`,
      "Unaudited financial results. Operating profit grew 35% to Rs 210 crore. Operating cash flow improved to Rs 250 crore from Rs 180 crore.",
      "Unaudited financial results. Operating profit grew 35% to Rs 210 crore. Operating margin expanded from 12% to 15%.",
      "Unaudited financial results. Operating margin expanded from 12% to 15%. Operating cash flow improved to Rs 250 crore from Rs 180 crore.",
      "Unaudited financial results. Operating profit grew 35% to Rs 210 crore. Operating margin expanded from 12% to 15%. Operating cash flow improved to Rs 250 crore from Rs 180 crore. Other income drove the growth.",
    ];
    for (const description of cases) {
      expect(evaluateAlertPriority({ kind: "announcement", source: "nse-announcements-rss", title: "Example Limited", description, publishedAt: recent }, at).priority).toBe("standard");
    }
  });

  it("never promotes news, price movements, briefings, stale or future filings, or missing dates", () => {
    const base = { kind: "announcement" as const, source: "nse-announcements-rss", title: "Example Limited", description: contractDescription };
    expect(evaluateAlertPriority({ ...base, source: "news-search:google", publishedAt: recent }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, kind: "movement", publishedAt: recent }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, kind: "briefing", publishedAt: recent }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, publishedAt: null }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, publishedAt: new Date(at.getTime() + 1) }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, publishedAt: new Date(at.getTime() - (TOP_PRIORITY_LOOKBACK_DAYS * 86400000) - 1) }, at).priority).toBe("standard");
    expect(evaluateAlertPriority({ ...base, publishedAt: new Date(at.getTime() - TOP_PRIORITY_LOOKBACK_DAYS * 86400000) }, at).priority).toBe("top");
  });

  it("normalizes entities and tags without using AI text", () => {
    expect(normalizeBusinessText("<b>Example</b>&nbsp;&#8377;240&amp;")).toBe("example ₹240&");
  });
});
