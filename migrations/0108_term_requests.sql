-- phase: expand
-- OpenVibe Terms (plan-link-graph-1218, piece 2): concepts the network talks about that have no OpenVibe page yet.
-- POST /api/v1/terms/request counts each one; OpenVibe.Wiki drafts an article for the open ones (piece 3) and marks the
-- request done with the article's address, which the registry then links. Only concept names: never a person.
CREATE TABLE IF NOT EXISTS term_requests (
    name_key text COLLATE "C" PRIMARY KEY,          -- the lower-cased, single-spaced name
    name text NOT NULL,                             -- as first asked
    count integer NOT NULL DEFAULT 1,
    first_at text NOT NULL DEFAULT ov_now(),
    last_at text NOT NULL DEFAULT ov_now(),
    context_url text,                               -- the first page it was seen on (https only)
    status text NOT NULL DEFAULT 'open',            -- open | drafting | done | refused
    url text,                                       -- the OpenVibe page once there is one
    summary text
);
CREATE INDEX IF NOT EXISTS idx_term_requests_open ON term_requests(status, count DESC);
