-- phase: expand
-- Own-agent home internet (Link egress for a person's own agents) is on by default again, as before 0104: choosing your own
-- computer for an agent in the machine picker is the choice, the same as any agent that runs on your computer. Every saved
-- choice, on or off, is kept. Lending to other people stays its own switches, off.
ALTER TABLE link_egress_settings ALTER COLUMN egress_via_link SET DEFAULT true;
