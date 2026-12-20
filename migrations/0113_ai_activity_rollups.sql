-- phase: expand
-- AI activity rollups (plan-ai-activity-1217): per site/kind/UTC-hour action sums behind the
-- public /ai page. Only verified-public work is recorded (by the future Events consumer);
-- nothing per person is stored — no actor, event id, content, address or visitor.
CREATE TABLE IF NOT EXISTS ai_activity_rollups (
    site text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    hour_start timestamptz NOT NULL,
    actions integer NOT NULL DEFAULT 0 CHECK (actions >= 0),
    public_verified boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (site, kind, hour_start)
);
