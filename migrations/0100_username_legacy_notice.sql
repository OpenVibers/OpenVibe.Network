-- phase: expand
-- The old display text stays private and is never in an identity event or public lookup.
ALTER TABLE username_legacy_display ADD COLUMN acknowledged_at text;
