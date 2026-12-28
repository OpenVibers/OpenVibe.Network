'use strict';

// Aggregate the public feed, not the tables of visits or messages. Only counts leave the database.
// One statement reads both the rolling window and fourteen complete UTC days. UTC midnight is
// independent of the database session time zone, even on a daylight-saving transition.
const SQL = `
WITH clock AS (SELECT ?::timestamptz AS t),
bounds AS (SELECT t, (date_trunc('day', t AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS midnight FROM clock),
periods AS (
  SELECT i, midnight - (14-i) * interval '24 hours' AS lo, midnight - (13-i) * interval '24 hours' AS hi
  FROM bounds CROSS JOIN generate_series(0,13) i
  UNION ALL SELECT 14, t - interval '24 hours', t FROM bounds
), eligible AS (
  SELECT occurred_at, CASE
    WHEN source_service='live' AND source_type='stream' THEN 'streams'
    WHEN (source_service='blog' AND source_type='post') OR (source_service='community' AND kind='post') THEN 'posts'
    WHEN source_service='media-hub' AND source_type='video' THEN 'videos'
    WHEN source_service='live' AND source_type='recording' THEN 'recordings'
    WHEN source_service='live' AND source_type='clip' THEN 'clips'
    WHEN source_service='live' AND source_type='episode' THEN 'stories'
    WHEN source_service='deals' AND source_type='offer' THEN 'deals'
    WHEN source_service='work' AND source_type='job' THEN 'jobs' END AS metric
  FROM feed_items f CROSS JOIN bounds
  WHERE f.occurred_at >= midnight - interval '336 hours' AND f.occurred_at <= t
    AND f.visibility='public'
    AND NOT (f.source_service='community' AND f.url ~ '/forum/(pastes|clips|videos)/item-[0-9]+(#.*|)$')
    AND NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id=f.actor_subject
        AND (u.is_test=1 OR u.deleted_at IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM feed_item_misses m WHERE m.item_id=f.id)
    AND NOT EXISTS (SELECT 1 FROM feed_withdrawals w WHERE w.source_service=f.source_service
        AND w.source_type=f.source_type AND w.source_id=f.source_id AND w.withdrawn)
), online AS (
  SELECT count(*) AS members FROM users
  WHERE subject_id=ANY(?::text[]) AND coalesce(is_test,0)=0 AND coalesce(is_banned,0)=0 AND deleted_at IS NULL
)
SELECT i, (SELECT members FROM online) AS members,
       count(*) FILTER (WHERE metric='streams') AS streams,
       count(*) FILTER (WHERE metric='posts') AS posts,
       count(*) FILTER (WHERE metric='videos') AS videos,
       count(*) FILTER (WHERE metric='recordings') AS recordings,
       count(*) FILTER (WHERE metric='clips') AS clips,
       count(*) FILTER (WHERE metric='stories') AS stories,
       count(*) FILTER (WHERE metric='deals') AS deals,
       count(*) FILTER (WHERE metric='jobs') AS jobs
FROM periods LEFT JOIN eligible ON
  (i<14 AND occurred_at>=lo AND occurred_at<hi) OR (i=14 AND occurred_at>lo AND occurred_at<=hi)
GROUP BY i ORDER BY i`;

// What people made first, then what the sites found. The menu shows the first eight that are not zero.
const CARDS = [
    ['now', 'Here now', 'https://openvibe.network/'],
    ['streams', 'Streams', 'https://openvibe.live/'],
    ['recordings', 'Recordings', 'https://openvibe.video/'],
    ['clips', 'Clips', 'https://openvibe.live/clips'],
    ['posts', 'Posts', 'https://openvibe.network/feed'],
    ['videos', 'New videos', 'https://openvibe.video/'],
    ['stories', 'Stories', 'https://openvibe.live/rundown'],
    ['deals', 'New deals', 'https://openvibe.deals/'],
    ['jobs', 'New jobs', 'https://openvibe.work/'],
];

async function localStats(db, presence, at) {
    const snap = presence ? presence.countInputs(at) : null;
    const rows = await db.prepare(SQL).all(new Date(at).toISOString(), snap ? snap.members : []);
    const latest = rows[14];
    if (!latest) throw new Error('frame.today_incomplete');
    return CARDS.flatMap(([id, label, href]) => {
        if (id === 'now' && !snap) return [];
        const value = id === 'now' ? Number(latest.members) + snap.guests : Number(latest[id]);
        const series = rows.slice(0,14).map(r => id === 'now' ? null : Number(r[id]));
        return [{ id, label, value, series, href }];
    });
}

module.exports = { localStats };
