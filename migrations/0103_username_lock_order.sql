-- phase: expand
-- Reserve the lock order, not the name. The registry remains the only claim.
-- A signup must wait before publishing its unique users.username key; otherwise
-- a rename holding the registry tuple can wait on the signup's index entry while
-- the signup's AFTER INSERT claim waits on that tuple.
CREATE FUNCTION username_lock_names(names text[], wait_for_lock boolean DEFAULT true) RETURNS text[] LANGUAGE plpgsql AS $$
DECLARE
    bucket record;
    held text[] := '{}';
BEGIN
    -- Missing rows need locks too. Deduplicate/sort the actual advisory keys so
    -- even a hash collision cannot reverse their order. These are not identity keys.
    FOR bucket IN
        SELECT hashtextextended('network.username-registry:' || canonical, 0) AS key,
            array_agg(canonical ORDER BY canonical) AS spellings
        FROM (SELECT DISTINCT lower(name COLLATE "C") AS canonical
            FROM unnest(names) AS n(name) WHERE name IS NOT NULL) AS wanted
        GROUP BY key ORDER BY key
    LOOP
        IF wait_for_lock THEN
            PERFORM pg_advisory_xact_lock(bucket.key);
        ELSIF NOT pg_try_advisory_xact_lock(bucket.key) THEN
            CONTINUE;
        END IF;
        held := held || bucket.spellings;
    END LOOP;
    RETURN held;
END $$;

