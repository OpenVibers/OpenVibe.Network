-- phase: expand
-- Known in stream chats (server/identity/in-chats.js): a person's linked Twitch, Kick, YouTube or Discord account may say
-- to OpenVibe.Chat "this chatter is me", so their lines there wear their OpenVibe look. NULL (every row, and every link
-- made from now on) is off; the person turns it on for one linked account on /my, and it is the time they did. Linking a
-- different account of the same place in its stead clears it (server/auth/providers/routes.js link), and unlinking
-- removes the row.
ALTER TABLE linked_accounts ADD COLUMN IF NOT EXISTS in_chats_at text COLLATE "C";
