-- phase: expand
-- "Use my public posts for AI training" (Contracts 0.494.0, network.ai_training.changed@1): on until the person turns it
-- off. Every account, those made before this column too, starts on at revision 0; each change raises the revision by
-- one, the same counter the event and POST /internal/ai-training/check carry. An older release ignores both columns.
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_training_opt_out boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_training_revision bigint NOT NULL DEFAULT 0 CHECK (ai_training_revision >= 0);
