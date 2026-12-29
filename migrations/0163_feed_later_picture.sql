-- phase: expand
-- The last known later frame of a listed stream, separate from the feed's first-frame picture.
-- Old releases do not read it; the profile never infers a frame for another stream.
ALTER TABLE feed_items ADD COLUMN IF NOT EXISTS later_picture_url text COLLATE "C";
