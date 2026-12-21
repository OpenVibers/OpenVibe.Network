'use strict';
// Work rows have one lifecycle: Work publishes /api/v1/feed/public (site-feeds.js reads it, with explicit
// withdrawals/restored consumed by #1576). The old hand-written /api/v1/jobs collector (`work-jobs`) used a
// different limit/clock and stripped salary from overlapping cards, restoring rows the site feed had dropped and
// overwriting full card fields behind a 304. It is retired: no source ever calls /api/v1/jobs, a full Work feed
// refresh repairs any stripped card, a later 304 keeps the card's full fields, and a Work 503 retains the card.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');
const { createSiteFeeds } = require('../server/feed/site-feeds');

const WORK = 'https://openvibe.work';
const JOB_ID = 'job_yz2qr4vbs67s290keb90bgvgxx';
const JOB_URL = `${WORK}/jobs/${JOB_ID}`;
const FULL_TEXT = 'Northwind Labs · Berlin · Remote · Permanent · €120,000 · Own the release pipeline.';
const FULL_ITEM = {
    id: JOB_ID, type: 'job', kind: 'work', title: 'Staff Platform Engineer', text: FULL_TEXT, url: JOB_URL,
    at: '2026-12-21T08:00:00.000Z',
};

(async () => {
    const db = getDb();
    const workRow = () => db.prepare("SELECT source_id, title, text, url, occurred_at FROM feed_items WHERE source_service = 'work' AND source_type = 'job' AND source_id = ?").get(JOB_ID);
    const resetWork = async () => {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'work'").run();
        await db.prepare("DELETE FROM feed_source_runs WHERE name = 'work-jobs'").run();
    };
    try {
        await resetWork();
        // A stale card as the old collector left it: stripped text (no salary) and an old clock.
        await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at)
            VALUES ('work', 'job', ?, 'work', 'Legacy stripped title', 'Northwind Labs · Berlin — Own the release pipeline.', ?, 'work', 'Work', 'system', 'public', '2026-12-01T00:00:00.000Z')`)
            .run(JOB_ID, JOB_URL);

        let clock = Date.parse('2026-12-21T09:00:00.000Z');
        let workTag = '"work-v1"';
        let workFeedResponse = () => new Response(JSON.stringify({
            site: 'work', site_name: 'Work', items: [FULL_ITEM], withdrawn: [], restored: [],
        }), { status: 200, headers: { 'content-type': 'application/json', etag: workTag } });
        const asked = [];
        const fetchImpl = async (url, opts = {}) => {
            const u = String(url);
            const inm = (opts.headers && opts.headers['If-None-Match']) || null;
            asked.push({ url: u, inm });
            if (u === `${WORK}/api/v1/feed/public?limit=50`) {
                if (inm === workTag) return new Response(null, { status: 304 });
                return workFeedResponse();
            }
            return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
        };
        const src = createFeedSources({
            db, fetchImpl, now: () => clock, log: { warn() {} },
            config: { networkUrl: 'https://openvibe.network', feed: {
                sites: [{ id: 'work', name: 'Work', url: WORK }],
            } },
        });
        assert.ok(!src.SOURCES.includes('work-jobs'), 'the legacy Work collector is not scheduled');
        assert.strictEqual(src.workJobs, undefined, 'the legacy Work reader is retired');

        await src.runOnce({ force: true });
        assert.ok(!asked.some((entry) => entry.url.includes('/api/v1/jobs')), 'no source polls Work\'s old /api/v1/jobs reader');
        assert.ok(asked.some((entry) => entry.url === `${WORK}/api/v1/feed/public?limit=50`), 'Work is read from its own feed list');
        let row = await workRow();
        assert.ok(row, 'the Work card exists');
        assert.strictEqual(row.title, 'Staff Platform Engineer', 'the Work feed repairs the card title');
        assert.strictEqual(row.text, FULL_TEXT, 'the Work feed restores salary and the full card text');
        assert.strictEqual(row.url, JOB_URL, 'the card opens Work\'s own page');

        // The next poll is conditional (If-None-Match -> 304): the card keeps its full fields and nothing else writes it.
        clock += 5 * 60 * 1000;
        asked.length = 0;
        await src.runOnce({ force: true });
        assert.deepStrictEqual(asked.filter((entry) => entry.url.includes('openvibe.work')).map((entry) => [entry.url, entry.inm]),
            [[`${WORK}/api/v1/feed/public?limit=50`, workTag]], 'the Work feed is read once conditionally, never through /api/v1/jobs');
        row = await workRow();
        assert.strictEqual(row.title, 'Staff Platform Engineer', 'a 304 leaves the title intact');
        assert.strictEqual(row.text, FULL_TEXT, 'a 304 leaves the salary text intact');

        // Work 503 retains the existing card (no deletion/withdrawal on a temporary failure), and the ETag state is preserved
        // so the next successful conditional poll can still answer 304 without rewriting.
        await resetWork();
        let feedMode = 200;
        let feedInm = [];
        const site = [{ id: 'work', name: 'Work', url: WORK }];
        const feeds = createSiteFeeds({
            db, now: () => clock, log: null, sites: site,
            fetchImpl: async (url, opts = {}) => {
                const incoming = (opts.headers && opts.headers['If-None-Match']) || null;
                feedInm.push(incoming);
                if (feedMode === 503) return new Response(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }), {
                    status: 503, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
                });
                if (incoming === '"keep-v1"') return new Response(null, { status: 304 });
                return new Response(JSON.stringify({
                    site: 'work', site_name: 'Work', items: [FULL_ITEM], withdrawn: [], restored: [],
                }), { status: 200, headers: { 'content-type': 'application/json', etag: '"keep-v1"' } });
            },
        });
        await feeds.run();
        let retained = await workRow();
        assert.ok(retained && retained.text === FULL_TEXT, 'the initial Work poll stores the full card');
        assert.strictEqual(new Date(retained.occurred_at).toISOString(), FULL_ITEM.at, 'a new Work card uses the Work feed\'s publication clock');
        feedInm = [];
        feedMode = 503;
        const failed = await feeds.run();
        assert.strictEqual(failed.changed, 0, 'a Work 503 changes nothing');
        retained = await workRow();
        assert.ok(retained, 'a Work 503 retains the existing card');
        assert.strictEqual(retained.title, 'Staff Platform Engineer');
        assert.strictEqual(retained.text, FULL_TEXT);
        assert.strictEqual(retained.url, JOB_URL);
        assert.deepStrictEqual(feedInm, ['"keep-v1"'], 'the 503 request still sent the stored ETag');
        clock += 5 * 60 * 1000;
        feedMode = 200;
        const recovered = await feeds.run();
        assert.strictEqual(recovered.changed, 0, 'after a 503, the next poll can still answer 304 from the same ETag');
        assert.ok(feedInm.includes('"keep-v1"'));
        const after = await workRow();
        assert.ok(after && after.text === FULL_TEXT, 'the card keeps its full fields after recovery');

        console.log('feed-work-lifecycle: Work has one authoritative lifecycle and no legacy reader fights it');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
