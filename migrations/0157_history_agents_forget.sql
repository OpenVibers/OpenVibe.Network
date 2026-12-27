-- phase: expand
-- Plan 372: the forget signal. Each time the person stops agent access, pauses their history or removes any of it, the
-- count goes up by one and the time is kept; an agent drops whatever it kept from reads with a lower count.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_forget_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_forget_at text COLLATE "C";
-- Reads made before this release carried no count, and a stop or a clear before it left no mark. Nor can the reads
-- be told apart: agents read from 2026-11-09 (#760), but a read left a mark only from 2026-12-22 (0128), so an
-- account read in between, then turned off or cleared, looks like one never read. Every account there is now starts
-- at 1, so anything an agent kept from a read before this release is dropped once.
UPDATE users SET history_agents_forget_seq = 1, history_agents_forget_at = ov_now()
    WHERE history_agents_forget_seq = 0;
