-- phase: expand
-- Topic alerts, second review round on #1555 (media brain, R1220-0931-3).
--
-- topic_alert_done: which topics of one canonical item (its normalised address, or its source key when the address is
-- shared by many items) have been fully processed. Every collector that records the item asks again — a replay, a
-- re-read, a second collector bringing the item's tags — and only topics not yet done are processed; a pass with a
-- failed recipient records nothing, so the next sighting retries it. Holds no person.
CREATE TABLE IF NOT EXISTS topic_alert_done (
    item_key TEXT NOT NULL,
    topic TEXT NOT NULL,
    done_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (item_key, topic)
);

-- feed_item_authors: the verified author of a source item that is published later by its service (a scheduled Blog
-- post is published by service:blog): blog.post.created names the person in its signed envelope's actor. Used only for
-- the author's own self-skip and recipients' block checks; never shown. Swept with the person on account erasure.
CREATE TABLE IF NOT EXISTS feed_item_authors (
    source_service TEXT NOT NULL,
    source_type TEXT NOT NULL,
    source_id TEXT NOT NULL,
    actor_subject TEXT NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (source_service, source_type, source_id)
);
CREATE INDEX IF NOT EXISTS feed_item_authors_subject_idx ON feed_item_authors (actor_subject);
