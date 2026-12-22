-- phase: expand
-- Topic follows for feed alerts (media brain, R1220-0931-3): a person follows a topic slug and
-- is notified (once per item) when a public feed item carrying that topic is published. Follows
-- are the person's own choices; alerts go through the notification service, so per-category
-- preferences, blocks and quiet hours apply exactly as for any other notification.
CREATE TABLE IF NOT EXISTS topic_follows (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, topic)
);
CREATE INDEX IF NOT EXISTS topic_follows_topic_idx ON topic_follows (topic, user_id);
