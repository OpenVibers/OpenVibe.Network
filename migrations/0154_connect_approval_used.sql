-- phase: expand
-- An approval runs one action: the wait that sees it approved spends it (used_at), so a resumed request with the
-- same input digest (server/connect/approvals.js) never reuses an approval that already ran. Rows approved before
-- this column existed already ran, so they count as spent. Additive: an older release never reads it.
ALTER TABLE connect_approvals ADD COLUMN IF NOT EXISTS used_at text COLLATE "C";
UPDATE connect_approvals SET used_at = COALESCE(decided_at, created_at) WHERE state = 'approved' AND used_at IS NULL;
CREATE INDEX IF NOT EXISTS connect_approvals_resume_idx ON connect_approvals (subject, caller_id, app, action, input_digest);
