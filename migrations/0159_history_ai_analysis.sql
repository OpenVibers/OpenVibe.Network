-- phase: expand
-- Plan 372: AI analysis of recent history is a choice of its own, off until the person turns it on. Only when the last
-- analysis ran and how many titles it looked at are kept; the titles sent and the answer are not.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_allowed bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_read_at text COLLATE "C";
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_read_items bigint NOT NULL DEFAULT 0;
