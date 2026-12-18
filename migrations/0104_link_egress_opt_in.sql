-- phase: expand
-- New settings rows default off. Preserve both on and off for every existing row.
ALTER TABLE link_egress_settings ALTER COLUMN egress_via_link SET DEFAULT false;
