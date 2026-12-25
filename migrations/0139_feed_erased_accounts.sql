-- phase: migrate
-- An erased account's cards leave the network feed (audit 12-24): erasure (server/identity/account-data.js) now deletes
-- them in its own transaction, and this removes what accounts erased before that kept: their feed cards (a Live
-- "<name> went live: …" card kept the old name in its title), the saved place of a removed Today card of theirs, and
-- the handles and Quest checks that named them. Idempotent.
DELETE FROM feed_today_tombstones t USING feed_items f, users u
 WHERE f.source_service = 'today' AND f.source_type = 'event' AND f.source_id = t.source_id
   AND u.subject_id = f.actor_subject AND u.deleted_at IS NOT NULL;
DELETE FROM feed_items f USING users u WHERE u.subject_id = f.actor_subject AND u.deleted_at IS NOT NULL;
DELETE FROM feed_channel_people p USING users u WHERE u.subject_id = p.subject_id AND u.deleted_at IS NOT NULL;
DELETE FROM feed_quest_people q USING users u WHERE u.subject_id = q.subject AND u.deleted_at IS NOT NULL;
