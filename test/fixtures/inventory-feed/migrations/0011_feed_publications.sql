-- phase: expand
-- Internal receipt of Inventory definitions actually served in GET /api/v1/feed/public, so a retired/deleted
-- definition is explicitly withdrawn from OpenVibe.Network's public feed (including oldest/last/empty/below-page
-- cases and ETag/304 refreshes) and a republished one outside the page can be restored at its original clock.
-- Only the definition id and whether its withdrawal was announced are stored (never name/text/rarity/art).
CREATE TABLE IF NOT EXISTS inventory_feed_publications (
    source_id  text COLLATE "C" PRIMARY KEY,
    withdrawn  boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
