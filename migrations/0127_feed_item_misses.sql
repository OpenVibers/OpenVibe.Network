-- phase: expand
-- A feed row a site's list stopped naming is removed only after two reads in a row missed it (plan card 31, SRC-01:
-- a single bad read must not remove a row). Each first miss is kept here, so a restart does not forget it, and it is
-- written in the same transaction as the read: a read that rolls back leaves no receipt. A row the list names again
-- loses its receipt; a removed row takes its receipt with it. No person's data: a feed row id and two times.
CREATE TABLE IF NOT EXISTS feed_item_misses (
    item_id bigint PRIMARY KEY REFERENCES feed_items (id) ON DELETE CASCADE,
    misses integer NOT NULL DEFAULT 1,
    first_missed_at timestamptz NOT NULL DEFAULT now(),
    last_missed_at timestamptz NOT NULL DEFAULT now()
);
