-- phase: expand
-- The abuse log of the OpenVibe exit (server/link/exit.js, owner-asks cloud-browsers-0101 §2): one row for each stream a
-- shared exit carried for a person, written as the exit reserves its bytes, so a complaint about the exit's address names
-- one session and one person. Private: only staff who handle abuse read it. Kept 30 days after the stream's last bytes,
-- in the person's export, erased with the account, unless a complaint holds the row (held_for), then until it is settled.
CREATE TABLE IF NOT EXISTS link_exit_log (
    session_id TEXT NOT NULL,
    stream_id TEXT NOT NULL,
    owner_subject TEXT NOT NULL,
    exit_node TEXT NOT NULL,
    site_host TEXT NOT NULL,
    site_port INTEGER NOT NULL CHECK (site_port IN (80, 443)),
    started_at BIGINT NOT NULL,
    last_at BIGINT NOT NULL,
    ended_at BIGINT,
    bytes BIGINT NOT NULL DEFAULT 0,
    held_for TEXT,
    held_at BIGINT,
    PRIMARY KEY (session_id, stream_id)
);
CREATE INDEX IF NOT EXISTS link_exit_log_owner_idx ON link_exit_log (owner_subject, started_at);
CREATE INDEX IF NOT EXISTS link_exit_log_time_idx ON link_exit_log (exit_node, started_at);
-- The desk host's Link node, from its own plan read (egress.js self /egress/desks/:desk, checked with Bot there), so
-- Bot's read of the same desk's plan (internal /egress/desk-plans/:session) asks Bot about the same host.
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS host_node TEXT;
