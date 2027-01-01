-- phase: expand
-- Names that are dealt (server/identity/name-deal.js): three free names of two words for a visit, held ten minutes
-- so the one a person taps is always free. name_holds: a held name (lower-case) and the visit holding it, until
-- held_until. name_deal_visits: how many deals a visit had, for one hour. A visit is a random cookie and an address a
-- keyed hash; neither is kept in clear, and both tables remove their own old rows (sweep). No account is named here.
CREATE TABLE IF NOT EXISTS name_holds (
    name_key text COLLATE "C" PRIMARY KEY,
    visit_hash text COLLATE "C" NOT NULL,
    address_hash text COLLATE "C" NOT NULL,
    held_until bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS name_holds_visit ON name_holds (visit_hash);
CREATE INDEX IF NOT EXISTS name_holds_address ON name_holds (address_hash, held_until);
CREATE INDEX IF NOT EXISTS name_holds_until ON name_holds (held_until);
CREATE TABLE IF NOT EXISTS name_deal_visits (
    visit_hash text COLLATE "C" PRIMARY KEY,
    deals integer NOT NULL,
    until bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS name_deal_visits_until ON name_deal_visits (until);
-- off: today's way; staff: only staff may deal; on: new accounts are dealt their names.
INSERT INTO site_settings (key, value, type) VALUES ('names_dealt', 'off', 'string') ON CONFLICT (key) DO NOTHING;