CREATE FUNCTION username_lock_legacy_names(names text[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
    -- Call only after locking the corresponding registry rows by canonical key.
    -- A missing marker is serialized by the same canonical advisory lock.
    PERFORM 1 FROM username_legacy_links l
    WHERE l.name_hash IN (SELECT sha256(convert_to(lower(name COLLATE "C"), 'UTF8')) FROM unnest(names) AS n(name))
    ORDER BY l.name_hash FOR UPDATE;
END $$;

CREATE FUNCTION username_lock_inserting_user() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NULL THEN
        PERFORM username_lock_names(ARRAY[lower(NEW.username COLLATE "C")]);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER username_lock_inserting_user BEFORE INSERT ON users
    FOR EACH ROW EXECUTE FUNCTION username_lock_inserting_user();
-- A trusted writer opts into reuse for its current transaction only. The
-- transaction ID also rejects stale session/role settings and old writers.
CREATE FUNCTION username_reuse_allowed() RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT coalesce(current_setting('openvibe.username_reuse', true) = pg_current_xact_id_if_assigned()::text, false)
$$;

-- Still AFTER INSERT so a users INSERT ON CONFLICT DO NOTHING neither claims
-- nor burns anything. A new registration needs reuse permission only if it
-- would take over an existing expired reservation.
CREATE OR REPLACE FUNCTION username_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NULL THEN
        INSERT INTO username_registry (canonical, user_id, state)
        VALUES (lower(NEW.username), NEW.id, 'active')
        ON CONFLICT (canonical) DO UPDATE SET user_id = EXCLUDED.user_id, state = 'active',
            reserved_at = NULL, expires_at = NULL, protection = 'STANDARD', suppress_redirect = false
        WHERE username_reuse_allowed() AND username_registry.state = 'reserved'
          AND username_registry.expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
        IF NOT FOUND THEN
            RAISE unique_violation USING MESSAGE = 'username unavailable', CONSTRAINT = 'username_registry_pkey';
        END IF;
    END IF;
    RETURN NEW;
END $$;

CREATE FUNCTION username_guard_reuse() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF username_reuse_allowed() THEN RETURN OLD; END IF;
        -- An older sweeper still attempts this DELETE. Keep the hold and let
        -- its unrelated receipts/notification cleanup continue.
        IF OLD.state = 'reserved' AND
            OLD.expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint THEN RETURN NULL; END IF;
    ELSE
        IF username_reuse_allowed() OR (NEW.canonical = OLD.canonical AND
            (NEW.user_id IS NULL OR NEW.user_id IS NOT DISTINCT FROM OLD.user_id)) THEN RETURN NEW; END IF;
    END IF;
    -- Same-owner edits and privacy unlinking remain valid. Unlinking does not
    -- free the spelling: attaching a new owner, even to a reserved row, is reuse.
    RAISE unique_violation USING MESSAGE = 'username unavailable', CONSTRAINT = 'username_registry_pkey';
END $$;
CREATE TRIGGER username_guard_reuse BEFORE UPDATE OR DELETE ON username_registry
    FOR EACH ROW EXECUTE FUNCTION username_guard_reuse();

CREATE OR REPLACE FUNCTION username_legacy_continuity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    names text[];
    first_claim boolean := false;
    attaching bytea;
    fingerprint bytea;
BEGIN
    IF TG_OP = 'INSERT' THEN
        names := ARRAY[NEW.canonical];
        first_claim := NEW.state = 'active' AND NEW.user_id IS NOT NULL;
        IF NEW.user_id IS NOT NULL THEN attaching := sha256(convert_to(NEW.canonical, 'UTF8')); END IF;
    ELSIF TG_OP = 'DELETE' THEN
        names := ARRAY[OLD.canonical];
    ELSE
        IF NEW.canonical = OLD.canonical AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
            RETURN NULL;
        END IF;
        names := ARRAY[OLD.canonical, NEW.canonical];
    END IF;
    -- Preserve 0101's sticky negative rule, including when the same name is
    -- reinserted with the same owner. A spelling change burns both hashes in order.
    FOR fingerprint IN SELECT DISTINCT sha256(convert_to(name, 'UTF8'))
        FROM unnest(names) AS n(name) ORDER BY 1
    LOOP
        INSERT INTO username_legacy_links AS l (name_hash, continuous) VALUES (fingerprint, first_claim)
        ON CONFLICT (name_hash) DO UPDATE SET continuous = false
            WHERE l.name_hash IS DISTINCT FROM attaching OR username_reuse_allowed();
        IF NOT FOUND THEN
            -- A previously issued but now vacant spelling is not a fresh
            -- claim. Arbitrate at the marker PK even on a concurrent insert.
            RAISE unique_violation USING MESSAGE = 'username unavailable', CONSTRAINT = 'username_registry_pkey';
        END IF;
    END LOOP;
    RETURN NULL;
END $$;

-- Retire locks users in application code; a legacy SQL hard delete already
-- holds its users tuple at this BEFORE DELETE trigger. It must also lock the
-- whole registry set and the whole marker set before updating either.
CREATE OR REPLACE FUNCTION username_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE names text[];
BEGIN
    SELECT array_agg(canonical) INTO names FROM username_registry WHERE user_id = OLD.id;
    PERFORM username_lock_names(names);
    PERFORM 1 FROM username_registry
    WHERE canonical = ANY(names) AND user_id = OLD.id ORDER BY canonical FOR UPDATE;
    PERFORM username_lock_legacy_names(names);
    UPDATE username_registry SET user_id = NULL, state = 'restricted', protection = 'MODERATION_RESTRICTED',
        expires_at = NULL, suppress_redirect = true WHERE canonical = ANY(names) AND user_id = OLD.id;
    DELETE FROM username_pending WHERE user_id = OLD.id;
    RETURN OLD;
END $$;

-- Expiry touches no former user's row. Queue it only after row-level marker
-- updates, deduplicating and sorting coalesced PKs across the whole statement
-- (a sweeper can expire several names from the same former account).
DROP TRIGGER username_expired ON username_registry;
CREATE OR REPLACE FUNCTION username_expired() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO username_pending (user_id, kind)
        SELECT DISTINCT user_id, 'reservation_expired' FROM expired_rows
        WHERE user_id IS NOT NULL AND state = 'reserved'
          AND expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
        ORDER BY user_id
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END $$;
CREATE TRIGGER username_expired_update AFTER UPDATE ON username_registry
    REFERENCING OLD TABLE AS expired_rows FOR EACH STATEMENT EXECUTE FUNCTION username_expired();
CREATE TRIGGER username_expired_delete AFTER DELETE ON username_registry
    REFERENCING OLD TABLE AS expired_rows FOR EACH STATEMENT EXECUTE FUNCTION username_expired();
