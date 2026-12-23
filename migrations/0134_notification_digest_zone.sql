-- phase: expand
-- The zone a daily or weekly digest reads its 08:00 in, saved with the digest choice (the device's zone). Quiet hours'
-- own zone still wins when saved; NULL (no zone sent, or the digest is off) keeps the old UTC fallback. Additive: an
-- older release never reads it.
ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS digest_tz text COLLATE "C" CHECK (length(digest_tz) <= 100);
