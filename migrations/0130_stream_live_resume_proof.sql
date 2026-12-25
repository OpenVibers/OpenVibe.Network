-- phase: expand
-- Proof of continuation for live go-live notice refreshes: remember the durable broadcast chain id on each
-- announcement and record ended stream ids even when their End arrives before the corresponding Start notice.
ALTER TABLE stream_live_announcements ADD COLUMN IF NOT EXISTS broadcast_id TEXT COLLATE "C";
CREATE TABLE IF NOT EXISTS stream_live_ends (
    stream_id TEXT COLLATE "C" PRIMARY KEY,
    streamer_key TEXT COLLATE "C" NOT NULL,
    name TEXT,
    title TEXT COLLATE "C",
    ended_at TEXT COLLATE "C",
    duration_seconds INTEGER,
    created_at TEXT COLLATE "C" DEFAULT ov_now()
);
ALTER TABLE stream_live_ends ADD COLUMN IF NOT EXISTS title TEXT COLLATE "C";
