-- phase: expand
-- Only pictures already in the public feed join Pics. This is a reference to the
-- existing Media object and preserves each existing Community/Media interaction key.
ALTER TABLE feed_items DROP CONSTRAINT feed_items_visibility_check;
ALTER TABLE feed_items ADD CONSTRAINT feed_items_visibility_check CHECK (visibility IN ('public', 'followers', 'withdrawn'));

ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_pics_share boolean NOT NULL DEFAULT true;

DELETE FROM feed_items f WHERE f.source_service = 'network' AND f.source_type = 'avatar'
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id = f.actor_subject
        AND u.avatar_url = f.picture_url AND u.profile_public = 1 AND u.deleted_at IS NULL
        AND u.merged_into IS NULL AND COALESCE(u.is_banned, 0) = 0 AND COALESCE(u.is_anon, 0) = 0
        AND COALESCE(u.is_test, 0) = 0);

UPDATE feed_items SET url = 'https://openvibe.pics/faces/' || substring(picture_url from '/o/(med_[0-9A-Za-z]{26})$')
    WHERE source_service = 'network' AND source_type = 'avatar' AND visibility = 'public'
    AND picture_url ~ '^https://openvibe[.]media/o/med_[0-9A-Za-z]{26}$';

-- Covers every account writer, including legacy profile updates, moderation and
-- erasure. Making a profile public again cannot resurrect its withdrawn picture, nor can
-- clearing a test account's flag (the reads leave is_test accounts out, as feed/store.js does).
CREATE OR REPLACE FUNCTION withdraw_profile_picture() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        DELETE FROM feed_items WHERE source_service = 'network' AND source_type = 'avatar' AND actor_subject = OLD.subject_id;
        RETURN OLD;
    END IF;
    IF NEW.avatar_url IS DISTINCT FROM OLD.avatar_url OR NEW.profile_public <> 1
        OR NEW.deleted_at IS NOT NULL OR NEW.merged_into IS NOT NULL
        OR COALESCE(NEW.is_banned, 0) <> 0 OR COALESCE(NEW.is_anon, 0) <> 0 OR COALESCE(NEW.is_test, 0) <> 0
        OR (OLD.profile_pics_share AND NOT NEW.profile_pics_share) THEN
        UPDATE feed_items SET visibility = 'withdrawn' WHERE source_service = 'network' AND source_type = 'avatar' AND actor_subject = OLD.subject_id;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER withdraw_profile_picture AFTER UPDATE OR DELETE ON users
    FOR EACH ROW EXECUTE FUNCTION withdraw_profile_picture();
