import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../src/generated/prisma/client";
import { getIpoIssueDetail, getIpoTracker, ipoFiltersSchema } from "../src/lib/ipo/queries";

const issueId = "11111111-1111-4111-8111-111111111111";

function issueRow(overrides: Record<string, unknown> = {}) {
  return {
    id: issueId,
    sourceId: "sample-ipo",
    name: "Sample Industries",
    brand: null,
    board: "Mainboard",
    exchanges: ["NSE", "BSE"],
    symbolNse: "SAMPLE",
    symbolBse: "540000",
    isin: null,
    faceValue: 10,
    priceBand: { min: 100, max: 108, text: "₹100 – ₹108", currency: "INR" },
    issuePrice: null,
    lotSize: 100,
    minInvestment: 10800,
    sharesOffered: BigInt(2500000),
    dates: { open: "2026-12-20", close: "2026-12-23", allotment: "2026-12-24", listing: "2026-12-28" },
    openDate: new Date("2026-12-20T00:00:00.000Z"),
    closeDate: new Date("2026-12-23T00:00:00.000Z"),
    listingDate: new Date("2026-12-28T00:00:00.000Z"),
    sourceStatus: "open",
    industry: "Manufacturing",
    about: null,
    rhpUrl: null,
    drhpUrl: null,
    trackerUrl: null,
    documents: [],
    ...overrides,
  };
}

function database(options: { snapshot?: unknown; issue?: unknown } = {}) {
  const issueFind = vi.fn().mockResolvedValue(options.issue ?? null);
  const snapshotFind = vi.fn().mockResolvedValue(options.snapshot ?? null);
  return {
    issueFind,
    snapshotFind,
    db: {
      ipoIssue: { findUnique: issueFind },
      ipoSourceSnapshot: { findUnique: snapshotFind },
    } as unknown as PrismaClient,
  };
}

