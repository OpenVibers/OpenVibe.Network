-- phase: expand
-- Plan 167: verified mesh domains are looked up again once a day. record_missing_since is when the daily check first
-- found the _openvibe TXT record gone (NULL while it is there); the proof ends when it has been gone for
-- NETWORK_MESH_DOMAIN_LAPSE_DAYS. Rows from before this have NULL: their count starts at the first check that misses.
ALTER TABLE mesh_domains ADD COLUMN IF NOT EXISTS record_missing_since text COLLATE "C";
