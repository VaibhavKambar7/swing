import { z } from "zod";

const port = z.coerce.number().int().min(1).max(65535);
const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url().refine((value) => {
    const parsed = URL.parse(value);
    return parsed !== null && ["postgres:", "postgresql:"].includes(parsed.protocol);
  }),
  WORKER_HOST: z.string().min(1).default("127.0.0.1"),
  WORKER_PORT: port.default(3001),
  WORKER_HEALTH_URL: z.string().url().refine((value) => {
    const parsed = URL.parse(value);
    return parsed !== null && ["http:", "https:"].includes(parsed.protocol);
  }).default("http://127.0.0.1:3001"),
  WORKER_HEARTBEAT_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  WORKER_JOB_POLL_MS: z.coerce.number().int().min(500).max(60000).default(2000),
  WORKER_SCHEDULER_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_NEWS_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_SCHEDULER_TICK_MS: z.coerce.number().int().min(1000).max(60000).default(10000),
  WORKER_SCHEDULER_AI_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  AI_DAILY_ASSESSMENT_LIMIT: z.coerce.number().int().min(0).max(10000).default(10),
  AI_DAILY_ATTEMPT_LIMIT: z.coerce.number().int().min(0).max(20000).default(20),
  AI_DAILY_IPO_ASSESSMENT_LIMIT: z.coerce.number().int().min(0).max(10000).default(5),
  AI_DAILY_IPO_ATTEMPT_LIMIT: z.coerce.number().int().min(0).max(20000).default(30),
  WORKER_SCHEDULER_AI_LIMIT: z.coerce.number().int().min(1).max(20).default(1),
  WORKER_MORNING_BRIEFING_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_CLOSING_BRIEFING_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_FOLLOWUPS_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_PRICES_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_PRICE_SYMBOLS: z.string().default("").transform((value) => value.split(",").map((v) => v.trim().toUpperCase()).filter(Boolean))
    .pipe(z.array(z.string().regex(/^[A-Z0-9][A-Z0-9&-]{0,29}$/)).max(2000)).transform((value) => [...new Set(value)]),
  WORKER_PRICE_SLOT_MS: z.coerce.number().int().min(30000).max(300000).multipleOf(30000).default(300000),
  WORKER_PRICE_BATCH_SIZE: z.coerce.number().int().min(1).max(100).default(20),
  WORKER_PRICE_REQUEST_INTERVAL_MS: z.coerce.number().int().min(250).max(60000).default(1000),
  WORKER_PRICE_HISTORY_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  WORKER_POSTOPEN_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_IPO_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_IPO_AI_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_IPO_GMP_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  WORKER_IPO_GMP_AI_ENABLED: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  IPO_GURU_API_KEY: z.string().max(512).default(""),
});

export type Env = z.infer<typeof envSchema>;

export function parseEnv(input: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(input);
  if (!result.success) {
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
    // Report field names only: URLs and provider credentials must never enter logs.
    throw new Error(`Invalid environment variables: ${fields.join(", ")}. See .env.example.`);
  }
  return result.data;
}

let cached: Env | undefined;
export function getEnv(): Env {
  return (cached ??= parseEnv(process.env));
}
