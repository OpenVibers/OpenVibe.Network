-- phase: expand
-- Never infer an account from a historical chat handle. A quest board already has a proven streamer subject.
ALTER TABLE fun_quest_boards ADD COLUMN chat_subject text;
CREATE INDEX fun_quest_boards_chat_subject ON fun_quest_boards (chat_subject, closes_at) WHERE chat_subject IS NOT NULL;
ALTER TABLE fun_plans ADD COLUMN chat_subject text;
CREATE INDEX fun_plans_chat_subject ON fun_plans (chat_subject) WHERE status = 'voting' AND chat_subject IS NOT NULL;
-- Old cursors cannot safely be attributed to a subject. Existing message IDs remain globally deduplicated.
CREATE INDEX fun_chat_seen_message_id ON fun_chat_seen (message_id);

