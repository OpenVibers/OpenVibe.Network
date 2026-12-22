-- phase: expand
-- Linked accounts (plan-restream-accounts-1220 B1): a person's streaming/outside accounts live on Network, one
-- row per account (unlimited per platform up to a soft cap of 50), with their secret stored encrypted and only
-- metadata returned by the API. Sites use them through Network after the person grants connections.use:<platform>
-- to that site (connection_grants).
CREATE TABLE IF NOT EXISTS connections (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subject_id text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL,
    account_id text COLLATE "C" NOT NULL,
    label text COLLATE "C",
    avatar text COLLATE "C",
    secret_enc text COLLATE "C",
    scopes text COLLATE "C" NOT NULL DEFAULT '[]',
    state text COLLATE "C" NOT NULL DEFAULT 'linked',
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    used_at text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS connections_subject_platform_idx ON connections (subject_id, platform, id);
CREATE UNIQUE INDEX IF NOT EXISTS connections_subject_platform_account_idx ON connections (subject_id, platform, account_id);

CREATE TABLE IF NOT EXISTS connection_grants (
    subject_id text COLLATE "C" NOT NULL,
    site text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL,
    capability text COLLATE "C" NOT NULL DEFAULT 'connections.use',
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    revoked_at text COLLATE "C",
    PRIMARY KEY (subject_id, site, platform)
);
CREATE INDEX IF NOT EXISTS connection_grants_site_idx ON connection_grants (site, subject_id, platform);
