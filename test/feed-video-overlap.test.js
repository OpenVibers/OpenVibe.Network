'use strict';
// PostgreSQL overlap test for the shared per-video decision lock (feed_video_state): a publication, withdrawal,
// restoration and rollback really run on separate pooled transactions and the competing writer waits on the
// FOR UPDATE row lock before proceeding. Run with PostgreSQL: NETWORK_TEST_STORE=pg.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const store = require('../server/feed/store');
const { eventToItems } = require('../server/feed/events');

const PG = process.env.NETWORK_TEST_STORE === 'pg';
const OWNER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const eventItem = (id, o = {}) => eventToItems({
    event_id: `evt_ov_${id}_${o.n || 1}`, event_type: 'mediahub.video.published', version: 1, source: 'mediahub', visibility: 'public',
    actor: { type: 'user', id: OWNER }, subject: { type: 'video', id },
    timestamp: o.envelopeAt || '2026-12-21T12:30:00.000Z',
    payload: {
        upload: id, title: o.title || 'Event title', url: `https://openvibe.video/u/${id}`,
        published_at: o.at || '2026-12-21T09:00:00.000Z', description: o.description || 'Event caption',
        thumbnail_url: o.thumbnail || 'https://openvibe.media/event.jpg', counts: o.counts || { views: 1 },
    },
}).items[0];
const siteItem = (id, o = {}) => ({
    source_service: 'media-hub', source_type: 'video', source_id: id, kind: 'video',
    title: o.title || 'Site title', text: o.text === undefined ? 'Site caption' : o.text,
    url: `https://openvibe.video/u/${id}`, site: 'media-hub', site_name: 'Video',
    actor_subject: OWNER, actor_name: null, origin: 'user', visibility: 'public',
    picture_url: o.picture || 'https://openvibe.media/site.jpg', counts: o.counts || { views: 5 },
    occurred_at: o.at || '2026-12-21T09:00:00.000Z',
});

