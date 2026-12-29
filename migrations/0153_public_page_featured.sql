-- phase: expand
-- A person's featured video or clip on their public page (plan 196): the address of one of their own public
-- feed items (kind video or clip), shown first on openvibe.network/@name. NULL (the default) pins nothing.
-- Additive: an older release never reads it.
ALTER TABLE users ADD COLUMN IF NOT EXISTS public_page_featured text;
