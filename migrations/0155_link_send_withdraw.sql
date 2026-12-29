-- phase: expand
-- Link Send: the sender can withdraw an item the receiving machine has not accepted yet. A withdrawn row keeps its id
-- (so a repeated withdraw answers the same) but loses its ciphertext. The release before this one never writes
-- 'withdrawn' and only ever reads 'pending' items, so it skips these rows.
ALTER TABLE link_send_items DROP CONSTRAINT IF EXISTS link_send_items_state_check;
ALTER TABLE link_send_items ADD CONSTRAINT link_send_items_state_check
    CHECK (state IN ('pending', 'accepted', 'declined', 'withdrawn'));
