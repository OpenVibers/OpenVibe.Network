-- phase: expand
-- When a feed card's words were true at the source (plan 30 W3-FEED-02): the event's own time for a row an
-- OpenVibe.Events topic wrote, the read's time for one a collector wrote. A write older than the row's
-- content_at (an event delivered late, a write that lost a race) changes nothing, so it can neither bring
-- back old words nor move the card's time back.
--
-- Expand only: an older release never reads this column, and nothing here changes an existing row (a null
-- content_at takes the next write, as before).
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS content_at timestamptz;
