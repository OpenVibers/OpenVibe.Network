-- phase: expand
-- Plan 372: whether a history row was a private or mature page (1) or neither (0). Only rows known to be neither go to
-- the opt-in AI analysis; rows written before this (and by an older release) stay NULL, not known, and stay home.
ALTER TABLE user_history ADD COLUMN IF NOT EXISTS sensitive bigint;
