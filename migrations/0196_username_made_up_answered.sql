-- phase: expand
-- The one-time "Change it?" line on /my for a name Network made up (migration 0195). answered_at is set when the
-- person changed the name or pressed the line away; the line shows only while it is empty and offer_until is ahead.
ALTER TABLE username_made_up ADD COLUMN IF NOT EXISTS answered_at bigint;
