-- phase: expand
-- Per-video decision state shared by OpenVibe.Events (mediahub.video.published) and the HTTP site-feed reader.
-- A withdrawn video stays out when a delayed public event arrives; site metadata is authoritative over an event
-- snapshot; a site item/restored entry clears the withdrawal and becomes the current public metadata.
CREATE TABLE IF NOT EXISTS feed_video_state (
    source_id     text COLLATE "C" PRIMARY KEY,
    withdrawn     boolean NOT NULL DEFAULT false,
    site_metadata boolean NOT NULL DEFAULT false,
    updated_at    timestamptz NOT NULL DEFAULT now()
);
