-- phase: expand
-- Internal receipt of Rent listings actually served in GET /api/v1/feed/public, so a previously-public listing
-- that later becomes hidden, removed or expired can be explicitly withdrawn from OpenVibe.Network. Only the
-- listing id is stored (never title/description/location/price/contact/owner data).
CREATE TABLE IF NOT EXISTS rent_feed_publications (
    source_id  text COLLATE "C" PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);
