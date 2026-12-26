-- phase: expand
-- Privacy-safe aggregate term click counts (plan-link-graph-1218, piece 7): how often each term's
-- link is followed, as one row per term per day. No person, address or visitor data is stored;
-- the counts only say which targets help, and feed the registry ranking later.
-- Numbered 0162, after main's 0161 (term_mentions_publication; main took 0156 for ai_activity_rollups): the
-- openvibe-sdk/db runner refuses a pending file numbered below an applied one, and two files with one number, so a
-- lower or shared number would stop production's boot.
CREATE TABLE IF NOT EXISTS term_clicks_daily (
    term_id text COLLATE "C" NOT NULL,
    day date NOT NULL,
    clicks integer NOT NULL DEFAULT 0 CHECK (clicks >= 0),
    PRIMARY KEY (term_id, day)
);
