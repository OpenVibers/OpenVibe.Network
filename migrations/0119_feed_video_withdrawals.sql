-- phase: expand
-- Keys explicitly withdrawn by a site's own HTTP feed (today only media-hub videos with public Events cards).
-- A delayed public event for the same key must not resurrect the card after the feed's withdrawal; a later
-- item/restored entry from the feed clears the marker when the thing is public again.
CREATE TABLE IF NOT EXISTS feed_video_withdrawals (
    source_id    text COLLATE "C" PRIMARY KEY,
    withdrawn_at timestamptz NOT NULL DEFAULT now()
);
