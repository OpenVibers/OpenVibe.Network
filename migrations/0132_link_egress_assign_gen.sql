-- phase: expand
-- Network#1572: egress credentials settle atomically per assignment. assign_gen
-- only ever advances (a settle that changes the node or the key, a reopen after
-- a stop or expiry, a removed and re-added route), so no credential is issued
-- twice and overlapping refreshes settle to one credential. link_egress_meta
-- persists the fallback derivation key generated when no secret is configured,
-- keeping unchanged refreshes stable. (Numbered after main's 0127: the runner refuses a migration
-- older than an applied one, and open pull requests hold 0128-0131.)
ALTER TABLE link_egress_sessions ADD COLUMN assign_gen BIGINT NOT NULL DEFAULT 0;
ALTER TABLE link_egress_route_sessions ADD COLUMN assign_gen BIGINT NOT NULL DEFAULT 0;
CREATE TABLE link_egress_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
);
