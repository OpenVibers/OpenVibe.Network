-- phase: expand
-- Per-streamer serialization for live.stream.started/ended handling: row-locked inside the inbox transaction so a
-- Start and End for the same streamer cannot interleave their check and notice rewrite.
CREATE TABLE IF NOT EXISTS stream_live_locks (
    streamer_key text COLLATE "C" PRIMARY KEY
);
