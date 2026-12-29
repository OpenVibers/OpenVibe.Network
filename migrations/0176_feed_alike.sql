-- phase: expand
-- Pastes alike (OpenVibe.Community #819): Community's GET /api/v1/activity gives each paste `alike: { key, count }` or
-- null, one key for pastes that say the same thing (thirteen invite codes for one product). The feed shows the newest
-- row of a key as one card, "12 more like this"; the others stay stored. NULL: no mark (every row from before this).
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS alike_key text COLLATE "C";
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS alike_count integer;
CREATE INDEX IF NOT EXISTS feed_items_alike ON feed_items (alike_key, occurred_at DESC, id DESC) WHERE alike_key IS NOT NULL;
