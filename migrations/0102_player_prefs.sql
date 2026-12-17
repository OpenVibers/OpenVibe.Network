-- phase: expand
-- Player choices that follow the account (M25): captions, caption language/size, volume, mute, speed, quality,
-- theater, autoplay-next, chat replay and timeline cards, beside display_prefs in the same store; additive,
-- an older release never reads this.
ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS player_prefs text COLLATE "C";
