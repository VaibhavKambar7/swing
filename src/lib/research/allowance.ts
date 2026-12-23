import type { PrismaClient } from "../../generated/prisma/client";
import { z } from "zod";
import { ResearchError, type ResearchProvider } from "./schema";
export const allowancePurposeSchema = z.enum(["research", "ipo"]);
export type AllowancePurpose = z.infer<typeof allowancePurposeSchema>;
export const allowanceLimitsSchema = z.object({
  assessments: z.number().int().min(0).max(10000), attempts: z.number().int().min(0).max(20000),
  ipoAssessments: z.number().int().min(0).max(10000).default(5),
  ipoAttempts: z.number().int().min(0).max(20000).default(30),
}).strict();
export type AllowanceLimits = z.output<typeof allowanceLimitsSchema>;
export type AllowanceLimitsInput = z.input<typeof allowanceLimitsSchema>;
export class ResearchAllowanceError extends ResearchError {
  constructor(code: "daily_ai_assessment_limit" | "daily_ai_attempt_limit") { super(code); }
}
export function configuredAllowance(): AllowanceLimits {
  return allowanceLimitsSchema.parse({
    assessments: Number(process.env.AI_DAILY_ASSESSMENT_LIMIT ?? 10),
    attempts: Number(process.env.AI_DAILY_ATTEMPT_LIMIT ?? 20),
    ipoAssessments: Number(process.env.AI_DAILY_IPO_ASSESSMENT_LIMIT ?? 5),
    ipoAttempts: Number(process.env.AI_DAILY_IPO_ATTEMPT_LIMIT ?? 30),
  });
}
function purposeLimits(limits: AllowanceLimits, purpose: AllowancePurpose) {
  return purpose === "ipo"
    ? { assessments: limits.ipoAssessments, attempts: limits.ipoAttempts }
    : { assessments: limits.assessments, attempts: limits.attempts };
}
async function databaseDay(db: Pick<PrismaClient, "$queryRaw">) {
  const [row] = await db.$queryRaw<{ day: string }[]>`SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS day`;
  return new Date(`${row.day}T00:00:00Z`);
}
export async function getDailyAllowance(db: PrismaClient, limits: AllowanceLimitsInput = configuredAllowance(), purpose: AllowancePurpose = "research") {
  const parsed = allowanceLimitsSchema.parse(limits);
  const active = purposeLimits(parsed, allowancePurposeSchema.parse(purpose));
  return db.$transaction(async (tx) => {
    const day = await databaseDay(tx);
    const groups = await tx.researchAllowanceUse.groupBy({ by: ["status"], where: { day, purpose }, _count: { _all: true } });
    const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
    const success = count("success"), pending = count("pending"), failed = count("failed");
    return { day: day.toISOString().slice(0, 10), purpose, limits: active, success, pending, failed, attempts: success + pending + failed,
      remaining: Math.max(0, Math.min(active.assessments - success - pending, active.attempts - success - pending - failed)),
    };
  }, { isolationLevel: "RepeatableRead" });
}
export async function reserveAiRequest(db: PrismaClient, provider: string, model: string, limits: AllowanceLimitsInput = configuredAllowance(), purpose: AllowancePurpose = "research") {
  const parsed = allowanceLimitsSchema.parse(limits);
  const active = purposeLimits(parsed, allowancePurposeSchema.parse(purpose));
  return db.$transaction(async (tx) => {
    // One personal workspace: all callers share the same budget lock. It is
    // independent of process memory, worker count, provider, and retry cycle.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(584924)`;
    const day = await databaseDay(tx);
    const groups = await tx.researchAllowanceUse.groupBy({ by: ["status"], where: { day, purpose }, _count: { _all: true } });
    const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
    const success = count("success"), pending = count("pending"), failed = count("failed");
    if (success + pending + failed >= active.attempts) throw new ResearchAllowanceError("daily_ai_attempt_limit");
    if (success + pending >= active.assessments) throw new ResearchAllowanceError("daily_ai_assessment_limit");
    return tx.researchAllowanceUse.create({ data: { day, provider, model, purpose }, select: { id: true } });
  });
}
export function withDailyAllowance(db: PrismaClient, provider: ResearchProvider, limits?: AllowanceLimitsInput, purpose: AllowancePurpose = "research"): ResearchProvider {
  const budgeted = async <Input, Output>(
    input: Input,
    signal: AbortSignal | undefined,
    call: (input: Input, signal?: AbortSignal) => Promise<Output>,
  ): Promise<Output> => {
    signal?.throwIfAborted();
    const reservation = await reserveAiRequest(db, provider.name, provider.model, limits, purpose);
    let result;
    try { result = await call(input, signal); }
    catch (error) {
      const errorCode = signal?.aborted
        ? "request_cancelled"
        : error instanceof ResearchError
          ? error.httpStatus === undefined ? error.code : `${error.code}_${error.httpStatus}`
          : "provider_request_failed";
      await db.researchAllowanceUse.update({ where: { id: reservation.id }, data: { status: "failed", completedAt: new Date(), errorCode } });
      throw error;
    }
    // A validated provider response consumes allowance even if later source
    // changes, cancellation or a storage error prevent creating an assessment.
    await db.researchAllowanceUse.update({ where: { id: reservation.id }, data: { status: "success", completedAt: new Date() } });
    return result;
  };
  const wrapped: ResearchProvider = {
    ...provider,
    ipoBudgeted: Boolean(provider.analyzeIpo),
    analyze: (input, signal) => budgeted(input, signal, provider.analyze.bind(provider)),
  };
  if (provider.analyzeIpo) {
    const analyzeIpo = provider.analyzeIpo.bind(provider);
    wrapped.analyzeIpo = (input, pdf, signal) => budgeted(input, signal, (item, abort) => analyzeIpo(item, pdf, abort));
  }
  if (provider.analyzeGmp) {
    const analyzeGmp = provider.analyzeGmp.bind(provider);
    wrapped.analyzeGmp = (input, signal) => budgeted(input, signal, (item, abort) => analyzeGmp(item, abort));
  }
  return wrapped;
}
