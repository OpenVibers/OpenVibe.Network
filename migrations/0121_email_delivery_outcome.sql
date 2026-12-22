-- phase: expand
-- Plan card 78 (OPS-05): "sent" only means Resend accepted the email. Keep Resend's message id on the row, and
-- its later delivered, delayed, bounced or complained report with that report's time and reason (no message
-- content). A null outcome on a sent row reads "accepted, delivery not reported".
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS provider_id text COLLATE "C";
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome text COLLATE "C"
    CHECK (outcome IN ('delivered', 'delayed', 'bounced', 'complained'));
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome_at text COLLATE "C";
ALTER TABLE email_delivery_log ADD COLUMN IF NOT EXISTS outcome_reason text COLLATE "C";
CREATE INDEX IF NOT EXISTS idx_email_delivery_provider ON email_delivery_log(provider_id) WHERE provider_id IS NOT NULL;
