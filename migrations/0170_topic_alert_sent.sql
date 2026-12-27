-- phase: expand
-- One topic alert per recipient per canonical item (media brain, R1220-0931-3; review round on
-- #1555): the claim ledger alertTopicItem writes before creating a notice, so replays, several
-- matched topics, concurrent publishers and partial failures cannot double-notify. A claim whose
-- notice creation threw is removed again (retry can re-alert); a claim whose creation was
-- deliberately suppressed (preference off, author blocked) stays processed.
CREATE TABLE IF NOT EXISTS topic_alert_sent (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, item_key)
);
