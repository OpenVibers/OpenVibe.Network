-- phase: expand
-- An OpenCoins idempotency key belongs to the app that sent it (server/coins/wallet.js): two apps may use the same key
-- text, each its own ledger row. A row without an app_id counts as the app ''. The per-app index is built before the
-- ledger-wide constraint goes, so a key is never unguarded; rows from before stay unique under it (they were unique
-- ledger-wide). A release from before this change still finds its own rows by key.
CREATE UNIQUE INDEX IF NOT EXISTS coin_transactions_app_key ON coin_transactions ((COALESCE(app_id, '')), idempotency_key);
ALTER TABLE coin_transactions DROP CONSTRAINT IF EXISTS coin_transactions_idempotency_key_key;
