-- phase: expand
-- A site's feed needs no withdrawal receipts (server/feed/site-feeds.js, 12-21). `via` marks the rows the site-feed
-- reader stored ('site'), so a list that says `complete: true` removes only what that reader put there and never a
-- card Network made itself (Report's numbers, Live's streams, Today's events). `checked_at` is when the slow sweep last
-- asked a row's own address on its site, so each row is asked at most once a day. `gone_at` is when that address first
-- answered 404/410: one answer removes nothing (SRC-01), a second one an hour or more later does, and any other answer or
-- a rewrite of the row clears it. All three start empty. A span (feed_source_spans, 0137) with a `via` covers only the
-- rows that reader alone stored: a `complete: true` list answers for no other row; NULL keeps 0137's meaning.
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS via text COLLATE "C";
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS checked_at timestamptz;
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS gone_at timestamptz;
ALTER TABLE feed_source_spans ADD COLUMN IF NOT EXISTS via text COLLATE "C";
