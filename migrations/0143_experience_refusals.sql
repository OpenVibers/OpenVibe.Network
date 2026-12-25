-- phase: expand
-- A Quest earn whose experience a Levels limit refused (server/levels/coins.js): the coins were paid and the
-- experience was decided then, so scripts/backfill-levels.js, which runs without the live limits, must not count it
-- later. Only the ledger key and the limit, nothing about the person. Additive: an older release never reads it.
CREATE TABLE IF NOT EXISTS experience_refusals (
    service text NOT NULL,
    idempotency_key text NOT NULL,
    reason text NOT NULL,
    refused_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(service, idempotency_key)
);
