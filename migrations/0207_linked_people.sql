-- phase: expand
-- Which OpenVibe person a linked Twitch, Kick or YouTube account is (server/identity/linked-people.js). The triggers
-- only note which outside accounts may now answer differently; the drain works out the answer again and sends
-- network.identity.linked_person.changed only for an account whose answer was shown before or is shown now, so the
-- event never tells anyone that a hidden link exists. Only links whose "Show as me" switch is (or was) on can ever
-- answer, so only those are noted.
CREATE TABLE IF NOT EXISTS linked_person_changes (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    platform   text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL
);
-- The answer last announced for each shown account, as a hash: the gate for the event.
CREATE TABLE IF NOT EXISTS linked_people_shown (
    platform    text COLLATE "C" NOT NULL,
    account_id  text COLLATE "C" NOT NULL,
    answer_hash text COLLATE "C" NOT NULL,
    PRIMARY KEY (platform, account_id)
);

CREATE OR REPLACE FUNCTION linked_person_link_changed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF TG_OP <> 'INSERT' AND OLD.service IN ('twitch', 'kick', 'youtube') AND OLD.in_chats_at IS NOT NULL THEN
        INSERT INTO linked_person_changes (platform, account_id) VALUES (OLD.service, OLD.service_user_id);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.service IN ('twitch', 'kick', 'youtube') AND NEW.in_chats_at IS NOT NULL THEN
        INSERT INTO linked_person_changes (platform, account_id) VALUES (NEW.service, NEW.service_user_id);
    END IF;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS linked_person_link_changed ON linked_accounts;
CREATE TRIGGER linked_person_link_changed AFTER INSERT OR DELETE OR UPDATE OF user_id, service, service_user_id, in_chats_at, lapsed, proof
    ON linked_accounts FOR EACH ROW EXECUTE FUNCTION linked_person_link_changed();

-- The accounts merged into a person, for the trigger below (most accounts are merged into nobody).
CREATE INDEX IF NOT EXISTS users_merged_into ON users (merged_into) WHERE merged_into IS NOT NULL;

-- A change to the person (a rename, a new picture, private, banned, deleted, merged) is a change to every shown link
-- they hold, and to those of every account merged into them.
CREATE OR REPLACE FUNCTION linked_person_user_changed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    INSERT INTO linked_person_changes (platform, account_id)
    WITH RECURSIVE folded(id, depth) AS (
        SELECT NEW.id, 0
        UNION ALL SELECT u.id, f.depth + 1 FROM users u JOIN folded f ON u.merged_into = f.id WHERE f.depth < 5
    )
    SELECT l.service, l.service_user_id FROM linked_accounts l JOIN folded f ON f.id = l.user_id
    WHERE l.service IN ('twitch', 'kick', 'youtube') AND l.in_chats_at IS NOT NULL;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS linked_person_user_changed ON users;
CREATE TRIGGER linked_person_user_changed AFTER UPDATE OF username, display_name, avatar_url, profile_public, card_visibility,
    is_banned, is_anon, deleted_at, merged_into, subject_id ON users
    FOR EACH ROW WHEN ((OLD.username, OLD.display_name, OLD.avatar_url, OLD.profile_public, OLD.card_visibility, OLD.is_banned, OLD.is_anon, OLD.deleted_at, OLD.merged_into, OLD.subject_id)
        IS DISTINCT FROM (NEW.username, NEW.display_name, NEW.avatar_url, NEW.profile_public, NEW.card_visibility, NEW.is_banned, NEW.is_anon, NEW.deleted_at, NEW.merged_into, NEW.subject_id)) EXECUTE FUNCTION linked_person_user_changed();

-- The links already switched on are worked out once, so the first drain knows what is shown.
INSERT INTO linked_person_changes (platform, account_id)
SELECT service, service_user_id FROM linked_accounts WHERE service IN ('twitch', 'kick', 'youtube') AND in_chats_at IS NOT NULL;
