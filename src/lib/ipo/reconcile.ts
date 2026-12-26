import { Prisma, type PrismaClient } from "../../generated/prisma/client";
import { canonicalCompanyName } from "./gmp";
import type { IpoDateFields, IpoDocumentCandidate } from "./schema";
import { deriveIpoStatus } from "./status";

export const IPO_RAHUL_SOURCE_LABEL = "rahulgokhale.in";
export const IPO_GURU_CALENDAR_SOURCE_ID = "ipoguru-calendar-v1";
export const IPO_GURU_CALENDAR_SOURCE_LABEL = "IPO Guru";
export const IPO_GURU_CALENDAR_URL = "https://www.ipoguru.in/api/v2/ipos";
export const IPO_GURU_CALENDAR_DOCS_URL = "https://www.ipoguru.in/ipo-data-developer-api";
export const IPO_GURU_CALENDAR_ATTRIBUTION_URL = "https://www.ipoguru.in/";
export const IPO_GURU_CALENDAR_ATTRIBUTION_TEXT = "Data by IPO Guru";

export type IpoSourceFields = {
  name: string;
  brand: string | null;
  board: "Mainboard" | "SME";
  exchanges: ("NSE" | "BSE")[];
  symbolNse: string | null;
  symbolBse: string | null;
  isin: string | null;
  faceValue: number | null;
  priceBand: { min: number; max: number; text: string; currency: string } | null;
  issuePrice: { min: number; max: number; text: string; currency: string } | null;
  lotSize: number | null;
  minInvestment: number | null;
  sharesOffered: number | null;
  dates: IpoDateFields;
  openDate: Date;
  closeDate: Date;
  allotmentDate: Date | null;
  listingDate: Date | null;
  sourceStatus: string;
  industry: string | null;
  about: string | null;
  rhpUrl: string | null;
  drhpUrl: string | null;
  trackerUrl: string | null;
};

export type IpoSourceObservation = {
  source: string;
  sourceId: string;
  createSourceId: string;
  fields: IpoSourceFields;
  documentCandidates?: IpoDocumentCandidate[];
};

export function observationFromNormalized(
  source: string,
  issue: Omit<IpoSourceFields, "exchanges"> & { sourceId: string; exchanges: ("NSE" | "BSE")[]; documentCandidates: IpoDocumentCandidate[] },
  createSourceId = issue.sourceId,
): IpoSourceObservation {
  const { sourceId, documentCandidates, ...fields } = issue;
  return { source, sourceId, createSourceId, fields, documentCandidates };
}

type ObservedJson = {
  name: string | null;
  board: string | null;
  openDate: string | null;
  closeDate: string | null;
  priceMin: number | null;
  priceMax: number | null;
};

type LinkLike = {
  source: string;
  status: string;
  observed: unknown;
};

export type ReconciliationComputed = {
  status: "confirmed" | "single_source" | "conflict" | "missing";
  reason: string | null;
  missingSources: string[];
  conflictFields: string[];
};

function isoDay(value: Date | string): string {
  return typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

function readObserved(value: unknown): ObservedJson {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { name: null, board: null, openDate: null, closeDate: null, priceMin: null, priceMax: null };
  }
  const record = value as Record<string, unknown>;
  const text = (key: string) => typeof record[key] === "string" && record[key].trim() ? record[key] as string : null;
  const number = (key: string) => typeof record[key] === "number" && Number.isFinite(record[key]) ? record[key] as number : null;
  return {
    name: text("name"),
    board: text("board"),
    openDate: text("openDate"),
    closeDate: text("closeDate"),
    priceMin: number("priceMin"),
    priceMax: number("priceMax"),
  };
}

function observedFromFields(fields: IpoSourceFields): ObservedJson {
  return {
    name: fields.name,
    board: fields.board,
    openDate: isoDay(fields.openDate),
    closeDate: isoDay(fields.closeDate),
    priceMin: fields.priceBand?.min ?? null,
    priceMax: fields.priceBand?.max ?? null,
  };
}

function priceRange(value: unknown): { min: number; max: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const min = record.min;
  const max = record.max;
  if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (min < 0 || max < min) return null;
  return { min, max };
}

function priceTokensEqual(a: { min: number | null; max: number | null }, b: { min: number | null; max: number | null }): boolean {
  if (a.min === null || a.max === null || b.min === null || b.max === null) return false;
  return Math.abs(a.min - b.min) < 1e-6 && Math.abs(a.max - b.max) < 1e-6;
}

function conflictReason(fields: string[]): string {
  const parts = new Set<string>();
  for (const field of fields) {
    if (field === "openDate" || field === "closeDate") parts.add("DATES");
    else if (field === "priceBand") parts.add("PRICE");
    else if (field === "board") parts.add("BOARD");
    else if (field === "name") parts.add("NAME");
  }
  return `${[...parts].join("_")}_CONFLICT`;
}

