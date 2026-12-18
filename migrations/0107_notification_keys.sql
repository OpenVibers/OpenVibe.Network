-- phase: expand
-- Keyed notifications (M28): the same (recipient, key) is the same row. A repeating condition
-- (Live's "no sound" for a channel) upserts in place — count and last_at move, first_at stays —
-- instead of stacking one row and one push per sighting. state/severity/actions ride the row;
-- notification_mutes is the recipient's own "Don't remind me" (by key within its service, or by type).
-- Rows are scoped to the AUTHENTICATED service namespace (M28 review): one service's grant can
-- never update, resolve or mute another service's keyed alert that happens to share a key string.
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS notif_key text COLLATE "C";
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS count bigint NOT NULL DEFAULT 1;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS first_at text COLLATE "C";
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS last_at text COLLATE "C";
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS state text COLLATE "C" NOT NULL DEFAULT 'active';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS severity text COLLATE "C";
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS actions text COLLATE "C";
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS resolved_at text COLLATE "C";
UPDATE notifications SET first_at = created_at, last_at = created_at WHERE first_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS notifications_user_key ON notifications (user_id, service, notif_key) WHERE notif_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS notification_mutes (
    user_id bigint NOT NULL,
    service text COLLATE "C" NOT NULL DEFAULT '',
    target text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (user_id, service, target, kind)
);
