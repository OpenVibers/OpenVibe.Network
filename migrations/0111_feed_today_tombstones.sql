-- phase: expand
-- Removed pre-rollout Today cards keep a private tombstone on Network so reconciliation can restore the card at its
-- original position if the event becomes public again outside Today's upcoming page (and without a Today receipt).
-- The card copy is internal only and is deleted as soon as a card exists again.
CREATE TABLE IF NOT EXISTS feed_today_tombstones (
    source_id text COLLATE "C" PRIMARY KEY,
    card jsonb NOT NULL,
    removed_at timestamptz NOT NULL DEFAULT now()
);
