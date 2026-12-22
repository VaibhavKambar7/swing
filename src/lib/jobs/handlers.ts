import { ResearchAllowanceError } from "../research/allowance";
import { collectSource } from "../announcements/sources";
import { z } from "zod";
import type { PrismaClient } from "../../generated/prisma/client";
import { AnnouncementFeedError } from "../announcements/rss";
import { matchStoredAnnouncements } from "../announcements/match";
import { filterStoredAnnouncements } from "../announcements/filter";
import { analyzeStoredAnnouncements } from "../research/analyze";
import { createBudgetedResearchProvider, createIpoBudgetedResearchProvider } from "../research/provider";
import { ResearchError } from "../research/schema";
import { enqueueJob, JobError } from "./queue";
import type { JobHandler, JobHandlers } from "./runner";
import { createPipelineStages, runAnnouncementPipeline, type PipelineStages } from "./pipeline";
import { researchMovement } from "../research/movement";
import { generateMorningBriefing, BriefingError } from "../briefings/morning";
import { loadMarketCalendar } from "../market/load-calendar";
import { CalendarError, type MarketCalendar } from "../market/calendar";
import { generateClosingBriefing } from "../briefings/closing";
import { reassessMorningWatchlist } from "../briefings/post-open";

import { collectPrice } from "../market-data/collect";
import { priceJobSchema } from "../market-data/scheduler";
import { createMarketProvider } from "../market-data/registry";
import { MarketDataError } from "../market-data/provider";

import { followUpPayload, updateResearchFollowUps } from "../research/followups";
import { fetchAndExtractIssueDocument, IpoDocumentError } from "../ipo/documents";
import { analyzeIpoDocument } from "../ipo/research";
import { IpoSourceError, refreshIpoSource } from "../ipo/source";
import { marketDate } from "../market/calendar";

export const JOB_KINDS = ["news.pipeline", "announcements.research-item", "sources.collect", "research.followups", "prices.collect", "database.check", "announcements.fetch", "announcements.match", "announcements.filter", "announcements.analyze", "announcements.pipeline", "movements.research", "briefings.morning", "briefings.closing", "briefings.reassess", "ipo.source.refresh", "ipo.document.fetch", "ipo.analyze"] as const;
const itemResearchPayload = z.object({ feedItemId: z.string().uuid() }).strict();
const sourcePayload = z.object({ sourceId: z.string().min(1).max(100) }).strict();
const emptyPayload = z.object({}).strict();
const analysisPayload = z.object({ limit: z.number().int().min(1).max(20).default(1) }).strict();
const pipelinePayload = z.object({ analyze: z.boolean().default(false), analysisLimit: z.number().int().min(1).max(20).default(1) }).strict();
const movementPayload = z.object({ signalId: z.string().uuid(), analyze: z.boolean().default(false) }).strict();
const briefingPayload = z.object({ sessionDate: z.string().date() }).strict();
const ipoSourcePayload = z.object({ analyze: z.boolean().default(false) }).strict();
const ipoDocumentPayload = z.object({ documentId: z.string().uuid(), analyze: z.boolean().default(false) }).strict();
const ipoAnalyzePayload = z.object({ documentId: z.string().uuid() }).strict();
function nextIstDayStart(at: Date) {
  const [year, month, day] = marketDate(at).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1) - 5.5 * 3600000 + 60000);
}
const aiConfigurationErrors = ["missing_gemini_api_key", "invalid_gemini_model", "missing_groq_api_key", "invalid_groq_model", "invalid_research_provider", "invalid_fallback_provider"];

