-- phase: expand
-- A session a browser signed out of (POST /api/auth/logout, server/auth/session.js endSessions). Before this a sign-out
-- only cleared the cookies: a copy of the token left in that browser could still POST /oauth/confirm and sign the account
-- back in. session_key is the session's jti, which every sliding renewal keeps (for a token from before jti, the SHA-256
-- of its claims); never the token, never the person. Every token of that session is refused from then on. A row goes
-- once no token of the session could still be renewed (expires_at), removed by the next sign-out.
CREATE TABLE IF NOT EXISTS ended_sessions (
    session_key TEXT COLLATE "C" PRIMARY KEY,
    ended_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ended_sessions_expires_idx ON ended_sessions (expires_at);
