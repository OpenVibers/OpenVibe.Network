-- phase: expand
-- Internal receipt of Fun quests/plans that were actually served in GET /api/v1/feed/public, so when a
-- previously-public row later becomes unlisted, restricted, hidden or cancelled the feed can send an explicit
-- withdrawal to OpenVibe.Network. Only the kind and row id are stored (never title/text/personal data).
CREATE TABLE IF NOT EXISTS fun_feed_publications (
    kind       text NOT NULL CHECK (kind IN ('quest', 'plan')),
    source_id  text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, source_id)
);
