-- phase: migrate
-- One card for one Wiki page (plan 30 W3-FEED-02, review of #1595). Wiki's Events topics wrote wiki/post/<page id> and
-- the Wiki search read wiki/page/<page id>, so a page could have two rows. Both now write wiki/page/<page id>
-- (server/feed/store.js folds an old wiki/post row on the next write); this folds the rows already there. Where both
-- exist, the wiki/page row keeps its words and takes the wiki/post row's text when it has none. Idempotent.
UPDATE feed_items p SET text = q.text
  FROM feed_items q
 WHERE p.source_service = 'wiki' AND p.source_type = 'page'
   AND q.source_service = 'wiki' AND q.source_type = 'post' AND q.source_id = p.source_id
   AND COALESCE(p.text, '') = '' AND COALESCE(q.text, '') <> '';
DELETE FROM feed_items q
 USING feed_items p
 WHERE q.source_service = 'wiki' AND q.source_type = 'post'
   AND p.source_service = 'wiki' AND p.source_type = 'page' AND p.source_id = q.source_id;
UPDATE feed_items SET source_type = 'page', updated_at = now()
 WHERE source_service = 'wiki' AND source_type = 'post';
