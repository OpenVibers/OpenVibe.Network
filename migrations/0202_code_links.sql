-- phase: expand
-- Linked Services by a one-time code (server/identity/code-links.js): a person links a profile elsewhere (GitLab,
-- Mastodon, Bluesky, their own website, …) by putting a short code on it, with no app registered at the place.
-- The link is a linked_accounts row whose service is 'code:<place>' (never a sign-in provider's id, so it can never
-- sign anyone in), service_user_id the place's permanent id, proof 'code'. checked_at is the last time the profile
-- was found; lapsed is 'gone' (the profile is no longer there) or 'changed' (its name now belongs to another
-- profile), and a lapsed link is shown only to its person.
ALTER TABLE linked_accounts ADD COLUMN IF NOT EXISTS proof text COLLATE "C";
ALTER TABLE linked_accounts ADD COLUMN IF NOT EXISTS profile_url text COLLATE "C";
ALTER TABLE linked_accounts ADD COLUMN IF NOT EXISTS checked_at text COLLATE "C";
ALTER TABLE linked_accounts ADD COLUMN IF NOT EXISTS lapsed text COLLATE "C";
CREATE INDEX IF NOT EXISTS linked_accounts_code_checked ON linked_accounts (checked_at) WHERE proof = 'code';
-- The code waiting to be found: one per person and place, for one profile, kept only as a hash, 30 minutes.
CREATE TABLE IF NOT EXISTS link_codes (
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    place text COLLATE "C" NOT NULL,
    profile text COLLATE "C" NOT NULL,
    code_hash text COLLATE "C" NOT NULL,
    expires_at text COLLATE "C" NOT NULL,
    PRIMARY KEY (user_id, place)
);
