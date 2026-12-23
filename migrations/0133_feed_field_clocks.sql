-- phase: expand
-- Each of a feed card's words keeps its own clock (plan 30 W3-FEED-02, review of #1595): title_at is when the stored
-- title was true at the source, text_at the same for the text; content_at (0132) stays the clock of everything else. A
-- write older than one field's clock leaves that field alone but still sets the fields it is newer for, so a newer update
-- that left the text out cannot shut out an older one that cleared it, and the order writes arrive in never decides the
-- card. A null clock (every row before this) takes the next write, as before.
--
-- Expand only: an older release never reads these columns.
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS title_at timestamptz;
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS text_at timestamptz;
