-- phase: expand
-- A first username Network made up at a provider sign-in (read into Latin letters, or a neutral "vibe_…" when the
-- name had no reading), not one the person spelled (server/auth/providers/routes.js). The account may change such a
-- name once, until offer_until (30 days); a name the person chose has no row. Times only: no name is kept here.
CREATE TABLE IF NOT EXISTS username_made_up (
    user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    made_at bigint NOT NULL,
    offer_until bigint NOT NULL
);