export function validateJobPayload(kind: string, payload: unknown) {
  if (!(JOB_KINDS as readonly string[]).includes(kind)) throw new JobError("UNSUPPORTED_JOB_KIND", true);
  const result = (kind === "announcements.research-item" ? itemResearchPayload : kind === "sources.collect" ? sourcePayload : kind === "research.followups" ? followUpPayload : kind === "prices.collect" ? priceJobSchema : ["briefings.morning", "briefings.closing", "briefings.reassess"].includes(kind) ? briefingPayload : kind === "movements.research" ? movementPayload : ["announcements.pipeline", "news.pipeline"].includes(kind) ? pipelinePayload : kind === "announcements.analyze" ? analysisPayload : kind === "ipo.source.refresh" ? ipoSourcePayload : kind === "ipo.document.fetch" ? ipoDocumentPayload : kind === "ipo.analyze" ? ipoAnalyzePayload : emptyPayload).safeParse(payload);
  if (!result.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
  return result.data;
}

export function createJobHandlers(db: PrismaClient, stages: PipelineStages = createPipelineStages(db)): JobHandlers {
  const briefing = (generate: (db: PrismaClient, calendar: MarketCalendar, date?: string) => Promise<unknown>): JobHandler => async (job, signal) => {
    const parsed = briefingPayload.safeParse(job.payload);
    if (!parsed.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
    signal.throwIfAborted();
    try { await generate(db, await loadMarketCalendar(), parsed.data.sessionDate); }
    catch (error) {
      if (error instanceof CalendarError) throw new JobError(error.code, error.code === "INVALID_DATE");
      if (error instanceof BriefingError) throw new JobError(error.code, !["BRIEFING_NOT_DUE", "MORNING_BRIEFING_REQUIRED"].includes(error.code));
      throw error;
    }
    signal.throwIfAborted();
  };
  const wrap = (kind: string, action: (payload: { limit?: number }, signal: AbortSignal) => Promise<unknown>): JobHandler => async (job, signal) => {
    const payload = validateJobPayload(kind, job.payload);
    signal.throwIfAborted();
    try {
      await action("limit" in payload ? { limit: payload.limit } : {}, signal);
    } catch (error) {
      if (error instanceof ResearchError && ["missing_gemini_api_key", "invalid_gemini_model", "missing_groq_api_key", "invalid_groq_model", "invalid_research_provider", "invalid_fallback_provider"].includes(error.code)) throw new JobError("AI_CONFIGURATION_REQUIRED", true);
      if (error instanceof AnnouncementFeedError && error.code === "invalid_url") throw new JobError("FEED_CONFIGURATION_REQUIRED", true);
      throw error;
    }
    signal.throwIfAborted();
  };
  return {
    "announcements.research-item": async (job, signal) => {
      const { feedItemId } = itemResearchPayload.parse(job.payload);
      let provider;
      try { provider = createBudgetedResearchProvider(db); }
      catch { throw new JobError("AI_CONFIGURATION_REQUIRED", true); }
      const result = await analyzeStoredAnnouncements(db, provider, 1, signal, feedItemId);
      if (result.failed) throw new JobError("RESEARCH_ITEMS_FAILED");
      if ("deferred" in result && result.deferred) return;
      if (!result.analyzed && !result.skipped) throw new JobError("RESEARCH_ITEM_NOT_ELIGIBLE", true);
    },
    "sources.collect": async (job, signal) => {
      const payload = sourcePayload.parse(job.payload);
      await collectSource(db, payload.sourceId, signal);
      signal.throwIfAborted();
      await matchStoredAnnouncements(db);
      await filterStoredAnnouncements(db);
    },
    "research.followups": async (job, signal) => {
      const payload = followUpPayload.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      try { await updateResearchFollowUps(db, await loadMarketCalendar(), payload.data.limit, new Date(), signal); }
      catch (error) { if (error instanceof CalendarError) throw new JobError(error.code, true); throw error; }
    },
    "prices.collect": async (job, signal) => {
      const payload = priceJobSchema.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      try { await collectPrice(db, createMarketProvider(undefined, db), await loadMarketCalendar(), payload.data, signal); }
      catch (error) {
        if (error instanceof CalendarError) throw new JobError(error.code, true);
        if (error instanceof MarketDataError) {
          const permanent = ["INSTRUMENT_NOT_IN_UNIVERSE", "UNSUPPORTED_INSTRUMENT", "INVALID_HISTORY_DAYS"].includes(error.code) || [400, 404].includes(error.httpStatus ?? 0);
          throw new JobError(error.code, permanent);
        }
        throw error;
      }
    },
    "briefings.morning": briefing(generateMorningBriefing),
    "briefings.closing": briefing(generateClosingBriefing),
    "briefings.reassess": briefing(reassessMorningWatchlist),
    "movements.research": async (job, signal) => {
      const result = movementPayload.safeParse(job.payload);
      if (!result.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      try {
        await researchMovement(db, result.data.signalId, result.data.analyze ? createBudgetedResearchProvider(db) : undefined, new Date(), signal);
      } catch (error) {
        if (error instanceof ResearchAllowanceError) return;
        if (error instanceof ResearchError && ["missing_gemini_api_key", "invalid_gemini_model", "missing_groq_api_key", "invalid_groq_model", "invalid_research_provider", "invalid_fallback_provider"].includes(error.code)) throw new JobError("AI_CONFIGURATION_REQUIRED", true);
        if (error instanceof ResearchError && ["movement_unavailable", "movement_sources_missing", "movement_sources_mismatch", "invalid_movement_request"].includes(error.code)) throw new JobError("MOVEMENT_CONTEXT_UNAVAILABLE", true);
        throw error;
      }
      signal.throwIfAborted();
    },
    "news.pipeline": async (job, signal) => {
      const payload = pipelinePayload.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      await runAnnouncementPipeline(createPipelineStages(db, "news"), payload.data, signal);
    },
    "announcements.pipeline": async (job, signal) => {
      // Validate before any network or database side effects.
      const result = pipelinePayload.safeParse(job.payload);
      if (!result.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      await runAnnouncementPipeline(stages, result.data, signal);
    },
    "database.check": wrap("database.check", () => db.$queryRaw`SELECT 1`),
    "announcements.fetch": wrap("announcements.fetch", async (_payload, signal) => {
      await collectSource(db, "nse", signal);
    }),
    "announcements.match": wrap("announcements.match", () => matchStoredAnnouncements(db)),
    "announcements.filter": wrap("announcements.filter", () => filterStoredAnnouncements(db)),
    "announcements.analyze": wrap("announcements.analyze", async (payload, signal) => {
      const result = await analyzeStoredAnnouncements(db, createBudgetedResearchProvider(db), payload.limit, signal);
      if (result.failed) throw new JobError("RESEARCH_ITEMS_FAILED");
    }),
    "ipo.source.refresh": async (job, signal) => {
      const payload = ipoSourcePayload.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      try {
        await refreshIpoSource(db, { signal, at: new Date(), analyze: payload.data.analyze });
      } catch (error) {
        if (error instanceof IpoSourceError) throw new JobError(error.code, !error.retryable);
        throw error;
      }
      signal.throwIfAborted();
    },
    "ipo.document.fetch": async (job, signal) => {
      const payload = ipoDocumentPayload.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      const at = new Date();
      try {
        const result = await fetchAndExtractIssueDocument(db, payload.data.documentId, { signal, at });
        signal.throwIfAborted();
        if (payload.data.analyze && (result.status === "extracted" || result.status === "already_extracted") && result.contentVersion) {
          await enqueueJob(db, {
            kind: "ipo.analyze",
            dedupeKey: `ipo:analyze:${payload.data.documentId}:${result.contentVersion}:${marketDate(at)}`,
            payload: { documentId: payload.data.documentId },
            maxAttempts: 3,
          });
        }
      } catch (error) {
        if (error instanceof IpoDocumentError) throw new JobError(error.code, !error.retryable);
        throw error;
      }
      signal.throwIfAborted();
    },
    "ipo.analyze": async (job, signal) => {
      const payload = ipoAnalyzePayload.safeParse(job.payload);
      if (!payload.success) throw new JobError("INVALID_JOB_PAYLOAD", true);
      signal.throwIfAborted();
      let provider;
      try { provider = createIpoBudgetedResearchProvider(db); }
      catch { throw new JobError("AI_CONFIGURATION_REQUIRED", true); }
      try {
        await analyzeIpoDocument(db, payload.data.documentId, provider, signal);
      } catch (error) {
        if (error instanceof ResearchAllowanceError) {
          const document = await db.ipoDocument.findUnique({ where: { id: payload.data.documentId }, select: { contentVersion: true } });
          if (document?.contentVersion) {
            const runAfter = nextIstDayStart(new Date());
            await db.job.createMany({ data: [{
              kind: "ipo.analyze",
              dedupeKey: `ipo:analyze:deferred:${payload.data.documentId}:${document.contentVersion}:${marketDate(runAfter)}`,
              payload: { documentId: payload.data.documentId },
              maxAttempts: 3,
              runAfter,
            }], skipDuplicates: true });
          }
          return;
        }
        if (error instanceof ResearchError && aiConfigurationErrors.includes(error.code)) throw new JobError("AI_CONFIGURATION_REQUIRED", true);
        if (error instanceof ResearchError) throw new JobError(error.code === "invalid_research_output" ? "IPO_ANALYSIS_INVALID_OUTPUT" : "IPO_ANALYSIS_FAILED");
        throw error;
      }
      signal.throwIfAborted();
    },
  };
}
