-- phase: expand
-- Faces (server/profile/faces.js): what /avatar/<name> answers for somebody without a picture. letters: today's letter
-- (the default); names: the drawing their name makes, the same one as on the pages.
INSERT INTO site_settings (key, value, type) VALUES ('faces', 'letters', 'string') ON CONFLICT (key) DO NOTHING;
