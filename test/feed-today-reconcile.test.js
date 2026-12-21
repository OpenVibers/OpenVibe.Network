'use strict';
// Pre-rollout Today cards reconciliation: cards retained by the old reader (and absent from Today's new feed
// withdrawal receipt) are checked against Today's public event endpoint; stale non-public/missing cards are removed,
// still-public aging events stay as history and read failures retain the card for the next poll.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');

const TODAY = 'https://today.test';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');

(async () => {
    const db = getDb();
    const ids = () => db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'today' ORDER BY source_id").all();
    const seed = (id, title, startsAt) => db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at, starts_at)
        VALUES ('today', 'event', ?, 'event', ?, 'x', ?, 'today', 'Today', 'system', 'public', ?, ?)`)
        .run(id, title, `${TODAY}/e/${id}`, '2026-12-01T00:00:00.000Z', startsAt);
    const event = (id, extra = {}) => ({
        id, title: `Event ${id}`, description: 'desc', visibility: 'public', status: 'scheduled',
        starts_at: new Date(NOW + 86400000).toISOString(), created_at: '2026-12-01T00:00:00.000Z',
        owner_subject: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', ...extra,
    });
    const answers = {
        tev_UP: () => new Response(JSON.stringify(event('tev_UP')), { status: 200 }),
        tev_AGE: () => new Response(JSON.stringify(event('tev_AGE', { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' })), { status: 200 }),
        tev_CANCEL: () => new Response(JSON.stringify(event('tev_CANCEL', { status: 'cancelled' })), { status: 200 }),
        tev_FOLLOW: () => new Response('{"code":"today.not_found"}', { status: 404 }),
        tev_DELETED: () => new Response('{"code":"today.not_found"}', { status: 404 }),
        tev_PRIVATE: () => new Response(JSON.stringify(event('tev_PRIVATE', { visibility: 'followers' })), { status: 200 }),
        tev_ERR: () => new Response('{"code":"today.unavailable"}', { status: 503 }),
    };
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/events') {
            return new Response(JSON.stringify({ events: [event('tev_UP')], from: u.searchParams.get('from'), to: u.searchParams.get('to') }), { status: 200 });
        }
        const m = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
        if (m && answers[m[1]]) return answers[m[1]]();
        return new Response('{}', { status: 404 });
    };
    const src = createFeedSources({
        db, fetchImpl, now: () => NOW, log: { warn() {} },
        config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
    });
    try {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'today'").run();
        for (const id of ['tev_UP', 'tev_AGE', 'tev_CANCEL', 'tev_FOLLOW', 'tev_DELETED', 'tev_PRIVATE', 'tev_ERR']) {
            await seed(id, `Legacy ${id}`, id === 'tev_AGE' ? '2026-12-10T00:00:00.000Z' : new Date(NOW + 86400000).toISOString());
        }
        await src.todayEvents();
        const left = await ids();
        assert.deepStrictEqual(left.map((r) => r.source_id), ['tev_AGE', 'tev_ERR', 'tev_UP'],
            'cancelled, followers-only, private, deleted and 404 cards leave; aging public and temporary-error cards stay');
        assert.strictEqual(left.find((r) => r.source_id === 'tev_AGE').title, 'Legacy tev_AGE', 'aging public history keeps its card');
        assert.strictEqual(left.find((r) => r.source_id === 'tev_UP').title, 'Coming up: Event tev_UP', 'upcoming public card is refreshed');
        console.log('feed-today-reconcile: pre-rollout Today cards are reconciled without dropping public history');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
