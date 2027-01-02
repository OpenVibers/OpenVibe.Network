-- phase: expand
-- Public gallery labels from the catalog supplied with a layout. They are
-- display metadata, not part of the ui.layout@1 document returned to products.
-- Existing layouts have no retained names; never backfill from guessed ids.
ALTER TABLE ui_layouts ADD COLUMN IF NOT EXISTS part_names jsonb NOT NULL DEFAULT '{}'::jsonb;
