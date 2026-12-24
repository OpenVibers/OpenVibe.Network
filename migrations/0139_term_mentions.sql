-- phase: expand
-- OpenVibe Terms mentions (plan-link-graph-1218, piece 2): where each term is talked about across the network,
-- recorded by the linking site when it renders (the matching itself happens in shared ov-terms, in the linking
-- site's process; Network only stores the outcome). One row per (term, page): re-recording refreshes seen_at.
-- Backlinks on GET /api/v1/terms/:id read from here; Wiki's "Mentioned across OpenVibe" (piece 3) reads the same.
CREATE TABLE IF NOT EXISTS term_mentions (
    term_id text COLLATE "C" NOT NULL,
    url text COLLATE "C" NOT NULL,
    site text COLLATE "C",
    title text COLLATE "C",
    seen_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (term_id, url)
);
CREATE INDEX IF NOT EXISTS idx_term_mentions_term_seen ON term_mentions(term_id, seen_at DESC);
