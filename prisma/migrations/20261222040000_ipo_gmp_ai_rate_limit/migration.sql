CREATE TABLE "ipo_gmp_api_states" (
  "source" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "requests_used" INTEGER NOT NULL DEFAULT 0,
  "next_request_at" TIMESTAMPTZ(6),
  "last_request_at" TIMESTAMPTZ(6),
  "scope_checked_day" DATE,
  "scope_checked_at" TIMESTAMPTZ(6),
  "scope_has_gmp" BOOLEAN,
  "scope_plan" TEXT,
  "key_fingerprint" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_gmp_api_states_pkey" PRIMARY KEY ("source"),
  CONSTRAINT "ipo_gmp_api_states_requests_check" CHECK ("requests_used" >= 0 AND "requests_used" <= 10)
);

CREATE TABLE "ipo_gmp_commentaries" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "source" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "input_hash" TEXT NOT NULL,
  "prompt_version" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "commentary" TEXT NOT NULL,
  "uncertainties" JSONB NOT NULL,
  "input_snapshot" JSONB NOT NULL,
  "input_tokens" INTEGER,
  "output_tokens" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_gmp_commentaries_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_gmp_commentaries_hash_check" CHECK ("input_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ipo_gmp_commentaries_text_check" CHECK (length("commentary") > 0),
  CONSTRAINT "ipo_gmp_commentaries_uncertainties_check" CHECK (jsonb_typeof("uncertainties") = 'array'),
  CONSTRAINT "ipo_gmp_commentaries_snapshot_check" CHECK (jsonb_typeof("input_snapshot") = 'object')
);

CREATE UNIQUE INDEX "ipo_gmp_commentaries_source_day_hash_prompt_unique" ON "ipo_gmp_commentaries"("source", "day", "input_hash", "prompt_version");
CREATE INDEX "ipo_gmp_commentaries_day_idx" ON "ipo_gmp_commentaries"("source", "day");
