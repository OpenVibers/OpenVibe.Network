-- phase: expand
-- Topic alerts: how many notices one person had from one topic on one day (UTC). A busy topic sends at most
-- DAILY_PER_TOPIC a day (topic-alerts.js), then one summary line, then nothing until the next day. The hourly sweep
-- forgets a day once it is over; an account's rows go with it (account-data.js).
CREATE TABLE IF NOT EXISTS topic_alert_daily (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    topic TEXT NOT NULL,
    day DATE NOT NULL,
    sent INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, topic, day)
);
CREATE INDEX IF NOT EXISTS topic_alert_daily_day_idx ON topic_alert_daily (day);
