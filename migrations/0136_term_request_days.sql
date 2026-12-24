-- phase: expand
-- OpenVibe Terms (plan 330): the day's term requests per caller, so POST /api/v1/terms/request keeps its 30 a day across
-- a restart, a deploy and every process (server/terms/index.js requestCounts). `who` is a SHA-256 of the limit's name and
-- the caller, never the account id itself; only the current UTC day is kept (the first count of a day deletes older days).
CREATE TABLE IF NOT EXISTS term_request_days (
    who text COLLATE "C" NOT NULL,      -- sha256 hex of 'terms.request|<actor>'
    day text NOT NULL,                  -- the UTC day, YYYY-MM-DD
    count integer NOT NULL DEFAULT 1,
    PRIMARY KEY (who, day)
);
CREATE INDEX IF NOT EXISTS idx_term_request_days_day ON term_request_days(day);
