-- phase: migrate
-- A deleted account keeps no email address: erasure (server/identity/account-data.js) now removes the account's
-- account_emails rows in its own transaction, and this removes what accounts erased before that kept, so their
-- addresses can be verified on another account again. Their per-app grants (account_email_grants) and pending
-- verification links go with them (ON DELETE CASCADE). Only erasure sets users.deleted_at. Idempotent.
DELETE FROM account_emails ae USING users u WHERE u.id = ae.user_id AND u.deleted_at IS NOT NULL;
