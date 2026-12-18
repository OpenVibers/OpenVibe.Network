-- phase: expand
-- A second address for OpenVibe.Help's answer page (/citation-needed), set by an admin in Settings; empty means none.
INSERT INTO site_settings (key, value, type) VALUES ('help_answers_alias', '', 'string') ON CONFLICT (key) DO NOTHING;
