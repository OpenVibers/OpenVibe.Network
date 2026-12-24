'use strict';
// Today#379 FIX (Network side): the new site-feeds reader and the legacy Today reader must agree in both orders.
// Site-feeds ingestion keeps an existing card's structured starts_at and attribution, carries event actor subject
// from Today's public feed so a test-account event is excluded immediately even before the legacy reader runs, and
// the legacy reader still fills starts_at/attribution when it runs after site-feeds.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const store = require('../server/feed/store');

(async () => {
    const db = getDb();
    const NOW = Date.parse('2026-12-20T12:00:00Z');
    const PROBE = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
    const OWNER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
    await db.prepare("INSERT INTO users (username, password_hash, subject_id, is_test) VALUES ('oc2_feed_probe', 'x', ?, 1)").run(PROBE);
    await db.prepare("INSERT INTO users (username, password_hash, subject_id, is_test) VALUES ('oc2_feed_owner', 'x', ?, 0)").run(OWNER);
    await db.prepare("DELETE FROM feed_items WHERE source_service = 'today'").run();
    let answer = { items: [], withdrawn: [], restored: [], etag: '"t0"' };
    const seenAuth = [];
    const feeds = createSiteFeeds({
        db, now: () => NOW, log: null,
        sites: [{ id: 'today', name: 'Today', url: 'https://openvibe.today', authHeaders: () => ({ Authorization: 'Bearer today-test-token' }) }],
        fetchImpl: async (_url, opts = {}) => {
            seenAuth.push((opts.headers || {}).Authorization || null);
            return new Response(JSON.stringify({ site: 'today', site_name: 'Today', ...answer }), {
                status: 200, headers: { 'content-type': 'application/json', etag: answer.etag },
            });
        },
    });
    const item = (id, title, actor, at) => ({
        id, type: 'event', kind: 'event', title, text: 'Starts 2026-12-21 15:00 UTC · Details',
        url: `https://openvibe.today/e/${id}`, at,
        ...(actor ? { actor: { subject: actor } } : {}),
    });
    const todayRows = () => db.prepare("SELECT * FROM feed_items WHERE source_service = 'today' ORDER BY source_id").all();

    // Legacy reader first: its structured start and attribution survive the new reader's later poll.
    await store.upsertItem(db, {
        source_service: 'today', source_type: 'event', source_id: 'tev_legacyfirst000001', kind: 'event',
        title: 'Coming up: Legacy first', text: 'Starts 2026-12-21 15:00 UTC', url: 'https://openvibe.today/e/tev_legacyfirst000001',
        site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
        occurred_at: '2026-12-20T10:00:00.000Z', counts: {},
    });
    answer = {
        etag: '"t1"',
        items: [
            item('tev_legacyfirst000001', 'Coming up: Legacy first', OWNER, '2026-12-20T10:00:00.000Z'),
            item('tev_probe_new000000001', 'Coming up: Probe event', PROBE, '2026-12-20T11:00:00.000Z'),
        ],
    };
    await feeds.run();
    let rows = await todayRows();
    const legacy = rows.find((r) => r.source_id === 'tev_legacyfirst000001');
    assert.strictEqual(legacy.starts_at, '2026-12-21T15:00:00.000Z', 'site-feeds keeps the legacy structured start when its item has none');
    assert.strictEqual(legacy.actor_subject, OWNER, 'legacy attribution subject preserved');
    assert.strictEqual(legacy.origin, 'user', 'legacy user attribution preserved');
    // The new test-account event is already excluded by listItems before the legacy Today reader has run.
    let listed = (await store.listItems(db, { site: 'today', limit: 100 })).rows.map((r) => r.source_id);
    assert.ok(listed.includes('tev_legacyfirst000001'), 'ordinary public Today card is listed');
    assert.ok(!listed.includes('tev_probe_new000000001'), 'test-account event is excluded immediately from the public feed');
    const probe = rows.find((r) => r.source_id === 'tev_probe_new000000001');
    assert.strictEqual(probe.actor_subject, PROBE, 'site-feeds stores the event actor subject from Today feed');
    assert.strictEqual(probe.origin, 'user');

    // Legacy reader afterwards fills structured start for the site-feeds-first row; test exclusion remains.
    await store.upsertItem(db, {
        source_service: 'today', source_type: 'event', source_id: 'tev_probe_new000000001', kind: 'event',
        title: 'Coming up: Probe event', text: 'Starts 2026-12-21 15:00 UTC', url: 'https://openvibe.today/e/tev_probe_new000000001',
        site: 'today', site_name: 'Today', actor_subject: PROBE, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
        occurred_at: '2026-12-20T11:00:00.000Z', counts: {},
    });
    rows = await todayRows();
    assert.strictEqual(rows.find((r) => r.source_id === 'tev_probe_new000000001').starts_at, '2026-12-21T15:00:00.000Z');
    listed = (await store.listItems(db, { site: 'today', limit: 100 })).rows.map((r) => r.source_id);
    assert.ok(!listed.includes('tev_probe_new000000001'), 'test-account event stays excluded after the legacy reader runs');

    // Site-feeds first for an ordinary event: the later legacy read fills starts_at without losing attribution.
    answer = {
        etag: '"t2"',
        items: [item('tev_newfirst000000001', 'Coming up: New first', OWNER, '2026-12-20T09:00:00.000Z')],
    };
    await feeds.run();
    let newFirst = (await todayRows()).find((r) => r.source_id === 'tev_newfirst000000001');
    assert.strictEqual(newFirst.starts_at, '2026-12-21T15:00:00.000Z', 'site-feeds parses the card label when no explicit starts_at is present');
    assert.strictEqual(newFirst.actor_subject, OWNER);
    assert.strictEqual(newFirst.origin, 'user');
    await store.upsertItem(db, {
        source_service: 'today', source_type: 'event', source_id: 'tev_newfirst000000001', kind: 'event',
        title: 'Coming up: New first', text: 'Starts 2026-12-21 15:00 UTC', url: 'https://openvibe.today/e/tev_newfirst000000001',
        site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
        occurred_at: '2026-12-20T09:00:00.000Z', counts: {},
    });
    newFirst = (await todayRows()).find((r) => r.source_id === 'tev_newfirst000000001');
    assert.strictEqual(newFirst.starts_at, '2026-12-21T15:00:00.000Z');
    assert.strictEqual(newFirst.actor_subject, OWNER);
    assert.strictEqual(newFirst.origin, 'user');
    listed = (await store.listItems(db, { site: 'today', limit: 100 })).rows.map((r) => r.source_id);
    assert.ok(listed.includes('tev_newfirst000000001'), 'ordinary site-feeds-first event is listed');

    // A legacy user card updated by an item without actor keeps its attribution (defensive store preservation).
    await db.prepare("INSERT INTO feed_items (source_service, source_type, source_id, kind, title, text, url, site, site_name, actor_subject, origin, visibility, starts_at, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run('today', 'event', 'tev_legacy_no_actor1', 'event', 'Coming up: Legacy no actor', 'Starts 2026-12-21 15:00 UTC', 'https://openvibe.today/e/tev_legacy_no_actor1', 'today', 'Today', OWNER, 'user', 'public', '2026-12-21T15:00:00.000Z', '2026-12-20T08:00:00.000Z');
    answer = { etag: '"t3"', items: [item('tev_legacy_no_actor1', 'Coming up: Legacy no actor', null, '2026-12-20T08:00:00.000Z')] };
    await feeds.run();
    const kept = (await todayRows()).find((r) => r.source_id === 'tev_legacy_no_actor1');
    assert.strictEqual(kept.actor_subject, OWNER, 'a later system/default read does not erase attribution');
    assert.strictEqual(kept.origin, 'user', 'a later system/default read does not downgrade origin');
    assert.strictEqual(kept.starts_at, '2026-12-21T15:00:00.000Z', 'a later read without starts_at keeps the structured start');

    // Rescheduling keeps card text and structured start in sync in both reader orders, including a site-feed item
    // whose starts_at is only present as the card label (fallback) and legacy-later updates.
    const legacyResched = {
        source_service: 'today', source_type: 'event', source_id: 'tev_resched00000000001', kind: 'event',
        title: 'Coming up: Before move', text: 'Starts 2026-12-21 15:00 UTC · Details', url: 'https://openvibe.today/e/tev_resched00000000001',
        site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
        occurred_at: '2026-12-20T07:00:00.000Z', counts: {},
    };
    await store.upsertItem(db, legacyResched);
    answer = {
        etag: '"t4"',
        items: [{
            id: 'tev_resched00000000001', type: 'event', kind: 'event', title: 'Coming up: After move',
            text: 'Starts 2026-12-22 17:30 UTC · Details', url: 'https://openvibe.today/e/tev_resched00000000001',
            at: '2026-12-20T07:00:00.000Z', actor: { subject: OWNER }, starts_at: '2026-12-22T17:30:00.000Z',
        }],
    };
    await feeds.run();
    let resched = (await todayRows()).find((r) => r.source_id === 'tev_resched00000000001');
    assert.ok(resched.text.startsWith('Starts 2026-12-22 17:30 UTC'), 'site-feeds updates the rescheduled card text');
    assert.strictEqual(resched.starts_at, '2026-12-22T17:30:00.000Z', 'site-feeds updates the structured start when today item carries it');
    const { cardOf } = require('../server/feed/card');
    assert.strictEqual(cardOf(resched).starts_at, '2026-12-22T17:30:00.000Z', 'rescheduled card shows the new start');
    // Site-feeds item without starts_at but with the new label also updates; legacy afterwards agrees.
    answer = {
        etag: '"t5"',
        items: [{
            id: 'tev_resched00000000001', type: 'event', kind: 'event', title: 'Coming up: After move again',
            text: 'Starts 2026-12-23 09:15 UTC · Details', url: 'https://openvibe.today/e/tev_resched00000000001',
            at: '2026-12-20T07:00:00.000Z', actor: { subject: OWNER },
        }],
    };
    await feeds.run();
    resched = (await todayRows()).find((r) => r.source_id === 'tev_resched00000000001');
    assert.ok(resched.text.startsWith('Starts 2026-12-23 09:15 UTC'));
    assert.strictEqual(resched.starts_at, '2026-12-23T09:15:00.000Z', 'text label fallback keeps structured start in sync');
    // Site-feeds first with the old start, legacy after moving it again: both card text and structured start update.
    await db.prepare("DELETE FROM feed_items WHERE source_service = 'today' AND source_id = 'tev_resched2'||'0000000001'").run();
    answer = {
        etag: '"t6"',
        items: [{
            id: 'tev_resched200000000001', type: 'event', kind: 'event', title: 'Coming up: Site first',
            text: 'Starts 2026-12-21 15:00 UTC · Details', url: 'https://openvibe.today/e/tev_resched200000000001',
            at: '2026-12-20T06:00:00.000Z', actor: { subject: OWNER }, starts_at: '2026-12-21T15:00:00.000Z',
        }],
    };
    await feeds.run();
    await store.upsertItem(db, {
        source_service: 'today', source_type: 'event', source_id: 'tev_resched200000000001', kind: 'event',
        title: 'Coming up: Legacy moved', text: 'Starts 2026-12-24 10:00 UTC · Details', url: 'https://openvibe.today/e/tev_resched200000000001',
        site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-24T10:00:00.000Z',
        occurred_at: '2026-12-20T06:00:00.000Z', counts: {},
    });
    const moved = (await todayRows()).find((r) => r.source_id === 'tev_resched200000000001');
    assert.ok(moved.text.startsWith('Starts 2026-12-24 10:00 UTC'), 'legacy reschedule updates the card text');
    assert.strictEqual(moved.starts_at, '2026-12-24T10:00:00.000Z', 'legacy reschedule updates the structured start too');
    assert.strictEqual(cardOf(moved).starts_at, '2026-12-24T10:00:00.000Z');

    assert.ok(seenAuth.length > 0 && seenAuth.every((a) => a === 'Bearer today-test-token'), 'Today site feed sends its service token');

    // An outside-page site restore keeps the original feed position after a legacy restore, in either order and on
    // replay (no timestamp rewrite or duplicate card).
    const restoreId = 'tev_restorepos00000001';
    const restoredItem = {
        id: restoreId, type: 'event', kind: 'event', title: 'Coming up: Restored position',
        text: 'Starts 2026-12-21 15:00 UTC · Details', url: `https://openvibe.today/e/${restoreId}`,
        at: '2026-12-20T12:00:00.000Z', actor: { subject: OWNER }, starts_at: '2026-12-21T15:00:00.000Z',
    };
    const seedLegacy = async () => {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'today' AND source_id = ?").run(restoreId);
        await db.prepare('DELETE FROM feed_today_tombstones WHERE source_id = ?').run(restoreId);
        await store.upsertItem(db, {
            source_service: 'today', source_type: 'event', source_id: restoreId, kind: 'event',
            title: 'Coming up: Legacy position', text: 'Starts 2026-12-21 15:00 UTC · Details', url: `https://openvibe.today/e/${restoreId}`,
            site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
            occurred_at: '2026-12-18T08:00:00.000Z', counts: {},
        });
        const before = await db.prepare("SELECT id FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(restoreId);
        await store.removeItem(db, 'today', 'event', restoreId);
        return Number(before.id);
    };
    const positionRow = () => db.prepare("SELECT id, occurred_at FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(restoreId);
    const positionReceipt = () => db.prepare('SELECT * FROM feed_today_tombstones WHERE source_id = ?').get(restoreId);
    // Order A: Today site-feeds restoration arrives first from the receipt, then a legacy read, then replay.
    const originalIdA = await seedLegacy();
    answer = { etag: '"t7"', items: [], withdrawn: [], restored: [restoredItem] };
    await feeds.run();
    let pos = await positionRow();
    assert.strictEqual(Number(pos.id), originalIdA, 'site restore uses the tombstone feed id');
    assert.strictEqual(new Date(pos.occurred_at).toISOString(), '2026-12-18T08:00:00.000Z', 'site restore keeps the tombstone original timestamp');
    assert.strictEqual(await positionReceipt(), undefined, 'site restore consumes the receipt');
    answer = { etag: '"t8"', items: [item(restoreId, 'Coming up: Restored position', OWNER, '2026-12-20T12:00:00.000Z')] };
    await feeds.run();
    pos = await positionRow();
    assert.strictEqual(new Date(pos.occurred_at).toISOString(), '2026-12-18T08:00:00.000Z', 'later legacy/site read keeps the original position');
    // Order B: legacy restoration happens first, then Today site-feeds restored arrives and replay keeps position.
    const originalIdB = await seedLegacy();
    await store.upsertItem(db, {
        source_service: 'today', source_type: 'event', source_id: restoreId, kind: 'event',
        title: 'Coming up: Legacy restored first', text: 'Starts 2026-12-21 15:00 UTC · Details', url: `https://openvibe.today/e/${restoreId}`,
        site: 'today', site_name: 'Today', actor_subject: OWNER, origin: 'user', starts_at: '2026-12-21T15:00:00.000Z',
        occurred_at: '2026-12-20T12:00:00.000Z', counts: {},
    });
    pos = await positionRow();
    assert.strictEqual(Number(pos.id), originalIdB, 'legacy restore uses the tombstone feed id');
    assert.strictEqual(new Date(pos.occurred_at).toISOString(), '2026-12-18T08:00:00.000Z', 'legacy restore keeps the tombstone timestamp');
    answer = { etag: '"t9"', items: [], withdrawn: [], restored: [restoredItem] };
    await feeds.run();
    pos = await positionRow();
    assert.strictEqual(Number(pos.id), originalIdB, 'site restore after legacy keeps the same row');
    assert.strictEqual(new Date(pos.occurred_at).toISOString(), '2026-12-18T08:00:00.000Z', 'site restore after legacy does not rewrite the original timestamp');
    answer = { etag: '"t10"', items: [], withdrawn: [], restored: [restoredItem] };
    await feeds.run();
    pos = await positionRow();
    assert.strictEqual(new Date(pos.occurred_at).toISOString(), '2026-12-18T08:00:00.000Z', 'replayed site restore keeps the original timestamp');

    console.log('feed-today-orders: both Today readers preserve starts_at attribution and test-account exclusion');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