describe("IPO by-ID query", () => {
  it("rejects invalid IDs without querying the database", async () => {
    const { db, issueFind, snapshotFind } = database();
    expect(await getIpoIssueDetail(db, "not-a-uuid")).toBeNull();
    expect(issueFind).not.toHaveBeenCalled();
    expect(snapshotFind).not.toHaveBeenCalled();
  });

  it("returns null when a UUID does not match a stored issue", async () => {
    const { db } = database();
    expect(await getIpoIssueDetail(db, issueId)).toBeNull();
  });

  it("loads historical issues independently of open/upcoming filters and keeps source failure state", async () => {
    const at = new Date("2026-12-22T20:00:00.000Z");
    const { db } = database({
      issue: issueRow({ documents: [] }),
      snapshot: {
        lastAttemptAt: at,
        lastSuccessAt: new Date("2026-12-20T00:00:00.000Z"),
        sourceUpdatedAt: new Date("2026-12-20T00:00:00.000Z"),
        lastErrorCode: "SOURCE_FETCH_FAILED",
      },
    });
    const result = await getIpoIssueDetail(db, issueId, at);
    expect(result?.issue.status).toBe("open");
    expect(result?.issue.closesToday).toBe(true);
    expect(result?.issue.sharesOffered).toBe("2500000");
    expect(result?.source.state).toBe("stale");
    expect(result?.source.lastErrorCode).toBe("SOURCE_FETCH_FAILED");
    expect(result?.issue.pendingReason).toBe("No official RHP or prospectus link was found in the cached source.");
  });

  it("fetches a past-listing issue by ID and derives closing-today in IST", async () => {
    const istMorning = new Date("2026-12-22T20:00:00.000Z");
    const historical = database({
      issue: issueRow({
        dates: { open: "2026-12-01", close: "2026-12-05", allotment: "2026-12-08", listing: "2026-12-10" },
        openDate: new Date("2026-12-01T00:00:00.000Z"),
        closeDate: new Date("2026-12-05T00:00:00.000Z"),
        listingDate: new Date("2026-12-10T00:00:00.000Z"),
        documents: [{
          id: "22222222-2222-4222-8222-222222222222",
          url: "https://www.sebi.gov.in/doc",
          fileUrl: null,
          title: "Sample RHP",
          kind: "RHP",
          status: "pending",
          errorCode: null,
          contentVersion: null,
          pageCount: null,
          excerptCount: 0,
          excerptChars: 0,
          extractionMeta: {},
          analyses: [],
        }],
      }),
    });
    const historicalResult = await getIpoIssueDetail(historical.db, issueId, istMorning);
    expect(historicalResult?.issue.status).toBe("listed");
    expect(historicalResult?.issue.closesToday).toBe(false);
    expect(historicalResult?.issue.pendingReason).toBe("Official document fetch and extraction are pending in the worker.");

    const todayClose = database({ issue: issueRow() });
    const todayResult = await getIpoIssueDetail(todayClose.db, issueId, istMorning);
    expect(todayResult?.issue.status).toBe("open");
    expect(todayResult?.issue.closesToday).toBe(true);
  });
});
describe("IPO board and scope filters", () => {
  it("defaults to Mainboard, validates board values, and derives counts after board filtering", async () => {
    expect(ipoFiltersSchema.parse({})).toEqual({ scope: "open", board: "mainboard" });
    expect(ipoFiltersSchema.parse({ board: "sme", scope: "upcoming" })).toEqual({ scope: "upcoming", board: "sme" });
    expect(ipoFiltersSchema.safeParse({ board: "invalid" }).success).toBe(false);

    const at = new Date("2026-12-22T20:00:00Z");
    const rows = [
      issueRow({
        id: "11111111-1111-4111-8111-111111111111",
        sourceId: "main-open",
        name: "Main Open",
        board: "Mainboard",
        dates: { open: "2026-12-20", close: "2026-12-25", allotment: "2026-12-26", listing: "2026-12-30" },
        openDate: new Date("2026-12-20T00:00:00.000Z"),
        closeDate: new Date("2026-12-25T00:00:00.000Z"),
      }),
      issueRow({
        id: "22222222-2222-4222-8222-222222222222",
        sourceId: "main-upcoming",
        name: "Main Upcoming",
        board: "Mainboard",
        dates: { open: "2026-12-24", close: "2026-12-30", allotment: "2026-12-31", listing: "2027-01-05" },
        openDate: new Date("2026-12-24T00:00:00.000Z"),
        closeDate: new Date("2026-12-30T00:00:00.000Z"),
      }),
      issueRow({
        id: "33333333-3333-4333-8333-333333333333",
        sourceId: "sme-open",
        name: "SME Open",
        board: "SME",
        dates: { open: "2026-12-20", close: "2026-12-25", allotment: "2026-12-26", listing: "2026-12-30" },
        openDate: new Date("2026-12-20T00:00:00.000Z"),
        closeDate: new Date("2026-12-25T00:00:00.000Z"),
      }),
      issueRow({
        id: "44444444-4444-4444-8444-444444444444",
        sourceId: "sme-upcoming",
        name: "SME Upcoming",
        board: "SME",
        dates: { open: "2026-12-24", close: "2026-12-30", allotment: "2026-12-31", listing: "2027-01-05" },
        openDate: new Date("2026-12-24T00:00:00.000Z"),
        closeDate: new Date("2026-12-30T00:00:00.000Z"),
      }),
    ];
    const db = {
      ipoSourceSnapshot: { findUnique: vi.fn().mockResolvedValue(null) },
      ipoIssue: { findMany: vi.fn().mockResolvedValue(rows) },
    } as unknown as PrismaClient;

    const defaultView = await getIpoTracker(db, {}, at);
    expect(defaultView.filters).toEqual({ scope: "open", board: "mainboard" });
    expect(defaultView.counts).toEqual({ open: 1, upcoming: 1 });
    expect(defaultView.items.map((issue) => issue.name)).toEqual(["Main Open"]);

    const smeUpcoming = await getIpoTracker(db, { board: "sme", scope: "upcoming" }, at);
    expect(smeUpcoming.filters).toEqual({ scope: "upcoming", board: "sme" });
    expect(smeUpcoming.counts).toEqual({ open: 1, upcoming: 1 });
    expect(smeUpcoming.items.map((issue) => issue.name)).toEqual(["SME Upcoming"]);
    expect(smeUpcoming.items[0].researchDisabled).toBe(true);
    expect(smeUpcoming.items[0].analysis).toBeNull();
  });
});
