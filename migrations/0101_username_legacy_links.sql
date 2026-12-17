-- phase: expand
-- A saved bare URL has no subject or issue date. A registry row alone cannot tell
-- a first owner from a replacement, and erasure can remove username_history.
-- Install the guard and seed it in the same transaction, before accepting writes.
LOCK TABLE users, username_history, username_registry IN SHARE ROW EXCLUSIVE MODE;

-- One private continuity bit per spelling, no raw aliases, subjects or timestamps.
-- These deterministic fingerprints are not secrets or suitable for publication.
CREATE TABLE username_legacy_links (
    name_hash bytea PRIMARY KEY CHECK (octet_length(name_hash) = 32),
    continuous boolean NOT NULL
);
-- Deliberately empty. Even an apparently clean history cannot rule out hard
-- deletes before the registry. Only an independently reconciled installation
-- may attest coverage; boot, sign-up and the app never do. See username-proof.md.
CREATE TABLE username_legacy_coverage (
    reconciled boolean PRIMARY KEY CHECK (reconciled)
);

-- Include both sides, even expired history. History can veto a binding, never
-- create one. A missing holder or any disagreement is permanently ambiguous.
WITH seen AS (
    SELECT canonical, user_id FROM username_registry
    UNION ALL SELECT lower(old_username), user_id FROM username_history
    UNION ALL SELECT lower(new_username), user_id FROM username_history
)
INSERT INTO username_legacy_links (name_hash, continuous)
SELECT sha256(convert_to(s.canonical, 'UTF8')),
       r.user_id IS NOT NULL AND bool_and(s.user_id IS NOT DISTINCT FROM r.user_id)
FROM seen s LEFT JOIN username_registry r ON r.canonical = s.canonical
GROUP BY s.canonical, r.user_id;

-- Follow the actual arbitration point, including N-1 sign-ups, ON CONFLICT
-- takeovers, maintenance, retire and hard delete. Recovery to the same owner
-- during its hold is continuous. Once disconnected, never infer continuity
-- from a later claim, even if the old account or its history no longer exists.
CREATE FUNCTION username_legacy_continuity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' AND NEW.canonical = OLD.canonical AND NEW.user_id IS NOT DISTINCT FROM OLD.user_id THEN
        RETURN NULL;
    END IF;
    IF TG_OP <> 'INSERT' THEN
        INSERT INTO username_legacy_links VALUES (sha256(convert_to(OLD.canonical, 'UTF8')), false)
        ON CONFLICT (name_hash) DO UPDATE SET continuous = false;
        IF TG_OP = 'DELETE' OR NEW.canonical = OLD.canonical THEN RETURN NULL; END IF;
    END IF;
    INSERT INTO username_legacy_links VALUES (sha256(convert_to(NEW.canonical, 'UTF8')),
        TG_OP = 'INSERT' AND NEW.state = 'active' AND NEW.user_id IS NOT NULL)
    ON CONFLICT (name_hash) DO UPDATE SET continuous = false;
    RETURN NULL;
END $$;
CREATE TRIGGER username_legacy_continuity AFTER INSERT OR UPDATE OR DELETE ON username_registry
    FOR EACH ROW EXECUTE FUNCTION username_legacy_continuity();
