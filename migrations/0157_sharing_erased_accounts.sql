-- phase: migrate
-- Account erasure did not reach Network's sharing index (migrations/0038_sharing.sql) until this release: an account
-- erased before it still has its "shared with me" rows, the shares it made, its pending and answered transfers and
-- its @name checks. They go now, exactly as erasure deletes them from this release on
-- (server/identity/account-data.js). A tombstoned account (users.deleted_at set) is the only match, aliases folded
-- into it included (erasure tombstones those too). Idempotent; there is nothing to roll back to.
DELETE FROM share_grants
 WHERE recipient_subject IN (SELECT subject_id FROM users WHERE deleted_at IS NOT NULL AND subject_id IS NOT NULL)
    OR owner_subject IN (SELECT subject_id FROM users WHERE deleted_at IS NOT NULL AND subject_id IS NOT NULL);
DELETE FROM share_transfers
 WHERE from_subject IN (SELECT subject_id FROM users WHERE deleted_at IS NOT NULL AND subject_id IS NOT NULL)
    OR to_subject IN (SELECT subject_id FROM users WHERE deleted_at IS NOT NULL AND subject_id IS NOT NULL);
DELETE FROM share_name_checks
 WHERE user_id IN (SELECT id FROM users WHERE deleted_at IS NOT NULL);
