-- phase: expand
-- The footer's "who is online" strip (GET /api/frame/online) is public: it names people to every visitor, signed in
-- or not. Being named there is its own choice, apart from "Show my status" (which only people you follow, DM or
-- befriend see), and it is off until the person turns it on in Edit Profile. Accounts made before this column read 0.
ALTER TABLE users ADD COLUMN IF NOT EXISTS online_listed bigint NOT NULL DEFAULT 0;
