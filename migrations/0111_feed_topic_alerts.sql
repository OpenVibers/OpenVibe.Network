-- phase: expand
-- Topic feed alerts (media brain item 164): opt-in follows per feed topic.
--
-- A person follows a topic (a slug like "robotics" or "go-live", one to forty lower-case letters,
-- digits and hyphens). Reading their alerts delivers the newest public feed items whose title, kind
-- or site mention every word of the topic. Only public rows reach an alert; the person's own row is
-- the only one read or written, and the row keeps just a cursor (the last feed_items id scanned), the
-- topic and the push flag — never a copy of an item, an author or anyone else's follow.
CREATE TABLE IF NOT EXISTS feed_topic_alerts (
    subject_id text COLLATE "C" NOT NULL,
    topic text COLLATE "C" NOT NULL,
    active bigint NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    notify_push bigint NOT NULL DEFAULT 1 CHECK (notify_push IN (0, 1)),
    last_item_id bigint NOT NULL DEFAULT 0,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now_iso(),
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now_iso(),
    PRIMARY KEY (subject_id, topic)
);
CREATE INDEX IF NOT EXISTS idx_feed_topic_alerts_active ON feed_topic_alerts (topic) WHERE active = 1;
