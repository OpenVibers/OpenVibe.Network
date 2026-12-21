-- phase: expand
-- Network#1572: egress credentials settle atomically per assignment. assign_gen
-- advances on every settle that changes the assigned node (or the key), so
-- A->B->A never reuses the first credential and overlapping refreshes settle
-- to one credential. link_egress_meta persists the fallback derivation key
-- generated when no secret is configured, keeping unchanged refreshes stable.
ALTER TABLE link_egress_sessions ADD COLUMN assign_gen BIGINT NOT NULL DEFAULT 0;
ALTER TABLE link_egress_route_sessions ADD COLUMN assign_gen BIGINT NOT NULL DEFAULT 0;
CREATE TABLE link_egress_meta (
    k TEXT PRIMARY KEY,
    v TEXT NOT NULL
);
