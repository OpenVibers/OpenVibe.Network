-- phase: expand
-- Pending feed deliveries and their new publications (Fun#376). An ack-capable consumer sends X-Feed-Ack: 1,
-- receives an ack token on the 200 body, applies the body, then POSTs /api/v1/feed/public/ack?ack=<token>.
-- Publications are held here and promoted to fun_feed_publications only by that acknowledgement, so an ambiguous
-- disconnect can neither record a publication the consumer never saw nor later withdraw it. Deliveries keep their
-- token for ACK_RETENTION (7 days); older pending deliveries are pruned after 30 days. Only the delivery token,
-- kind and row id are stored (never public text or personal data).
CREATE TABLE IF NOT EXISTS fun_feed_deliveries (
    token           text PRIMARY KEY,
    created_at      timestamptz NOT NULL DEFAULT now(),
    acknowledged_at timestamptz
);
CREATE INDEX IF NOT EXISTS fun_feed_deliveries_created_at
    ON fun_feed_deliveries (created_at);
CREATE TABLE IF NOT EXISTS fun_feed_pending_publications (
    token      text NOT NULL REFERENCES fun_feed_deliveries(token) ON DELETE CASCADE,
    kind       text NOT NULL CHECK (kind IN ('quest', 'plan')),
    source_id  text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (token, kind, source_id)
);
CREATE INDEX IF NOT EXISTS fun_feed_pending_publications_token
    ON fun_feed_pending_publications (token);
