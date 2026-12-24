-- phase: expand
-- OpenVibe Terms backlinks follow their page's publication (plan-link-graph-1218, piece 2). publication_key is the
-- page's canonical key in term_discovery_heads (0134): when its publisher unpublishes, hides or deletes the page,
-- discovery deletes its term_mentions rows, a late mention report for it is refused, and the backlink read leaves out
-- any page whose head is withdrawn. A row recorded before this column existed has no key, so the read leaves it out
-- until its page is reported again (the upsert sets the key).
ALTER TABLE term_mentions ADD COLUMN IF NOT EXISTS publication_key text COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_term_mentions_publication ON term_mentions(publication_key);
