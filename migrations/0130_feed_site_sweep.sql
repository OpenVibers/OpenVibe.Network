-- phase: expand
-- A site's feed needs no withdrawal receipts (server/feed/site-feeds.js, 12-21). `via` marks the rows the site-feed
-- reader stored ('site'), so a list that says `complete: true` removes only what that reader put there and never a
-- card Network made itself (Report's numbers, Live's streams, Today's events). `checked_at` is when the slow sweep last
-- asked a row's own address on its site, so each row is asked at most once a day. Both start empty.
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS via text COLLATE "C";
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS checked_at timestamptz;
