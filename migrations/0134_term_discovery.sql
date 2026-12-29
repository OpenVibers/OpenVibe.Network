-- phase: expand
-- OpenVibe Terms (plan-link-graph-1218, piece 4): the publishing-time discovery worker.
-- It records notable outside concepts named by published posts/pages before they are requested, so a concept seen
-- on two different published pages (or confirmed by its author through POST /api/v1/terms/request) becomes an open
-- term request for OpenVibe.Wiki to draft.
--
-- term_discovery_heads binds each canonical publication (URL variants collapse) to the publisher's current revision
-- and content hash. term_discovery_publications is the idempotency ledger per publication revision: one claim before
-- any AI dispatch and one cached answer for identical retries; a timeout cancels the queued/running AI run and the
-- next retry uses the same revision-bound idempotency key. term_discovery_pages makes one canonical published page
-- count once per concept across revisions; the page insert, count and promotion share one transaction. An unpublished,
-- hidden or deleted page marks its head withdrawn and removes its sightings; an automatic request that no longer stands
-- on two public pages takes back its ask in term_requests.
CREATE TABLE IF NOT EXISTS term_discoveries (
    name_key text COLLATE "C" PRIMARY KEY,          -- the lower-cased, single-spaced concept name
    name text NOT NULL,
    count integer NOT NULL DEFAULT 0,               -- distinct published pages it was seen on
    first_site text,
    first_url text,
    first_at text NOT NULL DEFAULT ov_now(),
    last_at text NOT NULL DEFAULT ov_now(),
    status text NOT NULL DEFAULT 'pending',         -- pending | requested | resolved
    requested_at text
);
CREATE INDEX IF NOT EXISTS idx_term_discoveries_pending ON term_discoveries(status, count DESC, first_at);
CREATE TABLE IF NOT EXISTS term_discovery_heads (
    publication_key text COLLATE "C" PRIMARY KEY,   -- canonical site + host + path + sorted query (tracking params dropped)
    revision text COLLATE "C" NOT NULL,              -- the publisher's current public revision
    content_hash text NOT NULL,                     -- sha256 of the canonical title + text at that revision
    url text NOT NULL,                              -- canonical URL
    status text NOT NULL DEFAULT 'public',          -- public | withdrawn (unpublished, hidden or deleted)
    updated_at text NOT NULL DEFAULT ov_now()
);
CREATE TABLE IF NOT EXISTS term_discovery_publications (
    publication_key text COLLATE "C" NOT NULL,
    revision text COLLATE "C" NOT NULL,
    service text NOT NULL,                          -- verified publishing service (token subject)
    site text NOT NULL,
    url text NOT NULL,                              -- canonical URL
    content_hash text NOT NULL,
    status text NOT NULL DEFAULT 'running',         -- running | done | failed
    lease_until bigint,                             -- ms; an expired running lease may be reclaimed
    attempts integer NOT NULL DEFAULT 0,
    submissions integer NOT NULL DEFAULT 0,   -- cumulative AI run submissions for this revision
    result_json text,
    error text,
    created_at text NOT NULL DEFAULT ov_now(),
    updated_at text NOT NULL DEFAULT ov_now(),
    completed_at text,
    PRIMARY KEY (publication_key, revision)
);
CREATE INDEX IF NOT EXISTS idx_term_discovery_publications_status ON term_discovery_publications(status, lease_until);
CREATE TABLE IF NOT EXISTS term_discovery_pages (
    publication_key text COLLATE "C" NOT NULL,
    url text NOT NULL,
    name_key text COLLATE "C" NOT NULL,
    site text,
    seen_at text NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (publication_key, name_key)
);
CREATE TABLE IF NOT EXISTS term_discovery_reviews (
    day text COLLATE "C" PRIMARY KEY,
    created_at text NOT NULL DEFAULT ov_now(),
    pending integer NOT NULL,
    top_json text NOT NULL
);
