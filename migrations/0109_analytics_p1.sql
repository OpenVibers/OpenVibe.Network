-- phase: expand
-- P1 is an independent store. Raw rows and distinct-visitor working sets rotate by UTC day;
-- published rollups have only site/bucket/bot/count, no subject or pseudonym.
CREATE TABLE analytics_p1_events (
    day date NOT NULL,
    source text NOT NULL,
    id uuid NOT NULL,
    "time" timestamptz NOT NULL,
    site text NOT NULL,
    route text,
    method text NOT NULL,
    status smallint NOT NULL,
    duration_ms integer NOT NULL,
    bytes bigint,
    kind text NOT NULL,
    client_class text NOT NULL,
    device_class text NOT NULL,
    referrer_host text,
    utm jsonb NOT NULL,
    country text,
    visitor text,
    session uuid,
    account text,
    anonymous boolean NOT NULL,
    PRIMARY KEY (day, source, id),
    CHECK (day = ("time" AT TIME ZONE 'UTC')::date),
    CHECK (NOT anonymous OR (account IS NULL AND visitor IS NULL AND session IS NULL
        AND referrer_host IS NULL AND utm = '{}'::jsonb))
) PARTITION BY RANGE (day);
CREATE INDEX analytics_p1_events_account ON analytics_p1_events (account, "time" DESC) WHERE account IS NOT NULL;

-- A separate receipt survives raw erasure and makes retries idempotent even across UTC days.
-- It has no analytics dimensions or person identifier. Rotate by expiry through bounded deletes.
CREATE TABLE analytics_p1_receipts (
    source text NOT NULL,
    id uuid NOT NULL,
    expires date NOT NULL,
    PRIMARY KEY (source, id)
);
CREATE INDEX analytics_p1_receipts_expires ON analytics_p1_receipts (expires, source, id);

-- A day-local visitor hash is never carried into another date and is not kept with historic counts.
-- hour=-1 is the independent daily distinct set, not a sum of hourly distinct counts.
CREATE TABLE analytics_p1_visitors (
    day date NOT NULL,
    site text NOT NULL,
    hour smallint NOT NULL CHECK (hour BETWEEN -1 AND 23),
    bot boolean NOT NULL,
    visitor text NOT NULL,
    PRIMARY KEY (day, site, hour, bot, visitor)
) PARTITION BY RANGE (day);

CREATE TABLE analytics_p1_rollups (
    day date NOT NULL,
    site text NOT NULL,
    hour smallint NOT NULL CHECK (hour BETWEEN -1 AND 23),
    bot boolean NOT NULL,
    requests bigint NOT NULL,
    anonymous_requests bigint NOT NULL,
    page_views bigint NOT NULL,
    visitors bigint NOT NULL,
    PRIMARY KEY (day, site, hour, bot),
    CHECK (page_views BETWEEN 0 AND requests AND visitors BETWEEN 0 AND page_views),
    CHECK (anonymous_requests BETWEEN 0 AND requests)
);
