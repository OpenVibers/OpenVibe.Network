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
        assert.strictEqual(new Date(row.occurred_at).toISOString(), FULL_ITEM.at, 'an overlapping legacy card takes the Work feed publication clock');

        // The next poll is conditional (If-None-Match -> 304): the card keeps its full fields and nothing else writes it.
        clock += 5 * 60 * 1000;
        asked.length = 0;
        await src.runOnce({ force: true });
        assert.deepStrictEqual(asked.filter((entry) => entry.url.includes('openvibe.work')).map((entry) => [entry.url, entry.inm]),
            [[`${WORK}/api/v1/feed/public?limit=50`, workTag]], 'the Work feed is read once conditionally, never through /api/v1/jobs');
        row = await workRow();
        assert.strictEqual(row.title, 'Staff Platform Engineer', 'a 304 leaves the title intact');
        assert.strictEqual(row.text, FULL_TEXT, 'a 304 leaves the salary text intact');
        assert.strictEqual(new Date(row.occurred_at).toISOString(), FULL_ITEM.at, 'a 304 keeps the repaired publication clock');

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

        // The cutover keeps a configured OV_WORK_URL transport (for example a loopback port) while card links stay
        // on Work's canonical public origin. The old /api/v1/jobs reader is never called.
        await resetWork();
        const transportAsked = [];
        const transport = 'http://127.0.0.1:4960';
        const transportSrc = createFeedSources({
            db, now: () => clock, log: { warn() {} },
            config: { networkUrl: 'https://openvibe.network', feed: {
                workUrl: transport,
                sites: [{ id: 'work', name: 'Work', url: WORK }],
            } },
            fetchImpl: async (url, opts = {}) => {
                const u = String(url);
                transportAsked.push({ url: u, inm: (opts.headers && opts.headers['If-None-Match']) || null });
                if (u === `${transport}/api/v1/feed/public?limit=50`) {
                    return new Response(JSON.stringify({ site: 'work', site_name: 'Work', items: [FULL_ITEM], withdrawn: [], restored: [] }), {
                        status: 200, headers: { 'content-type': 'application/json', etag: '"transport-v1"' },
                    });
                }
                return new Response(JSON.stringify({ error: 'not found' }), { status: 404, headers: { 'content-type': 'application/json' } });
            },
        });
        await transportSrc.runOnce({ force: true });
        assert.ok(transportAsked.some((entry) => entry.url === `${transport}/api/v1/feed/public?limit=50`), 'OV_WORK_URL is the feed transport');
        assert.ok(!transportAsked.some((entry) => entry.url.startsWith(`${WORK}/api/v1/feed/public`)), 'the public origin is not fetched when a configured transport exists');
        assert.ok(!transportAsked.some((entry) => entry.url.includes('/api/v1/jobs')), 'the retired jobs reader is never called through either address');
        const transported = await workRow();
        assert.ok(transported, 'the Work feed row came through the configured transport');
        assert.strictEqual(transported.url, JOB_URL, 'cards keep canonical public Work links');

        // Cutover reconciliation: legacy live-only rows outside a page are never deleted by absence; an expired
        // legacy-only row is removed only by an explicit withdrawal; overlapping rows take the feed publication time;
        // newly tracked and restored rows are created at their original clock; empty/partial pages and 304 preserve.
        await resetWork();
        const LIVE_ID = 'job_legacylive00000000000001';
        const EXPIRED_ID = 'job_legacyexpired0000000001';
        const NEW_ID = 'job_newtracked00000000000001';
        const RESTORED_ID = 'job_restoredoutside000000001';
        const jobUrl = (id) => `${WORK}/jobs/${id}`;
        const liveItem = {
            id: LIVE_ID, type: 'job', kind: 'work', title: 'Legacy live', text: 'Old live text', url: jobUrl(LIVE_ID),
            at: '2026-12-20T08:00:00.000Z',
        };
        const expiredItem = {
            id: EXPIRED_ID, type: 'job', kind: 'work', title: 'Legacy expired', text: 'Old expired text', url: jobUrl(EXPIRED_ID),
            at: '2026-12-19T08:00:00.000Z',
        };
        const newItem = {
            id: NEW_ID, type: 'job', kind: 'work', title: 'Newly tracked', text: FULL_TEXT, url: jobUrl(NEW_ID),
            at: '2026-12-21T07:00:00.000Z',
        };
        const restoredItem = {
            id: RESTORED_ID, type: 'job', kind: 'work', title: 'Restored outside page', text: FULL_TEXT, url: jobUrl(RESTORED_ID),
            at: '2026-12-18T08:00:00.000Z',
        };
        const legacyInsert = db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at)
            VALUES ('work', 'job', ?, 'work', ?, 'Legacy stripped text', ?, 'work', 'Work', 'system', 'public', ?)`);
        await legacyInsert.run(LIVE_ID, 'Legacy live stripped', jobUrl(LIVE_ID), '2026-12-01T00:00:00.000Z');
        await legacyInsert.run(EXPIRED_ID, 'Legacy expired stripped', jobUrl(EXPIRED_ID), '2026-12-01T00:00:00.000Z');
        await legacyInsert.run(JOB_ID, 'Legacy overlap stripped', JOB_URL, '2026-12-01T00:00:00.000Z');
        let reconcileTag = '"work-reconcile-1"';
        let reconcileBody = {
            site: 'work', site_name: 'Work',
            items: [FULL_ITEM, newItem],
            withdrawn: [{ type: 'job', id: EXPIRED_ID }],
            restored: [restoredItem],
        };
        const reconcileInm = [];
        const reconcileFetch = async (url, opts = {}) => {
            const inm = (opts.headers && opts.headers['If-None-Match']) || null;
            reconcileInm.push(inm);
            if (inm === reconcileTag) return new Response(null, { status: 304 });
            return new Response(JSON.stringify(reconcileBody), {
                status: 200, headers: { 'content-type': 'application/json', etag: reconcileTag },
            });
        };
        const reconcileFeeds = createSiteFeeds({
            db, now: () => clock, log: null, sites: [{ id: 'work', name: 'Work', url: WORK }], fetchImpl: reconcileFetch,
        });
        const reconcileRows = async () => await db.prepare("SELECT source_id, title, text, occurred_at FROM feed_items WHERE source_service = 'work' ORDER BY source_id").all();
        await reconcileFeeds.run();
        let recRows = await reconcileRows();
        assert.deepStrictEqual(recRows.map((r) => r.source_id).sort(), [JOB_ID, LIVE_ID, NEW_ID, RESTORED_ID].sort(),
            'expired legacy-only row is withdrawn; live legacy-only history, overlap, new and restored rows remain');
        assert.strictEqual(recRows.find((r) => r.source_id === JOB_ID).text, FULL_TEXT, 'overlap refreshes card text');
        assert.strictEqual(new Date(recRows.find((r) => r.source_id === JOB_ID).occurred_at).toISOString(), FULL_ITEM.at,
            'overlap takes the Work feed publication time');
        assert.strictEqual(new Date(recRows.find((r) => r.source_id === RESTORED_ID).occurred_at).toISOString(), restoredItem.at,
            'restored outside-page row keeps its original publication time');
        assert.strictEqual(recRows.find((r) => r.source_id === LIVE_ID).title, 'Legacy live stripped',
            'a live legacy-only card absent from the page is not deleted by absence');

        reconcileInm.length = 0;
        await reconcileFeeds.run();
        assert.deepStrictEqual(reconcileInm, [reconcileTag], 'the reconciled ETag answers 304');
        recRows = await reconcileRows();
        assert.deepStrictEqual(recRows.map((r) => r.source_id).sort(), [JOB_ID, LIVE_ID, NEW_ID, RESTORED_ID].sort(),
            'a 304 preserves the reconciled cards and does not delete legacy history');
        assert.strictEqual(new Date(recRows.find((r) => r.source_id === JOB_ID).occurred_at).toISOString(), FULL_ITEM.at);

        // An empty/partial page with explicit withdrawals owns removals: rows not listed stay until withdrawn.
        reconcileTag = '"work-reconcile-2"';
        reconcileBody = { site: 'work', site_name: 'Work', items: [], withdrawn: [], restored: [] };
        await reconcileFeeds.run();
        recRows = await reconcileRows();
        assert.deepStrictEqual(recRows.map((r) => r.source_id).sort(), [JOB_ID, LIVE_ID, NEW_ID, RESTORED_ID].sort(),
            'an empty page never deletes still-public rows by absence');
        reconcileTag = '"work-reconcile-3"';
        reconcileBody = {
            site: 'work', site_name: 'Work', items: [newItem], withdrawn: [{ type: 'job', id: JOB_ID }], restored: [],
        };
        await reconcileFeeds.run();
        recRows = await reconcileRows();
        assert.deepStrictEqual(recRows.map((r) => r.source_id).sort(), [LIVE_ID, NEW_ID, RESTORED_ID].sort(),
            'a partial page removes only explicitly withdrawn rows');
        const finalInm = reconcileInm.length;
        await reconcileFeeds.run();
        assert.strictEqual(reconcileInm.length, finalInm + 1);
        assert.strictEqual(reconcileInm[reconcileInm.length - 1], reconcileTag, '304 follows the fully reconciled partial page');
        recRows = await reconcileRows();
        assert.deepStrictEqual(recRows.map((r) => r.source_id).sort(), [LIVE_ID, NEW_ID, RESTORED_ID].sort(),
            '304 after a partial page preserves the remaining cards');

        console.log('feed-work-lifecycle: Work has one authoritative lifecycle and no legacy reader fights it');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
