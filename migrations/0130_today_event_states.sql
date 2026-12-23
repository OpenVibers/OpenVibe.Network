-- phase: expand
-- The latest version of each OpenVibe.Today stream that Network has heard about (plan 09 ID-05), so the order
-- Events delivers today.event.scheduled|updated|cancelled in does not matter: a schedule arriving after an edit
-- announces the edited title and time, and one arriving after a cancellation announces nothing, through every
-- retry. One row per stream, the highest seq kept; a cancellation is final. Rows go with the streamer's account
-- (server/identity/account-data.js) and are pruned once the stream is long past (events-consumer.js).
CREATE TABLE IF NOT EXISTS today_event_states (
    today_event_id text COLLATE "C" PRIMARY KEY,
    owner_subject text COLLATE "C" NOT NULL,
    seq bigint NOT NULL,
    status text COLLATE "C" NOT NULL,
    title text COLLATE "C",
    channel text COLLATE "C",
    starts_at text COLLATE "C",
    tz text COLLATE "C",
    visibility text COLLATE "C",
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS today_event_states_owner_idx ON today_event_states (owner_subject);
CREATE INDEX IF NOT EXISTS today_event_states_updated_idx ON today_event_states (updated_at);
