CREATE TABLE "ipo_analysis_claims" (
  "dedupe_key" TEXT NOT NULL,
  "document_id" UUID NOT NULL,
  "document_version" TEXT NOT NULL,
  "prompt_version" TEXT NOT NULL,
  "locked_by" TEXT NOT NULL,
  "locked_until" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_analysis_claims_pkey" PRIMARY KEY ("dedupe_key"),
  CONSTRAINT "ipo_analysis_claims_lease_check" CHECK ("locked_until" > "created_at" AND length("locked_by") > 0)
);

CREATE INDEX "ipo_analysis_claims_doc_idx" ON "ipo_analysis_claims"("document_id", "document_version");
