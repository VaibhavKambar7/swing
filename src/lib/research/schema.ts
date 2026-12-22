import { z } from "zod";
import type { IpoPdfInput, IpoResearchAssessment, IpoResearchInput } from "../ipo/schema";

export const RESEARCH_PROMPT_VERSION = "announcement-research-v2";
export const IPO_GMP_COMMENTARY_PROMPT_VERSION = "ipo-gmp-daily-v2";
export const IPO_GMP_COMMENTARY_SYSTEM_INSTRUCTION = `You write a short daily commentary for Swing's Mainboard IPO GMP monitor.
Use only the supplied verified snapshot JSON. GMP is unofficial, unverified and unregulated; it is not an exchange price, a listing forecast or investment advice. Never recommend buy, sell, apply or avoid. Do not predict listing gains or returns. Do not invent values, causes, news, missing readings or facts. Numeric changes are already calculated; do not recalculate or alter them. Explicitly distinguish zero, negative, missing, stale, quoteDateMismatch, quoteAgeMinutes, unmatched, partial and unavailable data. If a reading is missing, stale or its quote date does not match the session day, say so rather than filling it. Use the supplied runStatus and run timestamps; do not imply the run is fresh when it is stale or partial. Keep commentary to 2-4 sentences (maximum 1200 characters) and list 1-4 concise uncertainties. Return only JSON with exactly commentary and uncertainties.`;
const sentence = z.string().trim().min(1).max(2000);
export function researchSchemaFor(ids: string[], requiredId?: string) {
  return z.object({
    classification: z.enum(["INVESTIGATE", "WATCH", "IGNORE"]),
    summary: sentence,
    significance: sentence,
    risks: z.array(sentence).min(1).max(6),
    uncertainties: z.array(sentence).min(1).max(6),
    evidenceIds: z.array(z.string()).min(1).max(6).refine((values) => new Set(values).size === values.length && values.every((id) => ids.includes(id)) && (!requiredId || values.includes(requiredId))),
  }).strict();
}
export const researchSchema = researchSchemaFor(["announcement"]);
export type ResearchAssessment = z.infer<typeof researchSchema>;

export type ResearchInput = {
  stock: { exchange: string; symbol: string; name: string };
  announcement: { source?: string; evidenceKind?: string; title: string; description: string | null; url: string; publishedAt: string | null; discoveredAt: string };
  relevance: { status: string; reason: string | null; ruleVersion: string | null };
  contentTruncated: boolean;
};
export type ResearchResult = {
  provider?: string;
  model?: string;
  assessment: ResearchAssessment;
  inputTokens: number | null;
  outputTokens: number | null;
};
export type IpoResearchResult = {
  provider?: string;
  model?: string;
  assessment: IpoResearchAssessment;
  inputTokens: number | null;
  outputTokens: number | null;
};
export type MovementResearchInput = {
  stock: { exchange: string; symbol: string; name: string };
  movement: { signalId: string; observedAt: string; referenceAt: string; price: string; referencePrice: string; changePct: string; priceAgeAtResearchSeconds: number; source: string; providerSymbol: string; delayStatus: string; sourceSnapshotIds: string[] };
  evidence: { id: string; kind: "market_observation" | "official_announcement" | "news"; title: string; url: string | null; description: string | null; publishedAt: string | null; discoveredAt: string | null; timing: string; knownAtMove: boolean | null }[];
  marketContext?: string;
  researchedAt: string;
  contentTruncated: boolean;
};
export const ipoGmpCommentarySchema = z.object({
  commentary: z.string().trim().min(1).max(1200),
  uncertainties: z.array(z.string().trim().min(1).max(300)).min(1).max(4),
}).strict();

export type IpoGmpCommentaryAssessment = z.infer<typeof ipoGmpCommentarySchema>;

export type IpoGmpCommentaryInput = {
  source: string;
  day: string;
  snapshotHash: string;
  counts: {
    mainboardInSource: number;
    available: number;
    missing: number;
    unmatched: number;
  };
  deterministicSummary: string;
  runStatus: string;
  runObservedAt: string;
  runLastSuccessAt: string | null;
  issues: {
    name: string;
    sourceSlug: string | null;
    day: string;
    status: "available" | "missing";
    signedGmp: string | null;
    change: string | null;
    changePercent: number | null;
    quoteAt: string | null;
    quoteDateIST: string | null;
    quoteAgeMinutes: number | null;
    quoteDateMismatch: boolean;
    stale: boolean;
    errorCode: string | null;
  }[];
  contentTruncated: boolean;
};

export type IpoGmpCommentaryResult = {
  provider?: string;
  model?: string;
  assessment: IpoGmpCommentaryAssessment;
  inputTokens: number | null;
  outputTokens: number | null;
};

export type ResearchProvider = {
  identities?: { name: string; model: string }[];
  name: string;
  model: string;
  ipoBudgeted?: boolean;
  analyze(input: ResearchInput | MovementResearchInput, signal?: AbortSignal): Promise<ResearchResult>;
  analyzeIpo?(input: IpoResearchInput, pdf: IpoPdfInput, signal?: AbortSignal): Promise<IpoResearchResult>;
  analyzeGmp?(input: IpoGmpCommentaryInput, signal?: AbortSignal): Promise<IpoGmpCommentaryResult>;
};

export class ResearchError extends Error {
  constructor(public readonly code: string, public readonly httpStatus?: number) {
    super(`Announcement research failed: ${code}`);
    this.name = "ResearchError";
  }
}

export function parseResearchLimit(args: string[]) {
  if (!args.length) return 5;
  if (args.length !== 2 || args[0] !== "--limit" || !/^\d+$/.test(args[1])) throw new ResearchError("invalid_arguments");
  const limit = Number(args[1]);
  if (limit < 1 || limit > 20) throw new ResearchError("invalid_arguments");
  return limit;
}
