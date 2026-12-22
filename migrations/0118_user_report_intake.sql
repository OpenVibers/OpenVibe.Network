-- phase: expand
-- Plan 110: the anonymous intake count behind the public report transparency counts
-- (server/identity/report-transparency.js). One row per UTC month and reason, holding only how many reports were
-- filed: no subject, no id, no text, no day. Filing a report adds one here in the same transaction
-- (server/identity/user-reports.js file()). Account erasure deletes a person's user_reports rows (ADR-033) and leaves
-- this table alone, as nothing in it names anyone; so a finished month's published counts never change afterwards,
-- and comparing two reads cannot show that someone who filed or was reported was erased.
CREATE TABLE IF NOT EXISTS user_report_intake (
    month text COLLATE "C" NOT NULL CHECK (month ~ '^[0-9]{4}-[0-9]{2}$'),
    reason text COLLATE "C" NOT NULL,
    n bigint NOT NULL DEFAULT 0 CHECK (n >= 0),
    PRIMARY KEY (month, reason)
);
-- The reports filed before this table existed (and not erased since) count too.
INSERT INTO user_report_intake (month, reason, n)
SELECT substr(created_at, 1, 7), reason, count(*) FROM user_reports GROUP BY substr(created_at, 1, 7), reason
ON CONFLICT (month, reason) DO NOTHING;
