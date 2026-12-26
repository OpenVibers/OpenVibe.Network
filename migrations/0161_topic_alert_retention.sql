-- phase: expand
-- Topic alerts, third review round on #1555 (media brain, R1220-0931-3).
--
-- topic_alert_retry: an item whose alert pass failed a recipient (the notice creation threw). For RETRY_MS after the first
-- failure a later sighting retries the pass even once the item is older than the freshness window. An item key and a
-- time only; holds no person.
CREATE TABLE IF NOT EXISTS topic_alert_retry (
    item_key TEXT PRIMARY KEY,
    first_failed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS topic_alert_retry_failed_idx ON topic_alert_retry (first_failed_at);

-- The hourly sweep (topic-alerts.js sweep, from NotificationService.maintenance) forgets claims and done topics after
-- their retention; these indexes keep it off a full scan.
CREATE INDEX IF NOT EXISTS topic_alert_sent_created_idx ON topic_alert_sent (created_at);
CREATE INDEX IF NOT EXISTS topic_alert_done_done_idx ON topic_alert_done (done_at);
