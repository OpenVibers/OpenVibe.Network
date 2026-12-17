-- phase: expand
-- Kept identical to server/seo/routes.js PUBLIC_PROFILE. Only indexable accounts participate.
-- On busy installations pre-create this index CONCURRENTLY outside the migration transaction.
CREATE INDEX IF NOT EXISTS users_public_profile_sitemap ON users (id)
WHERE COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND COALESCE(is_test, 0) = 0
    AND profile_public = 1 AND merged_into IS NULL AND deleted_at IS NULL
    AND (btrim(COALESCE(public_page_bio, '')) <> '' OR jsonb_array_length(CASE
        WHEN jsonb_typeof(public_page_links) = 'array' THEN public_page_links ELSE '[]'::jsonb END) > 0);
