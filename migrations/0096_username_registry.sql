-- phase: expand
-- Milliseconds since Unix epoch throughout; UTC, never local wall dates.
-- users.id remains the Network key and subject_id the cross-service key.
ALTER TABLE users ADD COLUMN identity_version bigint NOT NULL DEFAULT 1 CHECK (identity_version > 0);
ALTER TABLE username_history ADD COLUMN change_type text NOT NULL DEFAULT 'legacy'
    CHECK (change_type IN ('legacy','rename','recovery','admin'));
ALTER TABLE username_history ADD COLUMN previous_display_name text;
ALTER TABLE username_history ADD COLUMN recovery_expires_at bigint;
ALTER TABLE username_history ADD COLUMN recovered_at bigint;

-- One namespace, including currently unclaimed but restricted names. One current name per person.
-- Historical records are never consulted by readers for ownership.
CREATE TABLE username_registry (
    canonical text COLLATE "C" PRIMARY KEY CHECK (canonical = lower(canonical)),
    user_id bigint,
    state text NOT NULL CHECK (state IN ('active','reserved','restricted')),
    reserved_at bigint,
    expires_at bigint,
    protection text NOT NULL DEFAULT 'STANDARD'
        CHECK (protection IN ('STANDARD','EXTENDED_RESERVATION','INDEFINITE_RESERVATION','SYSTEM_RESERVED','MODERATION_RESTRICTED')),
    suppress_redirect boolean NOT NULL DEFAULT false,
    CHECK ((state = 'active' AND user_id IS NOT NULL AND expires_at IS NULL AND reserved_at IS NULL)
        OR (state = 'reserved' AND reserved_at IS NOT NULL AND
            (expires_at IS NOT NULL OR protection IN ('INDEFINITE_RESERVATION','SYSTEM_RESERVED','MODERATION_RESTRICTED')))
        OR (state = 'restricted' AND user_id IS NULL AND expires_at IS NULL AND protection IN ('SYSTEM_RESERVED','MODERATION_RESTRICTED')))
);
CREATE UNIQUE INDEX username_one_active ON username_registry(user_id) WHERE state = 'active';
CREATE INDEX username_by_account ON username_registry(user_id, reserved_at DESC) WHERE state = 'reserved';
CREATE INDEX username_expirations ON username_registry(expires_at, canonical) WHERE expires_at IS NOT NULL;
CREATE TABLE username_eligibility (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    next_change_at bigint NOT NULL,
    recovery_id bigint
);
-- Receipts are bounded, private and contain hashes only. A capitalization edit needs no name history.
CREATE TABLE username_receipts (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key_hash text NOT NULL,
    request_hash text NOT NULL,
    kind text NOT NULL,
    committed_at bigint NOT NULL,
    PRIMARY KEY (user_id, key_hash)
);
CREATE INDEX username_case_window ON username_receipts(user_id, committed_at DESC) WHERE kind = 'capitalization';
CREATE INDEX username_receipt_age ON username_receipts(committed_at);
-- Keep mismatched original display text private during conversion. Never project it from users.*.
CREATE TABLE username_legacy_display (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    legacy_value text NOT NULL
);

-- Record invalidations even when a winning registration replaces an expired hold before
-- maintenance has run. No former alias is written here. The same inbox handles migration
-- recases. Only the short background drain needs to lock the former account and bump its
-- version; never take a former owner's lock inside somebody else's username claim.
CREATE TABLE username_pending (
    user_id bigint NOT NULL,
    kind text NOT NULL CHECK (kind IN ('reservation_expired', 'capitalization')),
    required_version bigint,
    PRIMARY KEY (user_id, kind)
);
CREATE FUNCTION username_expired() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.user_id IS NOT NULL AND OLD.state = 'reserved'
       AND OLD.expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint THEN
        INSERT INTO username_pending (user_id, kind) VALUES (OLD.user_id, 'reservation_expired')
        ON CONFLICT DO NOTHING;
    END IF;
    RETURN NULL;
END $$;
CREATE TRIGGER username_expired AFTER UPDATE OR DELETE ON username_registry
    FOR EACH ROW EXECUTE FUNCTION username_expired();

-- Before the data phase completes, new sign-ups (including an N-1 app) must respect
-- the existing 180-day promise. Dropped by 0097. Ignore capitalization history.
CREATE FUNCTION username_legacy_hold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NULL AND EXISTS (
        SELECT 1 FROM username_history h
        WHERE lower(h.old_username) = lower(NEW.username) AND lower(h.new_username) <> lower(h.old_username)
          AND h.changed_at::timestamp AT TIME ZONE 'UTC' > statement_timestamp() - interval '180 days'
    ) THEN
        RAISE unique_violation USING MESSAGE = 'username unavailable', CONSTRAINT = 'username_registry_pkey';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER username_legacy_hold BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION username_legacy_hold();

-- An AFTER INSERT runs only for the winning INSERT (never for an ON CONFLICT no-op).
-- Even a second registration path or a stale availability read cannot bypass the unique registry.
CREATE FUNCTION username_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NULL THEN
        INSERT INTO username_registry (canonical, user_id, state)
        VALUES (lower(NEW.username), NEW.id, 'active')
        ON CONFLICT (canonical) DO UPDATE SET user_id = EXCLUDED.user_id, state = 'active',
            reserved_at = NULL, expires_at = NULL, protection = 'STANDARD', suppress_redirect = false
        WHERE username_registry.state = 'reserved'
          AND username_registry.expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint;
        IF NOT FOUND THEN
            RAISE unique_violation USING MESSAGE = 'username unavailable', CONSTRAINT = 'username_registry_pkey';
        END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER username_claim AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION username_claim();

-- Mixed-case legacy usernames keep their spelling in users until the next rename;
-- only the registry key is canonical. An import cannot publish an unrelated display label.
CREATE FUNCTION username_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.deleted_at IS NULL AND COALESCE(NEW.is_anon, 0) = 0 AND NEW.display_name IS NOT NULL
       AND (lower(NEW.display_name) <> lower(NEW.username) OR (NEW.display_name <> NEW.username AND NEW.display_name !~ '^[A-Za-z0-9_]+$')) THEN
        IF TG_OP = 'UPDATE' THEN RAISE check_violation USING MESSAGE = 'display must be username capitalization'; END IF;
        NEW.display_name := NEW.username;
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.username IS DISTINCT FROM OLD.username OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) THEN
        IF NEW.deleted_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM username_registry WHERE canonical = lower(NEW.username) AND user_id = NEW.id AND state = 'active'
        ) THEN RAISE check_violation USING MESSAGE = 'claim the username before updating the account'; END IF;
        IF NEW.deleted_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM username_registry WHERE user_id = NEW.id AND state = 'active'
        ) THEN RAISE check_violation USING MESSAGE = 'retire username before account erasure'; END IF;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER username_guard BEFORE INSERT OR UPDATE OF username, display_name, deleted_at ON users
    FOR EACH ROW EXECUTE FUNCTION username_guard();
-- Hard deletes outside the erasure procedure do not silently release handles. The normal
-- erasure path uses a time-limited, unlinked hold, then tombstones users rather than deleting.
CREATE FUNCTION username_hard_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    UPDATE username_registry SET user_id = NULL, state = 'restricted', protection = 'MODERATION_RESTRICTED',
        expires_at = NULL, suppress_redirect = true WHERE user_id = OLD.id;
    DELETE FROM username_pending WHERE user_id = OLD.id;
    RETURN OLD;
END $$;
CREATE TRIGGER username_hard_delete BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION username_hard_delete();
