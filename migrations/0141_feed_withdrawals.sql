-- phase: expand
-- A withdrawal that sticks (plan 30 W3-FEED-02, review of #1595). Wiki's gate can hold a published public page back (its
-- wiki.page.* event is internal), yet Wiki's public search still returns the page as published and public, and a read
-- fetched before a deletion can be written after it. Without a record of the withdrawal, the next read put the card
-- back. withdrawn_at is the withdrawal event's own time: a read never clears it, a public event older than it does not
-- either; Wiki's next public event for the page (published again, approved, public again) does. listed_at is the newest
-- public event's time for a Wiki page or a Blog post: a withdrawal older than it (delivered late, after the producer
-- listed the thing again) changes nothing.
--
-- Expand only: an older release never reads this table, and a page with no row here is not withdrawn (as before).
CREATE TABLE IF NOT EXISTS feed_withdrawals (
    source_service text COLLATE "C" NOT NULL,
    source_type    text COLLATE "C" NOT NULL,
    source_id      text COLLATE "C" NOT NULL,
    withdrawn      boolean NOT NULL DEFAULT false,
    withdrawn_at   timestamptz,
    listed_at      timestamptz,
    updated_at     timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_service, source_type, source_id)
);
