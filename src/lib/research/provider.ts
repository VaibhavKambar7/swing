import type { PrismaClient } from "../../generated/prisma/client";
import { ResearchAllowanceError, withDailyAllowance, type AllowancePurpose } from "./allowance";
import { createGroqProvider } from "./groq";
import { createGeminiProvider } from "./gemini";
import { ResearchError, type ResearchProvider } from "./schema";
export function withFallback(primary: ResearchProvider, fallback?: ResearchProvider): ResearchProvider {
  const wrapped: ResearchProvider = {
    name: primary.name,
    model: primary.model,
    identities: [primary, ...(fallback ? [fallback] : [])].map(({ name, model }) => ({ name, model })),
    ipoBudgeted: Boolean(primary.analyzeIpo ? primary.ipoBudgeted : fallback?.analyzeIpo ? fallback.ipoBudgeted : false),
    async analyze(input, signal) {
      signal?.throwIfAborted();
      try { return { ...await primary.analyze(input, signal), provider: primary.name, model: primary.model }; }
      catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ResearchAllowanceError || !fallback || !(error instanceof ResearchError)) throw error;
        return { ...await fallback.analyze(input, signal), provider: fallback.name, model: fallback.model };
      }
    },
  };
  if (primary.analyzeIpo || fallback?.analyzeIpo) {
    wrapped.analyzeIpo = async (input, pdf, signal) => {
      signal?.throwIfAborted();
      if (!primary.analyzeIpo) {
        if (!fallback?.analyzeIpo) throw new ResearchError("invalid_research_provider");
        return { ...await fallback.analyzeIpo(input, pdf, signal), provider: fallback.name, model: fallback.model };
      }
      try {
        return { ...await primary.analyzeIpo(input, pdf, signal), provider: primary.name, model: primary.model };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ResearchAllowanceError || !fallback?.analyzeIpo || !(error instanceof ResearchError)) throw error;
        return { ...await fallback.analyzeIpo(input, pdf, signal), provider: fallback.name, model: fallback.model };
      }
    };
  }
  if (primary.analyzeGmp || fallback?.analyzeGmp) {
    wrapped.analyzeGmp = async (input, signal) => {
      signal?.throwIfAborted();
      if (!primary.analyzeGmp) {
        if (!fallback?.analyzeGmp) throw new ResearchError("invalid_research_provider");
        return { ...await fallback.analyzeGmp(input, signal), provider: fallback.name, model: fallback.model };
      }
      try {
        return { ...await primary.analyzeGmp(input, signal), provider: primary.name, model: primary.model };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ResearchAllowanceError || !fallback?.analyzeGmp || !(error instanceof ResearchError)) throw error;
        return { ...await fallback.analyzeGmp(input, signal), provider: fallback.name, model: fallback.model };
      }
    };
  }
  return wrapped;
}
export function createResearchProvider(env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch, decorate: (provider: ResearchProvider) => ResearchProvider = (provider) => provider): ResearchProvider {
  const primaryName = env.RESEARCH_PROVIDER ?? "gemini";
  const fallbackName = env.RESEARCH_FALLBACK_PROVIDER ?? "none";
  const create = (name: string) => name === "groq" ? createGroqProvider(env, fetcher) : name === "gemini" ? createGeminiProvider(env, fetcher) : (() => { throw new ResearchError("invalid_research_provider"); })();
  if (primaryName === fallbackName) throw new ResearchError("invalid_fallback_provider");
  const primary = decorate(create(primaryName));
  const fallback = fallbackName === "none" ? undefined : decorate(create(fallbackName));
  const ordinary = withFallback(primary, fallback);
  // IPO full-document review uses Gemini native PDF input only; Groq stays
  // available for ordinary announcement/movement research.
  let ipoProvider: ResearchProvider | undefined;
  if (primaryName === "gemini") ipoProvider = primary;
  else if (fallbackName === "gemini" && fallback) ipoProvider = fallback;
  else if (env.GEMINI_API_KEY?.trim()) {
    try { ipoProvider = decorate(createGeminiProvider(env, fetcher)); } catch { ipoProvider = undefined; }
  }
  const wrapped: ResearchProvider = { ...ordinary };
  if (ipoProvider?.analyzeIpo) {
    const analyzeIpo = ipoProvider.analyzeIpo.bind(ipoProvider);
    wrapped.ipoBudgeted = ipoProvider.ipoBudgeted === true;
    wrapped.analyzeIpo = async (input, pdf, signal) => {
      const result = await analyzeIpo(input, pdf, signal);
      return {
        ...result,
        provider: result.provider ?? ipoProvider.name,
        model: result.model ?? ipoProvider.model,
      };
    };
  } else {
    delete wrapped.analyzeIpo;
    wrapped.ipoBudgeted = false;
  }
  return wrapped;
}

// Application entry points use this factory so each actual primary/fallback
// request reserves separately. The unbudgeted factory is for adapter tests.
export function createBudgetedResearchProvider(db: PrismaClient, env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch, purpose: AllowancePurpose = "research"): ResearchProvider {
  return createResearchProvider(env, fetcher, (provider) => withDailyAllowance(db, provider, undefined, purpose));
}
export function createIpoBudgetedResearchProvider(db: PrismaClient, env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): ResearchProvider {
  return createBudgetedResearchProvider(db, env, fetcher, "ipo");
}
