-- phase: expand
-- A sign-in provider whose own site says the owner's app registration is switched off or gone (Google's
-- `disabled_client` / `deleted_client`, plan new 31): the last confirmed answer of the owner's Setup Test, one row per
-- provider. While `reason` is set the sign-in page hides the provider and its start refuses with a plain sentence, so
-- nobody is sent to the provider's own error page; a passing Test sets it back to NULL. `checked_at` is when that Test
-- started (ms): an older Test that finishes later never overwrites a newer one. No person, token, key or secret is stored.
CREATE TABLE IF NOT EXISTS signin_provider_health (
    provider   text COLLATE "C" PRIMARY KEY,        -- the preset id (google, discord, …)
    reason     text COLLATE "C",                    -- the provider's own error code (disabled_client), NULL when usable
    checked_at bigint NOT NULL DEFAULT 0,           -- the start of the Test this row records, ms since the epoch
    since      text COLLATE "C" NOT NULL DEFAULT ov_now()
);
