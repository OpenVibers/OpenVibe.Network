-- phase: expand
-- The days of Network's own analytics whose distinct visitors are not known (server/analytics/rollup-check.js): a
-- day counted again from the raw requests after it had no rollup row and its private visitor hashes were already
-- deleted (ADR-021) has its page views and API calls back, but its visitors read 0 for good. One row per service and
-- day, written once by whichever check rebuilt it (the hourly one or scripts/analytics-rollups.js --apply), so the
-- admin panel keeps saying so across later checks and restarts instead of showing a 0. A service and a date only:
-- no visitor, account or request data.
CREATE TABLE IF NOT EXISTS analytics_visitors_unknown (
    service text COLLATE "C" NOT NULL,
    date text COLLATE "C" NOT NULL,
    marked_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (service, date)
);
