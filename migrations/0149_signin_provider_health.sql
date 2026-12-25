-- phase: expand
-- A sign-in provider whose own site says the owner's app registration is switched off or gone (Google's
-- `disabled_client` / `deleted_client`, plan new 31): the last confirmed answer of the owner's Setup Test, one row per
-- provider. While `reason` is set and the provider's settings are still the ones that Test read (`settings`), the
-- sign-in page hides the provider and its start refuses with a plain sentence, so nobody is sent to the provider's own
-- error page; a passing Test sets it back to NULL, and a save of other settings makes the row about keys no longer in
-- use. `checked_at` is the Test's place in line (when it started, ms, never twice the same): an older Test that
-- finishes later never overwrites a newer one. No person, token, key or secret is stored: `settings` is a one-way
-- SHA-256 digest of what the Test read.
CREATE TABLE IF NOT EXISTS signin_provider_health (
    provider   text COLLATE "C" PRIMARY KEY,        -- the preset id (google, discord, …)
    reason     text COLLATE "C",                    -- the provider's own error code (disabled_client), NULL when usable
    checked_at bigint NOT NULL DEFAULT 0,           -- the start of the Test this row records, ms since the epoch
    settings   text COLLATE "C",                    -- digest of the provider's settings that Test read (health.js)
    since      text COLLATE "C" NOT NULL DEFAULT ov_now()
);
