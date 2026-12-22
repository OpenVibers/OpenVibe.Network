-- phase: expand
-- Plan 372: the person can review when an agent last read their history. One row per account, no new table:
-- when, how many items, and how many reads in all. Nothing about the agent or the items is kept here.
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_read_at text COLLATE "C";
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_read_items bigint NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS history_agents_reads bigint NOT NULL DEFAULT 0;
