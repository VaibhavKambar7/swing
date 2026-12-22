CREATE TABLE "ipo_gmp_runs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "source" TEXT NOT NULL,
  "day" DATE NOT NULL,
  "status" TEXT NOT NULL,
  "error_code" TEXT,
  "observed_at" TIMESTAMPTZ(6) NOT NULL,
  "last_attempt_at" TIMESTAMPTZ(6) NOT NULL,
  "last_success_at" TIMESTAMPTZ(6),
  "source_count" INTEGER NOT NULL DEFAULT 0,
  "mainboard_count" INTEGER NOT NULL DEFAULT 0,
  "sme_excluded_count" INTEGER NOT NULL DEFAULT 0,
  "active_source_count" INTEGER NOT NULL DEFAULT 0,
  "matched_count" INTEGER NOT NULL DEFAULT 0,
  "available_count" INTEGER NOT NULL DEFAULT 0,
  "missing_count" INTEGER NOT NULL DEFAULT 0,
  "unmatched_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_gmp_runs_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_gmp_runs_status_check" CHECK ("status" IN ('success', 'partial', 'failed', 'scope_missing')),
  CONSTRAINT "ipo_gmp_runs_counts_check" CHECK (
    "source_count" >= 0 AND "mainboard_count" >= 0 AND "sme_excluded_count" >= 0 AND
    "active_source_count" >= 0 AND "matched_count" >= 0 AND "available_count" >= 0 AND
    "missing_count" >= 0 AND "unmatched_count" >= 0
  )
);

CREATE UNIQUE INDEX "ipo_gmp_runs_source_day_unique" ON "ipo_gmp_runs"("source", "day");
CREATE INDEX "ipo_gmp_runs_day_idx" ON "ipo_gmp_runs"("day");

CREATE TABLE "ipo_gmp_snapshots" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "source" TEXT NOT NULL,
  "source_slug" TEXT,
  "issue_id" UUID,
  "issue_name" TEXT,
  "board" TEXT,
  "day" DATE NOT NULL,
  "observed_at" TIMESTAMPTZ(6) NOT NULL,
  "quote_at" TIMESTAMPTZ(6),
  "quote_date_ist" DATE,
  "signed_gmp" DECIMAL(14,4),
  "percentage" DECIMAL(12,4),
  "raw_price" TEXT,
  "status" TEXT NOT NULL,
  "error_code" TEXT,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_gmp_snapshots_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_gmp_snapshots_status_check" CHECK ("status" IN ('available', 'missing', 'unmatched')),
  CONSTRAINT "ipo_gmp_snapshots_board_check" CHECK ("board" IS NULL OR "board" = 'Mainboard'),
  CONSTRAINT "ipo_gmp_snapshots_zero_check" CHECK ("status" = 'available' OR "signed_gmp" IS NULL),
  CONSTRAINT "ipo_gmp_snapshots_attribution_check" CHECK (
    ("status" = 'unmatched' AND "issue_id" IS NULL AND "source_slug" IS NOT NULL) OR
    ("status" = 'available' AND "issue_id" IS NOT NULL AND "source_slug" IS NOT NULL) OR
    ("status" = 'missing' AND "issue_id" IS NOT NULL)
  )
);

CREATE UNIQUE INDEX "ipo_gmp_snapshots_source_slug_day_unique" ON "ipo_gmp_snapshots"("source", "source_slug", "day");
CREATE UNIQUE INDEX "ipo_gmp_snapshots_issue_day_unique" ON "ipo_gmp_snapshots"("source", "issue_id", "day");
CREATE INDEX "ipo_gmp_snapshots_issue_day_idx" ON "ipo_gmp_snapshots"("issue_id", "day");
CREATE INDEX "ipo_gmp_snapshots_day_idx" ON "ipo_gmp_snapshots"("day");
CREATE INDEX "ipo_gmp_snapshots_status_idx" ON "ipo_gmp_snapshots"("status");
