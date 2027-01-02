-- phase: expand
-- Routes (plan routes 12-22, R2): where OpenVibe's outgoing connections leave from. Expand only: new tables, and
-- nullable or defaulted columns on the link_egress tables, which stay the one record of who may use an exit.
CREATE TABLE network_route_locations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('node', 'hosted', 'direct')),
    node_id TEXT REFERENCES platform_node_principals(id),
    label TEXT NOT NULL CHECK (label IN ('official', 'community', 'yours')),
    region TEXT NOT NULL,
    ports JSONB,
    caps JSONB NOT NULL DEFAULT '{}',
    drain BOOLEAN NOT NULL DEFAULT false,
    enabled BOOLEAN NOT NULL DEFAULT false,
    revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE network_routes (
    name TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    project TEXT,
    allow JSONB NOT NULL,
    kind TEXT NOT NULL,
    strategy TEXT NOT NULL DEFAULT 'failover',
    roll_minutes INTEGER,
    when_none TEXT NOT NULL DEFAULT 'direct',
    official_only BOOLEAN NOT NULL DEFAULT false,
    caps JSONB NOT NULL DEFAULT '{}',
    enabled BOOLEAN NOT NULL DEFAULT false,
    paused JSONB,
    locations JSONB NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at BIGINT NOT NULL
);
CREATE INDEX network_routes_project ON network_routes(project);
-- One row per route and location, from every site's health reports: the shared breaker.
CREATE TABLE network_route_health (
    route TEXT NOT NULL,
    location TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'ok',
    connect_ms INTEGER,
    failures JSONB NOT NULL DEFAULT '[]',
    level INTEGER NOT NULL DEFAULT 0,
    breaker_until BIGINT,
    PRIMARY KEY (route, location)
);
-- A route credential is an egress session: its route, location and the one host and port it may reach.
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS route TEXT;
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS route_location TEXT;
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS route_host TEXT;
ALTER TABLE link_egress_sessions ADD COLUMN IF NOT EXISTS route_port INTEGER;
CREATE INDEX IF NOT EXISTS link_egress_sessions_route ON link_egress_sessions(route) WHERE route IS NOT NULL;
-- A person's machine carries other people's route connections only after its owner switches this on (off by default).
ALTER TABLE link_egress_devices ADD COLUMN IF NOT EXISTS routes_on BOOLEAN NOT NULL DEFAULT false;
