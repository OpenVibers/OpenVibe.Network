-- phase: migrate
-- Creator analytics of accounts erased before erasure deleted them (server/analytics/creators.js): their stream
-- titles, times and counts go now, as erasure deletes them from here on. Idempotent.
DELETE FROM creator_streams c
WHERE EXISTS (SELECT 1 FROM users u WHERE u.subject_id = c.creator_subject AND u.deleted_at IS NOT NULL);
