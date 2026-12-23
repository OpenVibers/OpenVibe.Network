-- phase: expand
-- Plan 372: the forget signal. Each time the person stops agent access, pauses their history or removes any of it, the
-- count goes up by one and the time is kept; an agent drops whatever it kept from reads with a lower count.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_forget_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_forget_at text COLLATE "C";
-- Reads made before this release carried no count, and a stop or a clear before it left no mark: every account an
-- agent has read starts at 1, so anything an agent kept from those reads is dropped once.
UPDATE users SET history_agents_forget_seq = 1, history_agents_forget_at = ov_now()
    WHERE history_agents_read_at IS NOT NULL AND history_agents_forget_seq = 0;
