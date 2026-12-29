-- phase: expand
-- Plan card 78 (OPS-05): "sent" only means Resend accepted the email. Keep Resend's message id on the row, and
-- its strongest later report (delayed < delivered < bounced/failed/suppressed < complained) with that report's
-- time (ISO 8601 UTC) and reason (no message content). A null outcome on a sent row reads "accepted, delivery
-- not reported". Bounced, complained, failed and suppressed are failures, counted once.
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS provider_id text COLLATE "C";
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome text COLLATE "C"
    CHECK (outcome IN ('delivered', 'delayed', 'bounced', 'complained', 'failed', 'suppressed'));
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome_at text COLLATE "C";
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome_reason text COLLATE "C";
-- When Network received that report (ov_now(), like created_at): a failure reported days after the send is dated by
-- its receipt in the admin summary (last failure, failed in the last 24 hours), not by the send.
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome_received_at text COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_email_delivery_provider ON email_delivery_log(provider_id) WHERE provider_id IS NOT NULL;
-- A failure report for a send the log has no row for gets one stand-in row (email_type webhook:…), never two.
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_delivery_report_row ON email_delivery_log(provider_id)
    WHERE provider_id IS NOT NULL AND email_type LIKE 'webhook:%';

-- A report Resend sent before (or without) the send's own row: the strongest one per message id waits here until
-- the send's row exists, is applied to it once (with the stand-in row's removal, in one transaction), and is then
-- removed; a merge that did not finish is retried by the sweep. Unmatched ones are pruned after a day.
CREATE TABLE IF NOT EXISTS email_provider_reports (
    provider_id text COLLATE "C" PRIMARY KEY,
    outcome text COLLATE "C" NOT NULL
        CHECK (outcome IN ('delivered', 'delayed', 'bounced', 'complained', 'failed', 'suppressed')),
    outcome_at text COLLATE "C" NOT NULL,
    outcome_reason text COLLATE "C",
    received_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX IF NOT EXISTS idx_email_provider_reports_received ON email_provider_reports(received_at);
