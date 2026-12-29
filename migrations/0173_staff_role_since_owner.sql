-- phase: expand
-- users.role_since across an ownership transfer, and never the same time twice (0172).
--
-- Who the owner is comes from this service's setting (OWNER_SUBJECT), not from the role column, so the trigger of 0172 does
-- not see the setting point at somebody else: an admin who became the owner and then an admin again kept the time from before,
-- and a service that keeps something for that admin (the Workbench's "sends without asking") took it for the same role.
-- users.owner_seen is whom this service last took for the owner; when the setting points elsewhere, both people hold another
-- role from then on, and admin/staff-api.js recordOwner() gives both of them a new time (at boot and before every staff list).
ALTER TABLE users ADD COLUMN IF NOT EXISTS owner_seen boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS users_owner_seen ON users (id) WHERE owner_seen;

-- A new time is always later than the one before, also within one tick of the clock: a role taken away and given back is
-- never the time it had. is_anon too: the staff list leaves guests out, like a ban.
CREATE OR REPLACE FUNCTION users_role_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN   -- the first admin of a new installation is made with the role
        IF NEW.role IN ('global_mod', 'admin') THEN NEW.role_since := clock_timestamp(); END IF;
        RETURN NEW;
    END IF;
    IF NEW.role IS DISTINCT FROM OLD.role OR NEW.is_banned IS DISTINCT FROM OLD.is_banned OR NEW.is_anon IS DISTINCT FROM OLD.is_anon
        OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.merged_into IS DISTINCT FROM OLD.merged_into THEN
        NEW.role_since := GREATEST(clock_timestamp(), OLD.role_since + interval '1 microsecond');
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS users_role_since ON users;
CREATE TRIGGER users_role_since BEFORE INSERT OR UPDATE OF role, is_banned, is_anon, deleted_at, merged_into ON users
    FOR EACH ROW EXECUTE FUNCTION users_role_since();
