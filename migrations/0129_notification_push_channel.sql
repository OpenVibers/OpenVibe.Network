-- phase: expand
-- A per-category browser push channel: NULL is the default (push on), 0 keeps that category off this
-- person's lock screen while it still lands in the bell (and email follows its own column). Additive:
-- an older release never reads it and pushes as before.
ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS push bigint CHECK (push IN (0, 1));
