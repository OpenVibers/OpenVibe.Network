-- phase: expand
-- Leased items (12-09, memberships: Plus and Pro unlock looks while you are a member). An instance may end: expires_at
-- (ISO-8601, UTC) is when; NULL is forever, as every instance until now. An instance past its end is not owned: the
-- reads leave it out from that moment, and the sweep (store.expireLeases) marks it revoked, unequips it and writes the
-- ledger, so nothing a person no longer holds stays on them.
ALTER TABLE inventory_instances ADD COLUMN IF NOT EXISTS expires_at text COLLATE "C";
CREATE INDEX IF NOT EXISTS inventory_instances_leases ON inventory_instances (expires_at) WHERE state = 'owned' AND expires_at IS NOT NULL;
