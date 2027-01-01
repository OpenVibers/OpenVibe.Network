-- phase: expand
-- The OpenVibe exit (server/link/exit.js, owner-asks cloud-browsers-0101 §2-3): a desk on a machine that does not lend
-- its own internet connection, opened for someone other than its owner, goes out only through an official machine lent
-- to everybody and listed here as an exit, or waits. exit_only marks such a session (set by the desk host's plan read),
-- so a later settle without the host never sends it out through the home's line.
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS exit_only BOOLEAN NOT NULL DEFAULT false;
-- Bytes through a shared exit, counted as they flow (the exit Link reserves before it sends): one row per UTC day for
-- each person ('person', usr_…) and for each exit ('exit', lnk_…). A person's rows are in their export and go with the
-- account; rows older than two days are deleted on the next reservation.
CREATE TABLE IF NOT EXISTS link_exit_usage (
    day TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('person', 'exit')),
    holder TEXT NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (day, scope, holder)
);
-- Off, no exit, 2 GB a person a day, 20 GB an exit a day. The owner turns it on once the abuse log is there too.
INSERT INTO site_settings (key, value, type) VALUES ('link_exit_enabled', 'false', 'boolean') ON CONFLICT (key) DO NOTHING;
INSERT INTO site_settings (key, value, type) VALUES ('link_exit_nodes', '', 'string') ON CONFLICT (key) DO NOTHING;
INSERT INTO site_settings (key, value, type) VALUES ('link_exit_person_daily_bytes', '2000000000', 'number') ON CONFLICT (key) DO NOTHING;
INSERT INTO site_settings (key, value, type) VALUES ('link_exit_daily_bytes', '20000000000', 'number') ON CONFLICT (key) DO NOTHING;
