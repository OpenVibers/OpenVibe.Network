-- phase: expand
-- users.role_since: since when a person holds the role they have now. A service that keeps something for a staff member (the
-- Workbench's "sends without asking") compares it: a role taken away and given back is another time, also when nobody looked
-- in between. A trigger, so every way a role changes counts (the admin page, a grant, a script), and a ban, a deletion or a
-- merge with it: each of them takes the person off the staff list (admin/staff-api.js). The time is the service's clock.
ALTER TABLE users ADD COLUMN IF NOT EXISTS role_since timestamptz;

CREATE OR REPLACE FUNCTION users_role_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN   -- the first admin of a new installation is made with the role
        IF NEW.role IN ('global_mod', 'admin') THEN NEW.role_since := clock_timestamp(); END IF;
        RETURN NEW;
    END IF;
    IF NEW.role IS DISTINCT FROM OLD.role OR NEW.is_banned IS DISTINCT FROM OLD.is_banned
        OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.merged_into IS DISTINCT FROM OLD.merged_into THEN
        NEW.role_since := clock_timestamp();
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS users_role_since ON users;
CREATE TRIGGER users_role_since BEFORE INSERT OR UPDATE OF role, is_banned, deleted_at, merged_into ON users
    FOR EACH ROW EXECUTE FUNCTION users_role_since();

-- Today's staff: known to hold it now, and any later change is another time.
UPDATE users SET role_since = clock_timestamp() WHERE role IN ('global_mod', 'admin') AND role_since IS NULL;
