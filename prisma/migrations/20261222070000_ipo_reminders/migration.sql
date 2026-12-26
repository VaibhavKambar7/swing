CREATE TABLE "ipo_follows" (
  "owner_key" TEXT NOT NULL,
  "issue_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_follows_pkey" PRIMARY KEY ("owner_key", "issue_id"),
  CONSTRAINT "ipo_follows_issue_fk" FOREIGN KEY ("issue_id") REFERENCES "ipo_issues"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_follows_owner_check" CHECK (length("owner_key") > 0)
);
CREATE INDEX "ipo_follows_issue_idx" ON "ipo_follows"("issue_id");

CREATE TABLE "ipo_reminder_events" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "issue_id" UUID NOT NULL,
  "event_type" TEXT NOT NULL,
  "event_day" DATE NOT NULL,
  "schedule_version" TEXT NOT NULL,
  "dedupe_key" TEXT NOT NULL,
  "board" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "detail" TEXT NOT NULL,
  "open_date" DATE NOT NULL,
  "close_date" DATE NOT NULL,
  "source_conflict" BOOLEAN NOT NULL DEFAULT false,
  "reconciliation_status" TEXT NOT NULL,
  "reconciliation_reason" TEXT,
  "scheduled_for" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expired_at" TIMESTAMPTZ(6),
  CONSTRAINT "ipo_reminder_events_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ipo_reminder_events_issue_fk" FOREIGN KEY ("issue_id") REFERENCES "ipo_issues"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_reminder_events_type_check" CHECK ("event_type" IN ('new_dated_issue', 'date_changed', 'opens_tomorrow', 'closes_today')),
  CONSTRAINT "ipo_reminder_events_board_check" CHECK ("board" IN ('Mainboard', 'SME')),
  CONSTRAINT "ipo_reminder_events_conflict_check" CHECK ("reconciliation_status" IN ('confirmed', 'single_source', 'conflict', 'missing')),
  CONSTRAINT "ipo_reminder_events_date_order" CHECK ("open_date" <= "close_date"),
  CONSTRAINT "ipo_reminder_events_identity_check"
    CHECK (length("schedule_version") > 0 AND length("dedupe_key") > 0 AND length("title") > 0 AND length("detail") > 0)
);
CREATE UNIQUE INDEX "ipo_reminder_events_dedupe_key_key" ON "ipo_reminder_events"("dedupe_key");
CREATE INDEX "ipo_reminder_events_board_day_idx" ON "ipo_reminder_events"("board", "event_day", "scheduled_for");
CREATE INDEX "ipo_reminder_events_issue_expiry_idx" ON "ipo_reminder_events"("issue_id", "event_type", "expired_at");

CREATE TABLE "ipo_reminder_read_states" (
  "owner_key" TEXT NOT NULL,
  "event_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_reminder_read_states_pkey" PRIMARY KEY ("owner_key", "event_id"),
  CONSTRAINT "ipo_reminder_read_states_event_fk" FOREIGN KEY ("event_id") REFERENCES "ipo_reminder_events"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_reminder_read_states_owner_check" CHECK (length("owner_key") > 0)
);
CREATE INDEX "ipo_reminder_read_states_owner_idx" ON "ipo_reminder_read_states"("owner_key", "read_at");

CREATE TABLE "ipo_issue_reminder_states" (
  "issue_id" UUID NOT NULL,
  "board" TEXT NOT NULL,
  "schedule_version" TEXT NOT NULL,
  "open_date" DATE NOT NULL,
  "close_date" DATE NOT NULL,
  "reconciliation_status" TEXT NOT NULL,
  "reconciliation_reason" TEXT,
  "baseline_at" TIMESTAMPTZ(6) NOT NULL,
  "last_evaluated_at" TIMESTAMPTZ(6) NOT NULL,
  CONSTRAINT "ipo_issue_reminder_states_pkey" PRIMARY KEY ("issue_id"),
  CONSTRAINT "ipo_issue_reminder_states_issue_fk" FOREIGN KEY ("issue_id") REFERENCES "ipo_issues"("id") ON DELETE NO ACTION ON UPDATE NO ACTION,
  CONSTRAINT "ipo_issue_reminder_states_board_check" CHECK ("board" IN ('Mainboard', 'SME')),
  CONSTRAINT "ipo_issue_reminder_states_status_check" CHECK ("reconciliation_status" IN ('confirmed', 'single_source', 'conflict', 'missing')),
  CONSTRAINT "ipo_issue_reminder_states_date_order" CHECK ("open_date" <= "close_date"),
  CONSTRAINT "ipo_issue_reminder_states_version_check" CHECK (length("schedule_version") > 0)
);
CREATE INDEX "ipo_issue_reminder_states_board_idx" ON "ipo_issue_reminder_states"("board");

CREATE TABLE "ipo_reminder_engine_states" (
  "key" TEXT NOT NULL,
  "baseline_at" TIMESTAMPTZ(6),
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ipo_reminder_engine_states_pkey" PRIMARY KEY ("key"),
  CONSTRAINT "ipo_reminder_engine_states_key_check" CHECK (length("key") > 0)
);
