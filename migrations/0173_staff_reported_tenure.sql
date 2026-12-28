-- phase: expand
-- staff_reported_tenure: when each person's *reported* staff role started. The staff list reports `owner` for
-- the admin the owner pin points at and their role otherwise (admin/staff-api.js), and a service that keeps
-- something for a staff member (the Workbench's "sends without asking") compares that date: a reported role
-- taken away and given back is another time, also when nobody looked in between. The pin lives in the
-- service's own setting, where no trigger can see it, so the list maintains this table itself: a reported
-- role seen for the first time, or seen different from what is stored, starts again now. Anything else keeps
-- the stored time, so the date is stable while nothing changed.
CREATE TABLE IF NOT EXISTS staff_reported_tenure (
    subject_id TEXT PRIMARY KEY,
    reported_role TEXT NOT NULL,
    since TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
