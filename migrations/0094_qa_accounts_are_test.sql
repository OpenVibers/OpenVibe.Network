-- phase: migrate
-- The QA walks' accounts (usernames starting ovqa) are test accounts, like ovprobe_ (server/identity/subjects.js): every
-- public surface leaves is_test accounts out. 12-11: ovqa1208walk's quests and forum posts reached the public feed.
UPDATE users SET is_test = 1 WHERE lower(username) LIKE 'ovqa%' AND COALESCE(is_test, 0) = 0;
