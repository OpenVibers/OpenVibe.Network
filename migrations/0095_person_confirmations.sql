-- phase: expand
-- One-time confirmations (the owner 12-12: "a one time confirmation … which saves to your account and local device …
-- modular and reusable across sites and sdk/api enabled … for all sorts of things"; openvibe-shared ov-gate.js 4.418.0).
-- What a person confirmed once, by kind: 'flashing' (flashing lights), 'graphic', a site's own ('quest.rules'), …
-- 18+ is not here: it stays the account's own flag (users.adult_confirmed_at, migration 0041) that OpenVibe.AI reads;
-- /api/v1/me/confirmations answers both as one list (server/identity/confirmations.js). Exported and erased with the
-- account (identity/account-data).
CREATE TABLE IF NOT EXISTS person_confirmations (
    user_id bigint NOT NULL,
    kind text COLLATE "C" NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    version integer NOT NULL DEFAULT 1,
    site text,
    PRIMARY KEY (user_id, kind)
);
