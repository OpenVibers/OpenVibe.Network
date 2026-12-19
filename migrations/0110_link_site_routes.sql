-- phase: expand
-- Per-site routes for your agents' browsing (the owner, 12-19: the opposite of "Sites that should use OpenVibe's
-- address": sites that should use yours, or a specific machine). site_routes is a list of {site, via}: via 'home' is
-- your computer's internet (whichever of your machines is online), via 'lnk_…' one machine of yours. A site listed here
-- goes that way even while the main switch is off; excluded_sites still wins for a site in both (the API refuses that).
-- A desk that needs a machine other than its main route gets one extra session per machine (link_egress_route_sessions),
-- renewed and ended with the desk's own session.
ALTER TABLE link_egress_settings ADD COLUMN IF NOT EXISTS site_routes JSONB NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS link_egress_route_sessions (
    session_id TEXT PRIMARY KEY,
    parent_session TEXT NOT NULL REFERENCES link_egress_sessions(session_id),
    node_id TEXT NOT NULL REFERENCES platform_node_principals(id),
    credential_hash TEXT NOT NULL,
    expires_at BIGINT NOT NULL,
    ended BOOLEAN NOT NULL DEFAULT false,
    UNIQUE (parent_session, node_id)
);
CREATE INDEX IF NOT EXISTS link_egress_route_sessions_parent ON link_egress_route_sessions(parent_session);
