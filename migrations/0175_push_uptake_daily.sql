-- phase: expand
-- Devices turned on for push, counted by where they were turned on from (plan 194: was it the Follow offer?).
-- One row per UTC day and source; no person, device, endpoint or page is stored. Written in the same transaction as
-- the device's first save (server/push/push-service.js subscribe); a device saved again is not counted twice.
CREATE TABLE IF NOT EXISTS push_uptake_daily (
    day text COLLATE "C" NOT NULL,
    source text COLLATE "C" NOT NULL,
    added bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (day, source)
);
