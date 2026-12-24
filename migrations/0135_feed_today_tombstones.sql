-- phase: expand
-- Removed Today cards keep only their original feed position (source id, original feed id and occurrence time), never
-- their title, description, URL or actor. The position lets either reader restore the card in place while it may
-- become public again, and the row is purged when the card exists again or the source permanently removes the event.
CREATE TABLE IF NOT EXISTS feed_today_tombstones (
    source_id text COLLATE "C" PRIMARY KEY,
    feed_id bigint,
    occurred_at timestamptz NOT NULL,
    removed_at timestamptz NOT NULL DEFAULT now()
);
