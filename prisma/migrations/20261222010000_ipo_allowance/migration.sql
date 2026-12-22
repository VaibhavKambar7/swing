ALTER TABLE "research_allowance_uses" ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'research';
ALTER TABLE "research_allowance_uses" ADD CONSTRAINT "research_allowance_purpose" CHECK (purpose IN ('research','ipo'));
DROP INDEX "research_allowance_day_idx";
CREATE INDEX "research_allowance_day_idx" ON "research_allowance_uses"("day", "purpose", "status");
