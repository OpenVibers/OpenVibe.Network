-- phase: expand
-- Plan 110: a safety report about an OpenVibe site (the footer's "Report a problem", sent on by OpenVibe.Help) goes
-- into the same queue as a report about a person, so staff holding staff.moderation.logs read one queue and the
-- public transparency counts (user_report_intake) count both. A row names either a person (target_subject) or a
-- site (site), never both. Additive: every existing row keeps its target, and an older release only ever reads
-- rows by target, so it never meets a site row except as a queue entry whose target is null.
ALTER TABLE user_reports ALTER COLUMN target_subject DROP NOT NULL;
ALTER TABLE user_reports ADD COLUMN IF NOT EXISTS site text COLLATE "C";
ALTER TABLE user_reports ADD COLUMN IF NOT EXISTS page_url text;      -- where the person was, as typed; never fetched
ALTER TABLE user_reports ADD COLUMN IF NOT EXISTS help_ticket text COLLATE "C";   -- tkt_<ULID> of the Help conversation
ALTER TABLE user_reports DROP CONSTRAINT IF EXISTS user_reports_person_or_site;
ALTER TABLE user_reports ADD CONSTRAINT user_reports_person_or_site CHECK ((target_subject IS NULL) <> (site IS NULL));
-- One open report per person and site, as for a person: filing again while it is open returns the open one.
CREATE UNIQUE INDEX IF NOT EXISTS uq_user_reports_open_site ON user_reports(reporter_subject, site) WHERE status = 'open' AND site IS NOT NULL;
