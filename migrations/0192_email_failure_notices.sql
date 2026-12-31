-- phase: expand
-- Failed mail rings the bell (server/notifications/email-watch.js): the UTC day an "Emails are failing" notice went to
-- the owner and the admins, at most one a day. A pass takes the day by inserting its row, inside the transaction that
-- writes the notices, so a restart or a second process finds the day taken and says nothing. Counts only, no address
-- and no person; days older than 30 are removed by the check itself.
CREATE TABLE IF NOT EXISTS email_failure_notices (
    day text COLLATE "C" PRIMARY KEY,
    failed bigint NOT NULL,
    addresses bigint NOT NULL,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
