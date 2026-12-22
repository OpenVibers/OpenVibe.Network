-- phase: expand
-- Track feed withdrawals and restorations of Rent listings: a previously-served listing that becomes hidden, removed,
-- expired or past its deadline is withdrawn from OpenVibe.Network and marked here. If it becomes live again outside
-- the requested page it is returned in `restored` at its original timestamp until it enters `items`, when this flag is
-- cleared. Only the listing id and this state are stored (never title/description/location/price/contact/owner data).
ALTER TABLE rent_feed_publications
    ADD COLUMN IF NOT EXISTS withdrawn boolean NOT NULL DEFAULT false;
