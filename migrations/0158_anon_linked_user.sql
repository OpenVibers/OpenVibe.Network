-- phase: expand
-- A guest joins one account, once: POST /api/auth/anon/:token/link records the account it joined, and a second account
-- holding the same guest token is refused instead of taking the guest's number and preferences too.
ALTER TABLE anon_users ADD COLUMN IF NOT EXISTS linked_user_id bigint REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE anon_users ADD COLUMN IF NOT EXISTS linked_at text COLLATE "C";
-- Guests linked before this column existed: the registered account that carries the guest's number joined it (the
-- lowest id when an earlier double link left two). The route checks users.anon_number too, for a link the previous
-- release makes while both run.
UPDATE anon_users a SET linked_user_id = (
    SELECT MIN(u.id) FROM users u WHERE u.anon_number = a.anon_number AND COALESCE(u.is_anon, 0) = 0
) WHERE a.linked_user_id IS NULL
  AND EXISTS (SELECT 1 FROM users u WHERE u.anon_number = a.anon_number AND COALESCE(u.is_anon, 0) = 0);
