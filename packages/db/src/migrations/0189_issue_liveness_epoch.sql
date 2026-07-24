ALTER TABLE "issues"
  ADD COLUMN IF NOT EXISTS "liveness_epoch" integer DEFAULT 0 NOT NULL;
