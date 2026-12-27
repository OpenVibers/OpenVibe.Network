-- phase: expand
-- The person's dismissal watermark survives refreshes, devices and service restarts.
CREATE TABLE IF NOT EXISTS action_failure_dismissals (
    subject text COLLATE "C" PRIMARY KEY,
    cleared_through bigint NOT NULL
);
CREATE TABLE IF NOT EXISTS action_retry_results (
    subject text COLLATE "C" NOT NULL,
    service text COLLATE "C" NOT NULL,
    item_id text COLLATE "C" NOT NULL,
    result text,            -- null while the retry is being asked for: the claim one tap holds
    created_at bigint NOT NULL,
    PRIMARY KEY (subject, service, item_id)
);

CREATE TABLE IF NOT EXISTS speech_allowance_pauses (
    subject text COLLATE "C" PRIMARY KEY,
    retry_at bigint NOT NULL
);
