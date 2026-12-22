CREATE TABLE "ipo_source_snapshots" (
  "source" TEXT NOT NULL,
  "source_url" TEXT NOT NULL,
  "last_attempt_at" TIMESTAMPTZ(6),
  "last_success_at" TIMESTAMPTZ(6),
  "source_updated_at" TIMESTAMPTZ(6),
  "content_hash" TEXT,
  "issue_count" INTEGER NOT NULL DEFAULT 0,
  "filing_count" INTEGER NOT NULL DEFAULT 0,
  "last_error_code" TEXT,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_source_snapshots_pkey" PRIMARY KEY ("source"),
  CONSTRAINT "ipo_source_snapshot_counts" CHECK ("issue_count" >= 0 AND "filing_count" >= 0)
);

CREATE TABLE "ipo_issues" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "source_id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "brand" TEXT,
  "board" TEXT NOT NULL,
  "exchanges" JSONB NOT NULL,
  "symbol_nse" TEXT,
  "symbol_bse" TEXT,
  "isin" TEXT,
  "face_value" DOUBLE PRECISION,
  "price_band" JSONB,
  "issue_price" JSONB,
  "lot_size" INTEGER,
  "min_investment" INTEGER,
  "shares_offered" BIGINT,
  "dates" JSONB NOT NULL,
  "open_date" DATE NOT NULL,
  "close_date" DATE NOT NULL,
  "allotment_date" DATE,
  "listing_date" DATE,
  "source_status" TEXT NOT NULL,
  "industry" TEXT,
  "about" TEXT,
  "rhp_url" TEXT,
  "drhp_url" TEXT,
  "tracker_url" TEXT,
  "first_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_issues_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_issues_source_id_key" UNIQUE ("source_id"),
  CONSTRAINT "ipo_issues_board_check" CHECK ("board" IN ('Mainboard', 'SME')),
  CONSTRAINT "ipo_issues_exchanges_array" CHECK (jsonb_typeof("exchanges") = 'array' AND jsonb_array_length("exchanges") > 0),
  CONSTRAINT "ipo_issues_dates_object" CHECK (jsonb_typeof("dates") = 'object'),
  CONSTRAINT "ipo_issues_date_order" CHECK ("open_date" <= "close_date"),
  CONSTRAINT "ipo_issues_positive_counts" CHECK (
    ("lot_size" IS NULL OR "lot_size" > 0) AND
    ("min_investment" IS NULL OR "min_investment" >= 0) AND
    ("shares_offered" IS NULL OR "shares_offered" > 0) AND
    ("face_value" IS NULL OR "face_value" > 0)
  )
);
CREATE INDEX "ipo_issues_dates_idx" ON "ipo_issues"("open_date", "close_date");

CREATE TABLE "ipo_documents" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "issue_id" UUID NOT NULL,
  "url" TEXT NOT NULL,
  "file_url" TEXT,
  "host" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "filed_on" DATE,
  "url_hash" TEXT NOT NULL,
  "is_current" BOOLEAN NOT NULL DEFAULT true,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "error_code" TEXT,
  "content_hash" TEXT,
  "content_version" TEXT,
  "extract_version" TEXT,
  "page_count" INTEGER,
  "excerpt_count" INTEGER NOT NULL DEFAULT 0,
  "excerpt_chars" INTEGER NOT NULL DEFAULT 0,
  "excerpts" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "extraction_meta" JSONB NOT NULL DEFAULT '{}'::jsonb,
  "byte_size" INTEGER,
  "fetched_at" TIMESTAMPTZ(6),
  "extracted_at" TIMESTAMPTZ(6),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_documents_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_documents_issue_url_unique" UNIQUE ("issue_id", "url_hash"),
  CONSTRAINT "ipo_documents_issue_fk" FOREIGN KEY ("issue_id") REFERENCES "ipo_issues"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_documents_status_check" CHECK ("status" IN ('pending', 'extracted', 'insufficient', 'failed')),
  CONSTRAINT "ipo_documents_counts" CHECK ("attempts" >= 0 AND "excerpt_count" >= 0 AND "excerpt_chars" >= 0 AND ("byte_size" IS NULL OR "byte_size" >= 0) AND ("page_count" IS NULL OR "page_count" >= 0)),
  CONSTRAINT "ipo_documents_excerpts" CHECK (jsonb_typeof("excerpts") = 'array' AND jsonb_typeof("extraction_meta") = 'object')
);
CREATE INDEX "ipo_documents_current_idx" ON "ipo_documents"("issue_id", "is_current");
CREATE INDEX "ipo_documents_status_idx" ON "ipo_documents"("status");

CREATE TABLE "ipo_analyses" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "document_id" UUID NOT NULL,
  "document_version" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "model" TEXT NOT NULL,
  "prompt_version" TEXT NOT NULL,
  "input_hash" TEXT NOT NULL,
  "input_snapshot" JSONB NOT NULL,
  "review_priority" TEXT NOT NULL,
  "assessment" JSONB NOT NULL,
  "evidence" JSONB NOT NULL,
  "input_tokens" INTEGER,
  "output_tokens" INTEGER,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_analyses_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_analyses_input_unique" UNIQUE ("document_id", "document_version", "provider", "model", "prompt_version", "input_hash"),
  CONSTRAINT "ipo_analyses_document_fk" FOREIGN KEY ("document_id") REFERENCES "ipo_documents"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_analyses_priority_check" CHECK ("review_priority" IN ('WORTH_A_CLOSER_LOOK', 'WATCH', 'LOW_PRIORITY')),
  CONSTRAINT "ipo_analyses_json_shapes" CHECK (jsonb_typeof("input_snapshot") = 'object' AND jsonb_typeof("assessment") = 'object' AND jsonb_typeof("evidence") = 'array'),
  CONSTRAINT "ipo_analyses_tokens" CHECK (("input_tokens" IS NULL OR "input_tokens" >= 0) AND ("output_tokens" IS NULL OR "output_tokens" >= 0))
);
CREATE INDEX "ipo_analyses_doc_version_idx" ON "ipo_analyses"("document_id", "document_version", "created_at");
