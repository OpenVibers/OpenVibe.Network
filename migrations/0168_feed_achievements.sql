-- phase: expand
-- One public achievement group owns one discussion, even as its items grow.
ALTER TABLE feed_items ADD COLUMN achievements jsonb NOT NULL DEFAULT '[]'::jsonb;
