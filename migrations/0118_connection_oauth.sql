-- phase: expand
CREATE TABLE IF NOT EXISTS connection_oauth_states (
    state text COLLATE "C" PRIMARY KEY,
    browser_nonce text COLLATE "C" NOT NULL,
    subject_id text COLLATE "C" NOT NULL,
    platform text COLLATE "C" NOT NULL,
    expires_at bigint NOT NULL,
    return_to text,
    verifier_enc text
);
CREATE INDEX IF NOT EXISTS connection_oauth_states_expiry_idx ON connection_oauth_states (expires_at);

ALTER TABLE connections ADD COLUMN IF NOT EXISTS youtube_stream_requested boolean NOT NULL DEFAULT false;
