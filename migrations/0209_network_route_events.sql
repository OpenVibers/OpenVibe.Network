-- phase: expand
-- Routes' history (plan routes 12-22, R5): every network.route.changed and network.route.refused event, kept for the
-- admin page beside the outbox copy that is sent to Events (the outbox is a delivery queue, not a record). Written in
-- the transaction that writes the event (server/link/routing.js announce). Expand only: a new table.
CREATE TABLE network_route_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    route TEXT NOT NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    created_at BIGINT NOT NULL
);
CREATE INDEX network_route_events_route ON network_route_events(route, id);
