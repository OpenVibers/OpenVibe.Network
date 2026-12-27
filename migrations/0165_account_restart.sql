-- phase: expand
-- A mailed, one-use proof lets a person release their address while their old account stays scheduled for deletion.
CREATE TABLE account_restart_tokens (
    token_hash text COLLATE "C" PRIMARY KEY,
    user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    email text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    expires_at text COLLATE "C" NOT NULL,
    used_at text COLLATE "C"
);
CREATE INDEX account_restart_tokens_user_created ON account_restart_tokens (user_id, created_at DESC);

-- One live account may hold an address, whether it is primary or a verified additional address.
-- The trigger also arbitrates concurrent claims from the two different tables.
CREATE FUNCTION account_email_exclusive() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.email IS NULL OR NEW.email = '' THEN RETURN NEW; END IF;
    PERFORM pg_advisory_xact_lock(hashtext(lower(NEW.email)));
    IF TG_TABLE_NAME = 'users' THEN
        IF NEW.deleted_at IS NULL AND EXISTS (
            SELECT 1 FROM account_emails ae JOIN users owner ON owner.id = ae.user_id
            WHERE lower(ae.email) = lower(NEW.email) AND ae.verified = 1 AND ae.user_id <> NEW.id
              AND owner.deleted_at IS NULL
        ) THEN RAISE EXCEPTION 'email already held' USING ERRCODE = '23505', CONSTRAINT = 'account_email_exclusive'; END IF;
    ELSIF NEW.verified = 1 AND EXISTS (
        SELECT 1 FROM users owner WHERE lower(owner.email) = lower(NEW.email)
          AND owner.id <> NEW.user_id AND owner.deleted_at IS NULL
    ) THEN RAISE EXCEPTION 'email already held' USING ERRCODE = '23505', CONSTRAINT = 'account_email_exclusive'; END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER users_email_exclusive BEFORE INSERT OR UPDATE OF email, deleted_at ON users
    FOR EACH ROW EXECUTE FUNCTION account_email_exclusive();
CREATE TRIGGER account_emails_exclusive BEFORE INSERT OR UPDATE OF email, verified ON account_emails
    FOR EACH ROW EXECUTE FUNCTION account_email_exclusive();

CREATE TABLE help_queue_status (
    id integer PRIMARY KEY CHECK (id = 1),
    needs_reply integer NOT NULL,
    oldest_waiting_at text COLLATE "C",
    tickets text NOT NULL,
    updated_at text COLLATE "C" NOT NULL
);
