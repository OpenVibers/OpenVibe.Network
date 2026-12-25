-- phase: expand
-- How far back a site's latest whole read still answers for its rows (the review of #1684). A site's own feed page reads
-- a year, but a row is kept up to date only while the site's list reaches it: a list without `withdrawn` removes only
-- rows newer than its oldest item, so an older thing the site has since hidden or deleted stays in feed_items. Such a
-- row is shown past the feed's 60 days only while a span here covers it: covered_since NULL means the site withdraws
-- explicitly (it owns every removal of that type), a time means rows from then on. A read that answers for nothing (a
-- partial list, a 404) drops the site's spans, and its rows fall back to the 60 days. No person's data.
CREATE TABLE IF NOT EXISTS feed_source_spans (
    source_service text NOT NULL,
    source_type text NOT NULL,
    covered_since timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source_service, source_type)
);
