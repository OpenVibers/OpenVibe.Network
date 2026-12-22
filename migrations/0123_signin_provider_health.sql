-- phase: expand
-- A sign-in provider whose own site says the owner's app registration is switched off or gone (Google's
-- `disabled_client` / `deleted_client`, plan new 31): one row per provider while that holds. The sign-in page hides
-- the provider and its start refuses with a plain sentence, so nobody is sent to the provider's own error page. The
-- owner's Setup Test writes the row and a passing Test deletes it. No person, token, key or secret is stored.
CREATE TABLE IF NOT EXISTS signin_provider_health (
    provider text COLLATE "C" PRIMARY KEY,          -- the preset id (google, discord, …)
    reason   text COLLATE "C" NOT NULL,             -- the provider's own error code, e.g. disabled_client
    since    text COLLATE "C" NOT NULL DEFAULT ov_now()
);