(async () => {
    if (!PG) {
        console.log('feed-video-overlap: skipped on PGlite (set NETWORK_TEST_STORE=pg for the PostgreSQL overlap checks)');
        process.exit(0);
    }
    const db = getDb();
    const clear = async (id) => {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video' AND source_id = ?").run(id);
        await db.prepare('DELETE FROM feed_video_state WHERE source_id = ?').run(id);
    };
    const row = async (id) => await db.prepare("SELECT title, text, picture_url, counts, occurred_at FROM feed_items WHERE source_service = 'media-hub' AND source_type = 'video' AND source_id = ?").get(id);
    const state = async (id) => await db.prepare('SELECT withdrawn, site_metadata FROM feed_video_state WHERE source_id = ?').get(id);

    // Starts firstBody in a transaction, waits until it signals after taking the per-video lock, starts secondCall,
    // verifies on PostgreSQL that secondCall is blocked on the feed_video_state lock, then releases the first.
    async function overlap(firstBody, secondCall) {
        let enteredResolve, releaseResolve;
        const entered = new Promise((r) => { enteredResolve = r; });
        const gate = new Promise((r) => { releaseResolve = r; });
        const first = db.tx(async () => await firstBody({ entered: enteredResolve, gate }));
        await Promise.race([entered, first.then(() => { throw new Error('first transaction finished without reaching the hold point'); })]);
        let settled = false;
        const second = secondCall();
        second.then(() => { settled = true; }, () => { settled = true; });
        try {
            const until = Date.now() + 10_000;
            for (;;) {
                const waiting = Number((await db.prepare(`SELECT COUNT(*) AS n FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()
                      AND wait_event_type = 'Lock' AND query ILIKE '%feed_video_state%'`).get()).n);
                if (waiting > 0) break;
                assert.ok(!settled, 'the competing write finished without waiting on the per-video lock');
                assert.ok(Date.now() < until, 'the competing write never waited on the per-video lock');
                await sleep(20);
            }
            releaseResolve();
            return await Promise.allSettled([first, second]);
        } catch (err) {
            releaseResolve();
            await Promise.allSettled([first, second]);
            throw err;
        }
    }

    // Publication overlaps a withdrawal: the withdrawal waits on the publication's lock, then commits after it and
    // removes the card; the withdrawn decision cannot be lost to the publication.
    const PUB = 'vup_ov_pub';
    await clear(PUB);
    let res = await overlap(async ({ entered, gate }) => {
        await store.applyVideoEvent(db, eventItem(PUB, { title: 'Overlap event' }));
        entered();
        await gate;
        return 'event';
    }, async () => await store.withdrawVideoItem(db, PUB));
    assert.strictEqual(res[0].status, 'fulfilled', String(res[0].reason));
    assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
    assert.strictEqual(await row(PUB), undefined, 'withdrawal after a waiting publication removes the card');
    assert.deepStrictEqual(await state(PUB), { withdrawn: true, site_metadata: false });

    // Withdrawal overlaps a restoration: the restoration waits, then commits its current site metadata and clears
    // the withdrawn decision.
    const REST = 'vup_ov_restore';
    await clear(REST);
    res = await overlap(async ({ entered, gate }) => {
        await store.withdrawVideoItem(db, REST);
        entered();
        await gate;
        return 'withdraw';
    }, async () => await store.applyVideoSiteItem(db, siteItem(REST, { title: 'Restored current', picture: 'https://openvibe.media/restored.jpg', counts: { views: 8 } })));
    assert.strictEqual(res[0].status, 'fulfilled', String(res[0].reason));
    assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
    assert.strictEqual((await row(REST)).title, 'Restored current');
    assert.strictEqual((await row(REST)).picture_url, 'https://openvibe.media/restored.jpg');
    assert.deepStrictEqual(await state(REST), { withdrawn: false, site_metadata: true });

    // Restoration overlaps a delayed publication: the event waits on the restoration, then sees the site-sourced
    // card and preserves its current metadata.
    const EVR = 'vup_ov_event_restore';
    await clear(EVR);
    res = await overlap(async ({ entered, gate }) => {
        await store.applyVideoSiteItem(db, siteItem(EVR, { title: 'Site authoritative', picture: 'https://openvibe.media/site.jpg', counts: { views: 6 } }));
        entered();
        await gate;
        return 'restore';
    }, async () => await store.applyVideoEvent(db, eventItem(EVR, { title: 'Late event', description: 'Old caption', thumbnail: 'https://openvibe.media/old.jpg', counts: { views: 1 } })));
    assert.strictEqual(res[0].status, 'fulfilled', String(res[0].reason));
    assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
    assert.strictEqual((await row(EVR)).title, 'Site authoritative', 'waiting event preserves site title');
    assert.strictEqual((await row(EVR)).picture_url, 'https://openvibe.media/site.jpg');
    assert.deepStrictEqual(await state(EVR), { withdrawn: false, site_metadata: true });

    // Rollback releases the lock and the rolled-back state; a waiting publication then retries and creates the card.
    const RB = 'vup_ov_rollback';
    await clear(RB);
    res = await overlap(async ({ entered, gate }) => {
        await store.applyVideoEvent(db, eventItem(RB, { n: 1, title: 'Rolled back event' }));
        entered();
        await gate;
        throw new Error('simulated rollback');
    }, async () => await store.applyVideoEvent(db, eventItem(RB, { n: 2, title: 'Retried event' })));
    assert.strictEqual(res[0].status, 'rejected');
    assert.match(String(res[0].reason && res[0].reason.message), /simulated rollback/);
    assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
    assert.strictEqual((await row(RB)).title, 'Retried event', 'waiting publication retries after rollback');
    assert.deepStrictEqual(await state(RB), { withdrawn: false, site_metadata: false });

    // Rollback of a withdrawal preserves the existing site card and metadata for a waiting publication.
    const RB2 = 'vup_ov_rollback_site';
    await clear(RB2);
    await store.applyVideoSiteItem(db, siteItem(RB2, { title: 'Rollback site', picture: 'https://openvibe.media/rollback.jpg' }));
    res = await overlap(async ({ entered, gate }) => {
        await store.withdrawVideoItem(db, RB2);
        entered();
        await gate;
        throw new Error('simulated withdrawal rollback');
    }, async () => await store.applyVideoEvent(db, eventItem(RB2, { title: 'Event after rollback', description: 'Old', thumbnail: 'https://openvibe.media/old.jpg', counts: { views: 1 } })));
    assert.strictEqual(res[0].status, 'rejected');
    assert.strictEqual(res[1].status, 'fulfilled', String(res[1].reason));
    assert.strictEqual((await row(RB2)).title, 'Rollback site', 'rolled-back withdrawal keeps the site card');
    assert.strictEqual((await row(RB2)).picture_url, 'https://openvibe.media/rollback.jpg');
    assert.deepStrictEqual(await state(RB2), { withdrawn: false, site_metadata: true });

    console.log('feed-video-overlap (PostgreSQL): publication, withdrawal, restoration and rollback/retry serialize on the per-video lock');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
