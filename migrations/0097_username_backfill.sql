-- phase: migrate
-- No "first wins" data repair. Stop on inconsistent live holds. Existing users already have
-- idx_users_username_lower. New inserts write through the trigger installed by 0096.
DO $$
BEGIN
    IF EXISTS (SELECT lower(username) FROM users GROUP BY 1 HAVING count(*) > 1) THEN
        RAISE EXCEPTION 'duplicate case-folded accounts: run username preflight';
    END IF;
    IF EXISTS (SELECT 1 FROM users WHERE deleted_at IS NULL AND merged_into IS NULL
               AND coalesce(is_anon, 0) = 0 AND username !~ '^[A-Za-z0-9_]{3,24}$') THEN
        RAISE EXCEPTION 'legacy handle outside the common grammar: review username preflight';
    END IF;
    IF EXISTS (SELECT 1 FROM username_history WHERE changed_at IS NULL) THEN
        RAISE EXCEPTION 'undated username history: run username preflight';
    END IF;
END $$;
INSERT INTO username_registry (canonical, user_id, state)
    SELECT lower(username), id, 'active' FROM users WHERE deleted_at IS NULL
    ON CONFLICT (canonical) DO NOTHING;
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM users u LEFT JOIN username_registry r
              ON r.canonical = lower(u.username) AND r.user_id = u.id AND r.state = 'active'
              WHERE u.deleted_at IS NULL AND r.user_id IS NULL) THEN
        RAISE EXCEPTION 'active username registry collision';
    END IF;
    IF EXISTS (
        WITH recent AS (
            SELECT lower(h.old_username) AS name, h.user_id FROM username_history h
            WHERE lower(h.old_username) <> lower(h.new_username)
              AND h.changed_at::timestamp AT TIME ZONE 'UTC' > statement_timestamp() - interval '180 days'
        )
        SELECT name FROM recent GROUP BY name HAVING count(DISTINCT user_id) > 1
        UNION ALL
        SELECT r.name FROM recent r LEFT JOIN users u ON u.id = r.user_id
            LEFT JOIN username_registry a ON a.canonical = r.name
            WHERE u.id IS NULL OR u.deleted_at IS NOT NULL OR (a.user_id IS NOT NULL AND a.user_id <> r.user_id)
    ) THEN RAISE EXCEPTION 'conflicting legacy username holds: run username preflight'; END IF;
END $$;
-- Grandfather the old 180-day promise only for existing claims, never extend it
-- each startup. Reclaimed/current names are not aliases of themselves.
WITH legacy AS (
    SELECT lower(old_username) AS canonical, user_id,
           floor(extract(epoch FROM max(changed_at::timestamp AT TIME ZONE 'UTC')) * 1000)::bigint AS at_ms
    FROM username_history WHERE lower(old_username) <> lower(new_username)
    GROUP BY lower(old_username), user_id
)
INSERT INTO username_registry (canonical, user_id, state, reserved_at, expires_at)
    SELECT l.canonical, l.user_id, 'reserved', l.at_ms, l.at_ms + 15552000000
    FROM legacy l WHERE l.at_ms + 15552000000 > extract(epoch FROM statement_timestamp()) * 1000
      AND NOT EXISTS (SELECT 1 FROM username_registry r WHERE r.canonical = l.canonical);
INSERT INTO username_legacy_display (user_id, legacy_value)
    SELECT id, display_name FROM users
    WHERE deleted_at IS NULL AND COALESCE(is_anon, 0) = 0 AND lower(display_name) <> lower(username);
UPDATE users u SET display_name = u.username, identity_version = u.identity_version + 1
    FROM username_legacy_display l WHERE l.user_id = u.id AND lower(u.display_name) <> lower(u.username);
-- The profile-change trigger covers the original profile stream. Queue a current-state update
-- for the versioned identity stream too, coalescing away any migration overtaken by a newer edit.
INSERT INTO username_pending (user_id, kind, required_version)
    SELECT u.id, 'capitalization', u.identity_version FROM users u JOIN username_legacy_display d ON d.user_id = u.id
    WHERE u.deleted_at IS NULL AND u.merged_into IS NULL;
DROP TRIGGER username_legacy_hold ON users;
DROP FUNCTION username_legacy_hold();
