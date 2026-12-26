-- phase: migrate
-- Retain historical labels; bind only identities the board actually recorded.
UPDATE fun_quest_boards SET chat_subject = streamer_subject
 WHERE streamer_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$' AND lower(chat_username) = lower(live_username);
UPDATE fun_quests q SET stream_url = CASE WHEN b.streamer_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'
  THEN 'https://openvibe.live/u/' || b.streamer_subject ELSE 'https://openvibe.live/' END
 FROM fun_quest_boards b WHERE b.id = q.board_id AND q.stream_url IS DISTINCT FROM CASE
  WHEN b.streamer_subject ~ '^usr_[0-9A-HJKMNP-TV-Z]{26}$'
  THEN 'https://openvibe.live/u/' || b.streamer_subject ELSE 'https://openvibe.live/' END;
