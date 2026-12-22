CREATE TABLE "ipo_document_pdfs" (
  "document_id" UUID NOT NULL,
  "sha256" TEXT NOT NULL,
  "byte_size" INTEGER NOT NULL,
  "bytes" BYTEA NOT NULL,
  "stored_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_document_pdfs_pkey" PRIMARY KEY ("document_id"),
  CONSTRAINT "ipo_document_pdfs_document_fk" FOREIGN KEY ("document_id") REFERENCES "ipo_documents"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_document_pdfs_hash_check" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "ipo_document_pdfs_size_check" CHECK ("byte_size" > 0 AND "byte_size" <= 26214400 AND octet_length("bytes") = "byte_size")
);

ALTER TABLE "ipo_documents"
  ADD COLUMN "analysis_error_code" TEXT,
  ADD COLUMN "analysis_error_version" TEXT;

ALTER TABLE "ipo_analyses"
  ADD COLUMN "input_mode" TEXT NOT NULL DEFAULT 'excerpts',
  ADD COLUMN "coverage" JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN "dedupe_key" TEXT;

ALTER TABLE "ipo_analyses"
  ADD CONSTRAINT "ipo_analyses_input_mode_check" CHECK ("input_mode" IN ('excerpts', 'full_pdf')),
  ADD CONSTRAINT "ipo_analyses_coverage_object" CHECK (jsonb_typeof("coverage") = 'object');

CREATE UNIQUE INDEX "ipo_analyses_dedupe_key_key" ON "ipo_analyses"("dedupe_key");
