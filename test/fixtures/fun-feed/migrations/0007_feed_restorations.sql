-- phase: expand
-- Remember that a previously-served row became non-public (and was explicitly withdrawn from Network) so a later
-- republication can be announced as restored even when the row is outside the current page limit. Internal flag only.
ALTER TABLE fun_feed_publications
    ADD COLUMN IF NOT EXISTS withdrawn boolean NOT NULL DEFAULT false;
