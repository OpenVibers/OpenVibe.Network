-- phase: migrate
-- An erased account keeps nothing in Connect: erasure (server/identity/account-data.js) now removes it in its own
-- transaction, and this removes what accounts erased before that kept: their sealed app logins, their callers and keys
-- (connect_grants goes with them, ON DELETE CASCADE), their approvals, standing rules, call log and daily counters.
-- Idempotent.
DELETE FROM connect_credentials c USING users u WHERE u.subject_id = c.subject AND u.deleted_at IS NOT NULL;
DELETE FROM connect_callers c USING users u WHERE u.subject_id = c.subject AND u.deleted_at IS NOT NULL;
DELETE FROM connect_approvals a USING users u WHERE u.subject_id = a.subject AND u.deleted_at IS NOT NULL;
DELETE FROM connect_rules r USING users u WHERE u.subject_id = r.subject AND u.deleted_at IS NOT NULL;
DELETE FROM connect_log l USING users u WHERE u.subject_id = l.subject AND u.deleted_at IS NOT NULL;
DELETE FROM connect_usage_daily d USING users u WHERE u.subject_id = d.subject AND u.deleted_at IS NOT NULL;
