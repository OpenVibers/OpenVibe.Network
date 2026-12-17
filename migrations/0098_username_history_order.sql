-- phase: expand
-- Staff readers use (user_id, id < last_id) with a hard page size, never OFFSET.
-- On large installations prebuild this index CONCURRENTLY outside the migration transaction.
CREATE INDEX IF NOT EXISTS username_history_page ON username_history(user_id, id DESC);