export function computeReconciliation(links: LinkLike[]): ReconciliationComputed {
  if (!links.length) return { status: "single_source", reason: null, missingSources: [], conflictFields: [] };
  const present = links.filter((link) => link.status === "present");
  const missingSources = [...new Set(links.filter((link) => link.status === "missing").map((link) => link.source))].sort();
  if (!present.length) {
    return { status: "missing", reason: "MISSING_FROM_SOURCES", missingSources, conflictFields: [] };
  }

  const observed = present.map((link) => readObserved(link.observed));
  const distinct = (values: (string | null)[]) => new Set(values.filter((value): value is string => value !== null && value !== ""));
  const conflictFields: string[] = [];
  if (distinct(observed.map((row) => row.board)).size > 1) conflictFields.push("board");
  if (distinct(observed.map((row) => row.name ? canonicalCompanyName(row.name) : null)).size > 1) conflictFields.push("name");
  if (distinct(observed.map((row) => row.openDate)).size > 1) conflictFields.push("openDate");
  if (distinct(observed.map((row) => row.closeDate)).size > 1) conflictFields.push("closeDate");
  const priceTokens = new Set(observed
    .filter((row) => row.priceMin !== null && row.priceMax !== null)
    .map((row) => `${row.priceMin}:${row.priceMax}`));
  if (priceTokens.size > 1) conflictFields.push("priceBand");

  if (conflictFields.length) {
    return { status: "conflict", reason: conflictReason(conflictFields), missingSources, conflictFields };
  }
  if (present.length >= 2) {
    return { status: "confirmed", reason: "SOURCES_AGREE", missingSources, conflictFields };
  }
  const source = present[0].source;
  const reason = missingSources.length > 0
    ? "SOURCE_MISSING"
    : source === IPO_GURU_CALENDAR_SOURCE_ID
      ? "ONLY_IPO_GURU"
      : "ONLY_RAHULGOKHALE";
  return { status: "single_source", reason, missingSources, conflictFields };
}

function jsonOrDbNull(value: unknown) {
  return value === null || value === undefined ? Prisma.DbNull : value as Prisma.InputJsonValue;
}

function issueFieldsData(fields: IpoSourceFields) {
  return {
    name: fields.name,
    brand: fields.brand,
    board: fields.board,
    exchanges: fields.exchanges as Prisma.InputJsonValue,
    symbolNse: fields.symbolNse,
    symbolBse: fields.symbolBse,
    isin: fields.isin,
    faceValue: fields.faceValue,
    priceBand: jsonOrDbNull(fields.priceBand),
    issuePrice: jsonOrDbNull(fields.issuePrice),
    lotSize: fields.lotSize,
    minInvestment: fields.minInvestment,
    sharesOffered: fields.sharesOffered === null ? null : BigInt(fields.sharesOffered),
    dates: fields.dates as Prisma.InputJsonValue,
    openDate: fields.openDate,
    closeDate: fields.closeDate,
    allotmentDate: fields.allotmentDate,
    listingDate: fields.listingDate,
    sourceStatus: fields.sourceStatus,
    industry: fields.industry,
    about: fields.about,
    rhpUrl: fields.rhpUrl,
    drhpUrl: fields.drhpUrl,
    trackerUrl: fields.trackerUrl,
  };
}

type ExistingIssue = Prisma.IpoIssueGetPayload<{ include: { sourceLinks: true } }>;
type ExistingLink = ExistingIssue["sourceLinks"][number];

function matchesIdentity(issue: ExistingIssue, observation: IpoSourceObservation): boolean {
  if (issue.board !== observation.fields.board) return false;
  if (canonicalCompanyName(issue.name) !== canonicalCompanyName(observation.fields.name)) return false;
  if (isoDay(issue.openDate) !== isoDay(observation.fields.openDate)) return false;
  if (isoDay(issue.closeDate) !== isoDay(observation.fields.closeDate)) return false;
  const existingPrice = priceRange(issue.priceBand);
  if (!existingPrice || !observation.fields.priceBand) return false;
  return priceTokensEqual(existingPrice, observation.fields.priceBand);
}

export type ReconciledObservationResult = {
  sourceId: string;
  created: boolean;
  issue: { id: string; sourceId: string; name: string; board: string };
};

export type ReconcileSourceResult = {
  results: ReconciledObservationResult[];
  createdCount: number;
  matchedCount: number;
  ambiguousCount: number;
  missingCount: number;
};

