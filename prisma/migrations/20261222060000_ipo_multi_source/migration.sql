ALTER TABLE "ipo_issues"
  ADD COLUMN "provenance" TEXT NOT NULL DEFAULT 'rahulgokhale-ipos-v1',
  ADD COLUMN "reconciliation_status" TEXT NOT NULL DEFAULT 'single_source',
  ADD COLUMN "reconciliation_reason" TEXT;

ALTER TABLE "ipo_issues"
  ADD CONSTRAINT "ipo_issues_provenance_check" CHECK (length("provenance") > 0),
  ADD CONSTRAINT "ipo_issues_reconciliation_status_check"
    CHECK ("reconciliation_status" IN ('confirmed', 'single_source', 'conflict', 'missing'));

CREATE INDEX "ipo_issues_reconciliation_status_idx" ON "ipo_issues"("reconciliation_status");

ALTER TABLE "ipo_issues" DROP CONSTRAINT "ipo_issues_exchanges_array";
ALTER TABLE "ipo_issues"
  ADD CONSTRAINT "ipo_issues_exchanges_array" CHECK (jsonb_typeof("exchanges") = 'array');

CREATE TABLE "ipo_issue_sources" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "issue_id" UUID NOT NULL,
  "source" TEXT NOT NULL,
  "source_id" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'present',
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL,
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL,
  "missing_since" TIMESTAMPTZ(6),
  "observed" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_issue_sources_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_issue_sources_issue_fk" FOREIGN KEY ("issue_id") REFERENCES "ipo_issues"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_issue_sources_status_check" CHECK ("status" IN ('present', 'missing')),
  CONSTRAINT "ipo_issue_sources_missing_check" CHECK (
    ("status" = 'missing' AND "missing_since" IS NOT NULL) OR
    ("status" = 'present' AND "missing_since" IS NULL)
  ),
  CONSTRAINT "ipo_issue_sources_identity_check" CHECK (length("source") > 0 AND length("source_id") > 0),
  CONSTRAINT "ipo_issue_sources_observed_object" CHECK (jsonb_typeof("observed") = 'object')
);

CREATE UNIQUE INDEX "ipo_issue_sources_issue_source_unique" ON "ipo_issue_sources"("issue_id", "source");
CREATE UNIQUE INDEX "ipo_issue_sources_source_source_id_unique" ON "ipo_issue_sources"("source", "source_id");
CREATE INDEX "ipo_issue_sources_source_status_idx" ON "ipo_issue_sources"("source", "status");

INSERT INTO "ipo_issue_sources" (
  "issue_id", "source", "source_id", "status", "first_seen_at", "last_seen_at", "observed", "created_at", "updated_at"
)
SELECT
  "id",
  'rahulgokhale-ipos-v1',
  "source_id",
  'present',
  "first_seen_at",
  "last_seen_at",
  jsonb_build_object(
    'name', "name",
    'board', "board",
    'openDate', "open_date"::text,
    'closeDate', "close_date"::text,
    'priceMin', CASE WHEN jsonb_typeof("price_band") = 'object' THEN "price_band"->'min' ELSE NULL END,
    'priceMax', CASE WHEN jsonb_typeof("price_band") = 'object' THEN "price_band"->'max' ELSE NULL END
  ),
  "created_at",
  "updated_at"
FROM "ipo_issues"
ON CONFLICT DO NOTHING;

UPDATE "ipo_issues"
SET "reconciliation_reason" = 'ONLY_RAHULGOKHALE'
WHERE "reconciliation_reason" IS NULL;
