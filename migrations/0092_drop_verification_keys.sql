-- phase: contract
-- after: 0091
-- Reservation keys are gone (Network #904, 2026-11-13; the owner: "no one needs it … no remnants"): the Keys tab, the
-- /api/admin/verification-keys routes, the database helpers and the sign-up's claim code were removed, and nothing has
-- read or written this table since. It held 0 rows on 2026-11-30. 0091 was applied on 2026-11-20, so this runs at the
-- next boot. Its three indexes (idx_vkeys_key, idx_vkeys_target, idx_vkeys_status) go with it.
DROP TABLE IF EXISTS verification_keys;