export async function reconcileSourceObservations(
  tx: Prisma.TransactionClient,
  params: { source: string; observations: IpoSourceObservation[]; at: Date },
): Promise<ReconcileSourceResult> {
  const { source, observations, at } = params;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(584926)`;

  const loaded = await tx.ipoIssue.findMany({ include: { sourceLinks: true } });
  const issueById = new Map<string, ExistingIssue>(loaded.map((issue) => [issue.id, issue]));
  const linkBySourceKey = new Map<string, { issueId: string; link: ExistingLink }>();
  for (const issue of loaded) {
    for (const link of issue.sourceLinks) {
      linkBySourceKey.set(`${link.source}\u0000${link.sourceId}`, { issueId: issue.id, link });
    }
  }

  const processedIssueIds = new Set<string>();
  const observedLinkIds = new Set<string>();
  const affectedIssueIds = new Set<string>();
  const results: ReconciledObservationResult[] = [];
  let createdCount = 0;
  let matchedCount = 0;
  let ambiguousCount = 0;

  const sourceRank = source === "rahulgokhale-ipos-v1" ? 100 : source === IPO_GURU_CALENDAR_SOURCE_ID ? 50 : 10;
  const canOverwrite = (issue: ExistingIssue): boolean => {
    if (source === "rahulgokhale-ipos-v1") return true;
    // Any Rahul link (present or missing) is stronger evidence and prevents
    // a lower-ranked source from overwriting official issue fields.
    if (issue.sourceLinks.some((link) => link.source === "rahulgokhale-ipos-v1")) return false;
    if (issue.provenance === "rahulgokhale-ipos-v1") return false;
    const strongestPresent = issue.sourceLinks
      .filter((link) => link.status === "present")
      .reduce((rank, link) => {
        const linkRank = link.source === "rahulgokhale-ipos-v1" ? 100 : link.source === IPO_GURU_CALENDAR_SOURCE_ID ? 50 : 10;
        return Math.max(rank, linkRank);
      }, 0);
    return sourceRank >= strongestPresent;
  };

  const fieldsForOverwrite = (issue: ExistingIssue, observation: IpoSourceObservation) => {
    const data = issueFieldsData(observation.fields);
    if (source === "rahulgokhale-ipos-v1") return data;
    // Non-Rahul sources never clear existing official identifiers or links.
    return {
      ...data,
      brand: issue.brand ?? data.brand,
      exchanges: observation.fields.exchanges.length ? data.exchanges : issue.exchanges as Prisma.InputJsonValue,
      symbolNse: issue.symbolNse ?? data.symbolNse,
      symbolBse: issue.symbolBse ?? data.symbolBse,
      isin: issue.isin ?? data.isin,
      faceValue: issue.faceValue ?? data.faceValue,
      issuePrice: issue.issuePrice === null ? data.issuePrice : issue.issuePrice as Prisma.InputJsonValue,
      sharesOffered: issue.sharesOffered ?? data.sharesOffered,
      industry: issue.industry ?? data.industry,
      about: issue.about ?? data.about,
      rhpUrl: issue.rhpUrl ?? data.rhpUrl,
      drhpUrl: issue.drhpUrl ?? data.drhpUrl,
      trackerUrl: issue.trackerUrl ?? data.trackerUrl,
    };
  };

  const writeLink = async (issue: ExistingIssue, observation: IpoSourceObservation): Promise<ExistingLink> => {
    const observed = observedFromFields(observation.fields) as Prisma.InputJsonValue;
    const existingLink = issue.sourceLinks.find((link) => link.source === source);
    if (existingLink) {
      if (existingLink.sourceId !== observation.sourceId) {
        linkBySourceKey.delete(`${source}\u0000${existingLink.sourceId}`);
      }
      const updated = await tx.ipoIssueSource.update({
        where: { id: existingLink.id },
        data: {
          sourceId: observation.sourceId,
          status: "present",
          lastSeenAt: at,
          missingSince: null,
          observed,
          updatedAt: at,
        },
      });
      Object.assign(existingLink, updated);
      linkBySourceKey.set(`${source}\u0000${updated.sourceId}`, { issueId: issue.id, link: existingLink });
      return existingLink;
    }
    const created = await tx.ipoIssueSource.create({
      data: {
        issueId: issue.id,
        source,
        sourceId: observation.sourceId,
        status: "present",
        firstSeenAt: at,
        lastSeenAt: at,
        observed,
        createdAt: at,
        updatedAt: at,
      },
    });
    issue.sourceLinks.push(created);
    linkBySourceKey.set(`${source}\u0000${created.sourceId}`, { issueId: issue.id, link: created });
    return created;
  };

  for (const observation of observations) {
    if (processedIssueIds.has(
      linkBySourceKey.get(`${source}\u0000${observation.sourceId}`)?.issueId ?? "",
    )) continue;

    let issue: ExistingIssue | undefined;
    let created = false;
    const linked = linkBySourceKey.get(`${source}\u0000${observation.sourceId}`);
    if (linked) {
      issue = issueById.get(linked.issueId);
    }
    if (!issue) {
      const sameSourceId = loaded.find((candidate) =>
        candidate.sourceId === observation.createSourceId && !processedIssueIds.has(candidate.id));
      if (sameSourceId) issue = sameSourceId;
    }
    if (!issue) {
      const candidates = loaded.filter((candidate) =>
        !processedIssueIds.has(candidate.id) &&
        matchesIdentity(candidate, observation));
      if (candidates.length > 1) {
        ambiguousCount++;
        continue;
      }
      if (candidates.length === 1) issue = candidates[0];
    }

    if (!issue) {
      const createdIssue = await tx.ipoIssue.create({
        data: {
          sourceId: observation.createSourceId,
          ...issueFieldsData(observation.fields),
          provenance: source,
          reconciliationStatus: "single_source",
          reconciliationReason: null,
          firstSeenAt: at,
          lastSeenAt: at,
          createdAt: at,
          updatedAt: at,
        },
        include: { sourceLinks: true },
      });
      issue = createdIssue;
      issueById.set(issue.id, issue);
      loaded.push(issue);
      created = true;
      createdCount++;
    } else {
      matchedCount++;
      const overwrite = canOverwrite(issue);
      const promotingRahul = source === "rahulgokhale-ipos-v1";
      const sourceIdTaken = promotingRahul && loaded.some((candidate) =>
        candidate.id !== issue!.id && candidate.sourceId === observation.createSourceId);
      const updated = await tx.ipoIssue.update({
        where: { id: issue.id },
        data: {
          ...(overwrite ? fieldsForOverwrite(issue, observation) : {}),
          ...(promotingRahul
            ? {
              provenance: "rahulgokhale-ipos-v1",
              ...(sourceIdTaken ? {} : { sourceId: observation.createSourceId }),
            }
            : {}),
          lastSeenAt: at,
          updatedAt: at,
        },
        include: { sourceLinks: true },
      });
      const links = issue.sourceLinks;
      Object.assign(issue, updated);
      issue.sourceLinks = links;
    }

    const overwrite = canOverwrite(issue);
    const link = await writeLink(issue, observation);
    observedLinkIds.add(link.id);
    processedIssueIds.add(issue.id);
    affectedIssueIds.add(issue.id);

    // Keep the local snapshot coherent for later identity checks in this batch.
    if (overwrite) {
      Object.assign(issue, {
        name: observation.fields.name,
        board: observation.fields.board,
        openDate: observation.fields.openDate,
        closeDate: observation.fields.closeDate,
        priceBand: observation.fields.priceBand,
      });
    }

    results.push({
      sourceId: observation.sourceId,
      created,
      issue: { id: issue.id, sourceId: issue.sourceId, name: issue.name, board: issue.board },
    });
  }

  let missingCount = 0;
  for (const issue of loaded) {
    const link = issue.sourceLinks.find((entry) => entry.source === source);
    if (!link) continue;
    if (observedLinkIds.has(link.id)) continue;
    if (link.status === "missing") continue;
    const lifecycle = deriveIpoStatus(issue, at);
    if (lifecycle !== "open" && lifecycle !== "upcoming") continue;
    const updated = await tx.ipoIssueSource.update({
      where: { id: link.id },
      data: { status: "missing", missingSince: at, updatedAt: at },
    });
    Object.assign(link, updated);
    affectedIssueIds.add(issue.id);
    missingCount++;
  }

  if (affectedIssueIds.size) {
    const affected = await tx.ipoIssue.findMany({
      where: { id: { in: [...affectedIssueIds] } },
      include: { sourceLinks: true },
    });
    for (const issue of affected) {
      const computed = computeReconciliation(issue.sourceLinks);
      if (issue.reconciliationStatus === computed.status && issue.reconciliationReason === computed.reason) continue;
      await tx.ipoIssue.update({
        where: { id: issue.id },
        data: {
          reconciliationStatus: computed.status,
          reconciliationReason: computed.reason,
          updatedAt: at,
        },
      });
      const local = issueById.get(issue.id);
      if (local) {
        local.reconciliationStatus = computed.status;
        local.reconciliationReason = computed.reason;
      }
    }
  }

  return { results, createdCount, matchedCount, ambiguousCount, missingCount };
}

export async function recordIpoSourceFailure(db: PrismaClient, source: string, sourceUrl: string, at: Date, code: string) {
  try {
    await db.ipoSourceSnapshot.upsert({
      where: { source },
      create: {
        source,
        sourceUrl,
        lastAttemptAt: at,
        lastErrorCode: code,
        updatedAt: at,
      },
      update: { lastAttemptAt: at, lastErrorCode: code, updatedAt: at },
    });
  } catch {
    // Source failure recording must never mask the original safe error code.
  }
}
