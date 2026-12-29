-- phase: expand
-- Plan 372: the AI run a retry may replay (its idempotency key, a hash of what was sent and when, in ms) is kept with the
-- account instead of in the process, so a restart between a send that got no final answer and its retry replays that run
-- instead of paying for a second one. Cleared on a final answer; it holds no title and no answer.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_pending_key text COLLATE "C";
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_pending_hash text COLLATE "C";
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_ai_pending_at bigint;
