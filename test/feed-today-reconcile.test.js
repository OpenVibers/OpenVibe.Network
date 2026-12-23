'use strict';
// Pre-rollout Today cards reconciliation: cards retained by the old reader (and absent from Today's new feed
// withdrawal receipt) are checked against Today's authenticated feed_status receipt with a cursor and bounded time
// budget. Only a matching verified status-only removed/hidden result removes a card: removed purges the active card
// and any receipt, hidden keeps one recoverable position receipt, and still-public aging history stays. Public
// returns restore at the original position in either reader order; indistinguishable 404, malformed, partial,
// unavailable and 429 replies retain cards and positions.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const store = require('../server/feed/store');

const TODAY = 'https://today.test';
const NOW = Date.parse('2026-12-21T12:00:00.000Z');

(async () => {
    const db = getDb();
    const rows = () => db.prepare(`SELECT source_id, title, text, url, starts_at, occurred_at FROM feed_items
        WHERE source_service = 'today' ORDER BY occurred_at DESC, source_id DESC`).all();
    const tombstones = () => db.prepare('SELECT source_id FROM feed_today_tombstones ORDER BY source_id').all();
    const cursor = async () => {
        const row = await db.prepare("SELECT value FROM feed_state WHERE key = 'today-reconcile'").get();
        return row && row.value && typeof row.value.cursor === 'string' ? row.value.cursor : '';
    };
    const reset = async () => {
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'today'").run();
        await db.prepare('DELETE FROM feed_today_tombstones').run();
        await db.prepare("DELETE FROM feed_state WHERE key = 'today-reconcile'").run();
    };
    const seed = (id, title, startsAt, occurredAt = '2026-12-01T00:00:00.000Z') => db.prepare(`INSERT INTO feed_items
        (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at, starts_at)
        VALUES ('today', 'event', ?, 'event', ?, 'Legacy text', ?, 'today', 'Today', 'system', 'public', ?, ?)`)
        .run(id, title, `${TODAY}/e/${id}`, occurredAt, startsAt);
    const event = (id, extra = {}) => ({
        id, title: `Event ${id}`, description: 'desc', visibility: 'public', status: 'scheduled',
        starts_at: new Date(NOW + 86400000).toISOString(), created_at: '2026-12-01T00:00:00.000Z',
        owner_subject: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W', ...extra,
    });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    // Today #379's authenticated feed_status contract: a status-only { id, status: 'removed'|'hidden', at } receipt.
    const receipt = (id, status, at = '2026-12-21T11:00:00.000Z') => ({ id, status, at });
    const makeFetch = ({ upcoming = [], byId = () => json({}, 404), calls = null } = {}) => async (url, opts = {}) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/v1/events') {
            return json({ events: upcoming, from: u.searchParams.get('from'), to: u.searchParams.get('to') });
        }
        const match = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
        if (!match) return json({}, 404);
        const id = decodeURIComponent(match[1]);
        if (calls) calls.push(id);
        return await byId(id, opts);
    };
    // Network's own short-lived today.feed.reconcile token (production mints it from its signing key); a source
    // built with selfToken: null models a Network without one, whose status-only receipts are not verified.
    const SVC_TOKEN = () => 'today-svc-token';
    const makeSource = (fetchImpl, now = NOW, { selfToken = SVC_TOKEN } = {}) => createFeedSources({
        db, fetchImpl, now: () => now, log: { warn() {} }, selfToken,
        config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
    });
    const strip = (list) => list.map((r) => r.source_id).sort();

    try {
        // (1) Explicit matching results: removals, kept aging history, and retention on partial/generic/invalid reads.
        await reset();
        const ids = ['tev_UP', 'tev_AGE', 'tev_CANCEL', 'tev_FOLLOW_CANCEL', 'tev_FOLLOW', 'tev_DELETED', 'tev_PRIVATE', 'tev_ERR',
            'tev_PARTIAL_EMPTY', 'tev_PARTIAL_FOLLOW', 'tev_206', 'tev_WRONG_ID', 'tev_GENERIC_404', 'tev_HTML_404',
            'tev_BAD_JSON', 'tev_410', 'tev_BAD_STATUS', 'tev_PUBLIC_404', 'tev_BAD_REMOVED', 'tev_BAD_HIDDEN'];
        for (const id of ids) await seed(id, `Legacy ${id}`, id === 'tev_AGE' ? '2026-12-10T00:00:00.000Z' : new Date(NOW + 86400000).toISOString());
        const answers = {
            tev_UP: () => json(event('tev_UP')),
            tev_AGE: () => json(event('tev_AGE', { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' })),
            tev_CANCEL: () => json(receipt('tev_CANCEL', 'removed')),
            tev_FOLLOW_CANCEL: () => json(receipt('tev_FOLLOW_CANCEL', 'removed')),
            tev_FOLLOW: () => json(receipt('tev_FOLLOW', 'hidden')),
            tev_DELETED: () => json(receipt('tev_DELETED', 'removed')),
            tev_PRIVATE: () => json(receipt('tev_PRIVATE', 'hidden')),
            tev_ERR: () => json({ code: 'today.unavailable' }, 503),
            tev_PARTIAL_EMPTY: () => json({}),
            tev_PARTIAL_FOLLOW: () => json({ id: 'tev_PARTIAL_FOLLOW', visibility: 'followers', status: 'scheduled' }),
            tev_206: () => new Response(JSON.stringify(event('tev_206', { visibility: 'followers' })), { status: 206, headers: { 'content-type': 'application/json' } }),
            tev_WRONG_ID: () => json(event('tev_OTHER')),
            tev_GENERIC_404: () => json({ error: 'not found' }, 404),
            tev_HTML_404: () => new Response('<html>not found</html>', { status: 404, headers: { 'content-type': 'text/html' } }),
            tev_BAD_JSON: () => new Response('{not json', { status: 200, headers: { 'content-type': 'application/json' } }),
            tev_410: () => json({ code: 'today.not_found' }, 410),
            tev_BAD_STATUS: () => json(event('tev_BAD_STATUS', { status: 'mystery' })),
            tev_PUBLIC_404: () => json({ code: 'today.not_found', message: 'No such event.' }, 404),
            tev_BAD_REMOVED: () => json({ id: 'tev_BAD_REMOVED', status: 'removed' }),
            tev_BAD_HIDDEN: () => json({ id: 'tev_BAD_HIDDEN', status: 'hidden', at: 'not-a-date' }),
        };
        await makeSource(makeFetch({
            upcoming: [event('tev_UP')],
            byId: async (id) => (answers[id] ? answers[id]() : json({}, 404)),
        })).todayEvents();
        const removed = ['tev_CANCEL', 'tev_FOLLOW_CANCEL', 'tev_FOLLOW', 'tev_DELETED', 'tev_PRIVATE'];
        const kept = ids.filter((id) => !removed.includes(id));
        const after = await rows();
        assert.deepStrictEqual(strip(after), kept.slice().sort(),
            'verified removed/hidden remove; partial 200/206, indistinguishable 404/410, malformed, invalid and unavailable keep');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_FOLLOW', 'tev_PRIVATE'].sort(),
            'verified hidden keeps one position receipt; verified removed including followers-only cancellation are purged');
        const receiptRow = await db.prepare('SELECT * FROM feed_today_tombstones WHERE source_id = ?').get('tev_FOLLOW');
        assert.deepStrictEqual(Object.keys(receiptRow).sort(), ['feed_id', 'occurred_at', 'removed_at', 'source_id'],
            'a tombstone stores only position metadata, never title, description, URL or actor');
        assert.strictEqual(after.find((r) => r.source_id === 'tev_UP').title, 'Coming up: Event tev_UP', 'upcoming public card is refreshed');
        assert.strictEqual(after.find((r) => r.source_id === 'tev_AGE').title, 'Legacy tev_AGE', 'still-public aging history keeps its card');
        assert.strictEqual(await cursor(), '', 'a full fast cycle clears the cursor');

        // (2) Tombstone restoration at the original position, outside the upcoming page, in either reader order.
        await reset();
        await seed('tev_RESTORE_OLD', 'Legacy old', new Date(NOW + 86400000).toISOString(), '2026-12-05T00:00:00.000Z');
        await seed('tev_RESTORE_MID', 'Legacy mid', new Date(NOW + 86400000).toISOString(), '2026-12-07T00:00:00.000Z');
        await seed('tev_KEEP_NEW', 'Legacy new', new Date(NOW + 86400000).toISOString(), '2026-12-10T00:00:00.000Z');
        const beforeRestore = {
            tev_RESTORE_OLD: () => json(receipt('tev_RESTORE_OLD', 'hidden')),
            tev_RESTORE_MID: () => json(receipt('tev_RESTORE_MID', 'hidden')),
            tev_KEEP_NEW: () => json(event('tev_KEEP_NEW', { status: 'done', starts_at: '2026-12-09T00:00:00.000Z', created_at: '2026-12-10T00:00:00.000Z' })),
        };
        await makeSource(makeFetch({ byId: async (id) => beforeRestore[id]() })).todayEvents();
        assert.deepStrictEqual(strip(await rows()), ['tev_KEEP_NEW'], 'the two non-public pre-rollout cards are removed');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_RESTORE_MID', 'tev_RESTORE_OLD']);
        const afterRestore = {
            tev_RESTORE_OLD: () => json(event('tev_RESTORE_OLD', { title: 'Restored old', created_at: '2026-12-20T00:00:00.000Z' })),
            tev_RESTORE_MID: () => json(event('tev_RESTORE_MID', { title: 'Restored mid', status: 'done', starts_at: '2026-12-08T00:00:00.000Z', created_at: '2026-12-20T00:00:00.000Z' })),
            tev_KEEP_NEW: () => json(event('tev_KEEP_NEW', { status: 'done', starts_at: '2026-12-09T00:00:00.000Z', created_at: '2026-12-10T00:00:00.000Z' })),
        };
        const created = await makeSource(makeFetch({ byId: async (id) => afterRestore[id]() })).todayEvents();
        assert.strictEqual(created, 2, 'both tombstoned public cards are restored as new cards');
        const restored = await rows();
        assert.deepStrictEqual(restored.map((r) => r.source_id), ['tev_KEEP_NEW', 'tev_RESTORE_MID', 'tev_RESTORE_OLD'],
            'restored cards return outside the upcoming page at their original positions');
        assert.strictEqual(new Date(restored.find((r) => r.source_id === 'tev_RESTORE_OLD').occurred_at).toISOString(), '2026-12-05T00:00:00.000Z',
            'restored old card keeps its original occurrence time despite a newer event.created_at');
        assert.strictEqual(new Date(restored.find((r) => r.source_id === 'tev_RESTORE_MID').occurred_at).toISOString(), '2026-12-07T00:00:00.000Z',
            'restored mid card keeps its original occurrence time');
        assert.strictEqual(restored.find((r) => r.source_id === 'tev_RESTORE_OLD').title, 'Coming up: Restored old');
        assert.deepStrictEqual(await tombstones(), [], 'restored tombstones are deleted');

        // Legacy restored first, then Today's feed restoration arrives: position is unchanged and no duplicate row.
        await store.upsertItem(db, {
            source_service: 'today', source_type: 'event', source_id: 'tev_RESTORE_OLD', kind: 'event',
            title: 'Coming up: Restored old from feed', text: 'Starts 2026-12-22 12:00 UTC', url: `${TODAY}/e/tev_RESTORE_OLD`,
            site: 'today', site_name: 'Today', origin: 'system', occurred_at: '2026-12-05T00:00:00.000Z',
            starts_at: new Date(NOW + 86400000).toISOString(),
        });
        assert.strictEqual((await rows()).filter((r) => r.source_id === 'tev_RESTORE_OLD').length, 1, 'feed restoration updates the same card');

        // Today's feed restoration arrives first (simulated upsert), then legacy reconciliation cleans the tombstone.
        await reset();
        await seed('tev_SITE_FIRST', 'Legacy site first', new Date(NOW + 86400000).toISOString(), '2026-12-06T00:00:00.000Z');
        await makeSource(makeFetch({ byId: async () => json(receipt('tev_SITE_FIRST', 'hidden')) })).todayEvents();
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_SITE_FIRST']);
        await store.upsertItem(db, {
            source_service: 'today', source_type: 'event', source_id: 'tev_SITE_FIRST', kind: 'event',
            title: 'Coming up: Site first', text: 'Starts 2026-12-22 12:00 UTC', url: `${TODAY}/e/tev_SITE_FIRST`,
            site: 'today', site_name: 'Today', origin: 'system', occurred_at: '2026-12-06T00:00:00.000Z',
            starts_at: new Date(NOW + 86400000).toISOString(),
        });
        await makeSource(makeFetch({ byId: async (id) => json(event(id, { title: 'Site first public' })) })).todayEvents();
        const siteRows = await rows();
        assert.strictEqual(siteRows.length, 1, 'site-feeds restoration and legacy reconciliation keep one card');
        assert.strictEqual(new Date(siteRows[0].occurred_at).toISOString(), '2026-12-06T00:00:00.000Z', 'original position is preserved');
        assert.deepStrictEqual(await tombstones(), [], 'an existing card clears its tombstone without another restore');

        // (2b) One original position across reader orders: a site-first removal and a legacy-first removal both keep
        // the original feed id/time, including equal timestamps, so restoring does not change feed order or cursors.
        await reset();
        const equalAt = '2026-12-10T12:00:00.000Z';
        const startsAt = new Date(NOW + 86400000).toISOString();
        const insertCard = (id, title) => db.prepare(`INSERT INTO feed_items
            (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at, starts_at)
            VALUES ('today', 'event', ?, 'event', ?, 'Legacy text', ?, 'today', 'Today', 'system', 'public', ?, ?)`)
            .run(id, title, `${TODAY}/e/${id}`, equalAt, startsAt);
        await insertCard('tev_POS_A', 'Position A');
        await insertCard('tev_POS_B', 'Position B');
        const original = await db.prepare(`SELECT id, source_id, occurred_at FROM feed_items
            WHERE source_service = 'today' ORDER BY occurred_at DESC, id DESC`).all();
        assert.deepStrictEqual(original.map((r) => r.source_id), ['tev_POS_B', 'tev_POS_A'], 'two cards share one timestamp ordered by feed id');
        const originalId = new Map(original.map((r) => [r.source_id, r.id]));

        // Site-first: site-feeds/removeItem removes the first card; only the position receipt remains.
        await store.removeItem(db, 'today', 'event', 'tev_POS_A');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_POS_A']);
        const posReceipt = await db.prepare('SELECT * FROM feed_today_tombstones WHERE source_id = ?').get('tev_POS_A');
        assert.strictEqual(Number(posReceipt.feed_id), originalId.get('tev_POS_A'), 'site-first withdrawal keeps the original feed id');
        assert.strictEqual(new Date(posReceipt.occurred_at).toISOString(), equalAt, 'site-first withdrawal keeps the original occurrence time');
        const agedEvent = (id) => event(id, { status: 'done', starts_at: '2026-12-09T00:00:00.000Z', created_at: equalAt });
        await makeSource(makeFetch({ byId: async (id) => json(agedEvent(id)) })).todayEvents();
        let equalRows = await db.prepare(`SELECT id, source_id, occurred_at FROM feed_items
            WHERE source_service = 'today' ORDER BY occurred_at DESC, id DESC`).all();
        assert.deepStrictEqual(equalRows.map((r) => [r.source_id, Number(r.id)]), [['tev_POS_B', Number(originalId.get('tev_POS_B'))], ['tev_POS_A', Number(originalId.get('tev_POS_A'))]],
            'site-first removal returns at the exact original position after aging out, without changing equal-timestamp order');
        assert.deepStrictEqual(await tombstones(), [], 'the restored card consumes its receipt');

        // Legacy-first: reconciliation removes the second card, then the upcoming page (or feed restore) puts it
        // back through store.upsertItem; original id/time and the feed cursor order stay unchanged.
        await makeSource(makeFetch({
            byId: async (id) => json(id === 'tev_POS_B'
                ? receipt(id, 'hidden')
                : event(id, { status: 'done', starts_at: '2026-12-09T00:00:00.000Z', created_at: equalAt })),
        })).todayEvents();
        assert.deepStrictEqual(strip(await rows()), ['tev_POS_A'], 'legacy reconciliation withdraws the other card');
        await makeSource(makeFetch({
            upcoming: [event('tev_POS_B', { created_at: '2026-12-20T00:00:00.000Z' })],
            byId: async (id) => json(event(id, { created_at: equalAt })),
        })).todayEvents();
        equalRows = await db.prepare(`SELECT id, source_id, occurred_at FROM feed_items
            WHERE source_service = 'today' ORDER BY occurred_at DESC, id DESC`).all();
        assert.deepStrictEqual(equalRows.map((r) => [r.source_id, Number(r.id)]), [['tev_POS_B', Number(originalId.get('tev_POS_B'))], ['tev_POS_A', Number(originalId.get('tev_POS_A'))]],
            'legacy-first restore keeps the original id/time so equal-timestamp order and keyset cursors do not move');
        assert.strictEqual(new Date(equalRows[0].occurred_at).toISOString(), equalAt);

        // (2c) An upcoming-list 503 skips only the list; healthy by-ID reconciliation still advances and keeps cards.
        await reset();
        await seed('tev_LISTDOWN_PRIVATE', 'Legacy private', startsAt);
        await seed('tev_LISTDOWN_PUBLIC', 'Legacy public', startsAt);
        const listDownCalls = [];
        const listDownFetch = async (url) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/events') return json({ code: 'today.unavailable' }, 503);
            const match = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            const id = decodeURIComponent(match[1]);
            listDownCalls.push(id);
            return id === 'tev_LISTDOWN_PRIVATE' ? json(receipt(id, 'hidden')) : json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' }));
        };
        await makeSource(listDownFetch).todayEvents();
        assert.deepStrictEqual(listDownCalls.slice().sort(), ['tev_LISTDOWN_PRIVATE', 'tev_LISTDOWN_PUBLIC'], 'by-ID reconciliation runs despite the list 503');
        assert.deepStrictEqual(strip(await rows()), ['tev_LISTDOWN_PUBLIC'], 'the private card is removed while the public card stays');
        assert.strictEqual(await cursor(), '', 'the bounded cursor finishes its cycle even when the upcoming list is unavailable');

        // (3a) More than 100 legacy cards are all checked in one fast poll (cursor walks past the old fixed first 100).
        await reset();
        const bulk = [];
        for (let i = 0; i < 130; i++) bulk.push(`tev_BULK_${String(i).padStart(3, '0')}`);
        const bulkStarts = new Date(NOW + 86400000).toISOString();
        const bulkValues = bulk.map((id, i) => `('today', 'event', '${id}', 'event', 'Legacy bulk ${i}', 'Legacy text', '${TODAY}/e/${id}', 'today', 'Today', 'system', 'public', '2026-12-01T00:00:00.000Z', '${bulkStarts}')`).join(', ');
        await db.prepare(`INSERT INTO feed_items
            (source_service, source_type, source_id, kind, title, text, url, site, site_name, origin, visibility, occurred_at, starts_at)
            VALUES ${bulkValues}`).run();
        const bulkCalls = [];
        const bulkAnswers = (id) => (id === 'tev_BULK_120'
            ? json(receipt(id, 'hidden'))
            : json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' })));
        await makeSource(makeFetch({ byId: async (id) => bulkAnswers(id), calls: bulkCalls })).todayEvents();
        assert.strictEqual(new Set(bulkCalls).size, 130, 'every legacy card beyond 100 is checked');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_BULK_120'], 'the later card beyond the old 100-card window is removed');
        assert.strictEqual((await rows()).length, 129, 'all other legacy cards remain as public history');

        // (3b) A hanging endpoint only consumes a bounded budget; the cursor resumes with the next cards on the next poll.
        await reset();
        const slowIds = ['tev_SLOW_0', 'tev_SLOW_1', 'tev_SLOW_2', 'tev_SLOW_3'];
        for (const id of slowIds) await seed(id, `Legacy ${id}`, new Date(NOW + 86400000).toISOString());
        let hang = true;
        const slowCalls = [];
        const slowFetch = async (url, opts = {}) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/events') return json({ events: [] });
            const match = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            const id = decodeURIComponent(match[1]);
            slowCalls.push(id);
            if (hang) {
                return await new Promise((_resolve, reject) => {
                    if (opts.signal && opts.signal.aborted) return reject(new Error('aborted'));
                    if (opts.signal) opts.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
                });
            }
            return json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' }));
        };
        const slowSource = makeSource(slowFetch);
        const started = Date.now();
        await slowSource.todayEvents();
        const elapsed = Date.now() - started;
        assert.ok(elapsed < 5000, `poll stays within its bounded time budget (${elapsed}ms)`);
        assert.ok(slowCalls.length >= 1 && slowCalls.length < slowIds.length, 'a hanging endpoint stops after a bounded number of cards');
        assert.strictEqual(await cursor(), slowCalls[slowCalls.length - 1], 'the cursor saves the last attempted card');
        assert.deepStrictEqual(strip(await rows()), slowIds.slice().sort(), 'timeouts retain all cards');
        hang = false;
        slowCalls.length = 0;
        await slowSource.todayEvents();
        assert.strictEqual(slowCalls[0], 'tev_SLOW_2', 'the next poll starts after the saved cursor instead of retrying the same first card');
        assert.deepStrictEqual(slowCalls.slice().sort(), ['tev_SLOW_0', 'tev_SLOW_1', 'tev_SLOW_2', 'tev_SLOW_3'], 'the next poll walks the remaining and wrapped cards');
        assert.strictEqual(await cursor(), '', 'finishing the full cycle resets the cursor');

        // (4) Erased owner accounts purge position receipts in both reader orders; active owners keep reversible hides
        // (including an indistinguishable public 404).
        await reset();
        const erasedSubject = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
        const activeSubject = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7Y';
        await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, deleted_at) VALUES (99101, 'erased-test', 'x', ?, '2026-12-21T00:00:00.000Z')").run(erasedSubject);
        await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, deleted_at) VALUES (99102, 'active-test', 'x', ?, NULL)").run(activeSubject);
        const startsAt2 = new Date(NOW + 86400000).toISOString();
        await seed('tev_ERASE_SITE', 'Erased site-first', startsAt2);
        await seed('tev_ACTIVE_SITE', 'Active site-first', startsAt2);
        await seed('tev_ERASE_LEGACY', 'Erased legacy-first', startsAt2);
        await seed('tev_ACTIVE_LEGACY', 'Active legacy-first', startsAt2);
        await db.prepare("UPDATE feed_items SET actor_subject = ? WHERE source_id IN ('tev_ERASE_SITE', 'tev_ERASE_LEGACY')").run(erasedSubject);
        await db.prepare("UPDATE feed_items SET actor_subject = ? WHERE source_id IN ('tev_ACTIVE_SITE', 'tev_ACTIVE_LEGACY')").run(activeSubject);
        // Site-first removal (site-feeds withdrawal path): erased owner gets no receipt; active owner keeps one.
        await store.removeItem(db, 'today', 'event', 'tev_ERASE_SITE');
        await store.removeItem(db, 'today', 'event', 'tev_ACTIVE_SITE');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_ACTIVE_SITE'], 'site-first account erasure purges its receipt');
        // Legacy-first reversible hidden receipt: an erased owner's receipt is purged while an active owner keeps one.
        const eraseCalls = [];
        await makeSource(makeFetch({
            byId: async (id) => { eraseCalls.push(id); return json(receipt(id, 'hidden')); },
            calls: eraseCalls,
        })).todayEvents();
        assert.deepStrictEqual((await rows()).map((r) => r.source_id), [], 'both legacy cards removed');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_ACTIVE_LEGACY', 'tev_ACTIVE_SITE'],
            'legacy-first erasure purges; an active account hidden receipt keeps its reversible position');
        // Indistinguishable 404 retains active cards and receipts; only a matching verified status-only removed purges them.
        await seed('tev_TOMB_PURGE', 'Tomb purge', startsAt2);
        await makeSource(makeFetch({ byId: async () => json(receipt('tev_TOMB_PURGE', 'hidden')) })).todayEvents();
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_ACTIVE_SITE', 'tev_TOMB_PURGE', 'tev_ACTIVE_LEGACY'].sort());
        await makeSource(makeFetch({ byId: async (id) => json({ code: 'today.not_found' }, 404) })).todayEvents();
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_ACTIVE_SITE', 'tev_TOMB_PURGE', 'tev_ACTIVE_LEGACY'].sort(),
            'indistinguishable 404 retains receipts and any recoverable positions');
        await makeSource(makeFetch({ byId: async (id) => json(receipt(id, 'removed')) })).todayEvents();
        assert.deepStrictEqual(await tombstones(), [], 'a matching verified removed receipt purges already-hidden receipts');
        // Restore one active card so the explicit site-feed withdrawal tests below keep their existing receipt subject.
        await seed('tev_ACTIVE_SITE', 'Active site-first', startsAt2);
        await store.removeItem(db, 'today', 'event', 'tev_ACTIVE_SITE');
        // A repeated generic withdrawal of an already-hidden event keeps its receipt (an extra option is ignored);
        // only the verified purge erases it.
        await store.removeItem(db, 'today', 'event', 'tev_ACTIVE_SITE', { permanent: true });
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_ACTIVE_SITE'], 'a generic withdrawal never erases a saved position');
        await store.purgeTodayEvent(db, 'tev_ACTIVE_SITE');
        assert.deepStrictEqual(await tombstones(), [], 'the verified purge deletes an existing receipt');

        // (5) Today's 429 rate limit stops the sweep at the first limited id; the cursor resumes there without
        // dropping cards or blocking later cards once the limit clears.
        await reset();
        for (const id of ['tev_RL_A', 'tev_RL_B', 'tev_RL_C']) await seed(id, `Rate limit ${id}`, startsAt2);
        const initialCalls = [];
        let limited = true;
        const limitFetch = async (url, opts = {}) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/events') return json({ events: [] });
            const m = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            const id = decodeURIComponent(m[1]);
            initialCalls.push(id);
            if (id === 'tev_RL_A') return json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' }));
            if (id === 'tev_RL_B' && limited) return new Response(JSON.stringify({ code: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' } });
            if (id === 'tev_RL_B') return json(receipt(id, 'hidden'));
            if (id === 'tev_RL_C') return json(receipt(id, 'removed'));
            return json({ events: [] });
        };
        const limitedSource = makeSource(limitFetch);
        await limitedSource.todayEvents();
        assert.deepStrictEqual(initialCalls, ['tev_RL_A', 'tev_RL_B'], 'sweep stops at the first 429 and does not check later cards');
        assert.strictEqual(await cursor(), 'tev_RL_A', 'cursor saves the last completed id before the rate-limited one');
        assert.deepStrictEqual((await rows()).map((r) => r.source_id), ['tev_RL_C', 'tev_RL_B', 'tev_RL_A'], 'no card dropped on the rate limit');
        assert.deepStrictEqual(await tombstones(), [], 'no receipt created for the rate-limited card');
        limited = false;
        const resumedCalls = [];
        const resumedFetch = async (url, opts = {}) => {
            const res = await limitFetch(url, opts);
            const u = new URL(String(url));
            const m = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            if (m) resumedCalls.push(decodeURIComponent(m[1]));
            return res;
        };
        await makeSource(resumedFetch).todayEvents();
        assert.strictEqual(resumedCalls[0], 'tev_RL_B', 'the next poll resumes at the first rate-limited id');
        assert.ok(resumedCalls.includes('tev_RL_C'), 'later cards are checked once the limit clears');
        assert.strictEqual(await cursor(), '', 'a completed resumed cycle resets the cursor');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_RL_B'], 'resumed follower hide keeps a reversible receipt; cancelled C is purged');

        // (6) A by-ID public event moved beyond Today's 60-day window stays withdrawn (tombstone kept, no restore on
        // 304); returning inside the window restores it at the original position.
        await reset();
        await seed('tev_FAR_TOMB', 'Moved far festival', new Date(NOW + 86400000).toISOString(), '2026-12-03T00:00:00.000Z');
        await makeSource(makeFetch({ byId: async () => json(receipt('tev_FAR_TOMB', 'hidden')) })).todayEvents();
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_FAR_TOMB']);
        assert.deepStrictEqual(await rows(), []);
        await makeSource(makeFetch({ byId: async () => json(event('tev_FAR_TOMB', {
            starts_at: new Date(NOW + 90 * 86400000).toISOString(), created_at: '2026-12-20T00:00:00.000Z',
        })) })).todayEvents();
        assert.deepStrictEqual(await rows(), [], 'a beyond-window by-ID event is not restored over its withdrawal');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_FAR_TOMB'], 'beyond-window keeps the position receipt');
        await makeSource(makeFetch({ byId: async () => json(event('tev_FAR_TOMB', {
            title: 'Back in window', starts_at: new Date(NOW + 10 * 86400000).toISOString(), created_at: '2026-12-20T00:00:00.000Z',
        })) })).todayEvents();
        const near = await rows();
        assert.deepStrictEqual(near.map((r) => r.source_id), ['tev_FAR_TOMB'], 'the event restores when eligible again');
        assert.strictEqual(new Date(near[0].occurred_at).toISOString(), '2026-12-03T00:00:00.000Z', 'restored at the original position');
        assert.deepStrictEqual(await tombstones(), []);

        // (7) Retry-After cooldown: a list 429 stops all Today requests, preserves progress, and a forced poll
        // during the cooldown makes no calls; after the cooldown Today resumes and handles detail normally.
        await reset();
        await seed('tev_COOLDOWN', 'Cooldown event', startsAt2);
        await db.prepare(`INSERT INTO feed_state (key, value, updated_at) VALUES ('today-reconcile', ?, now())
            ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(JSON.stringify({ cursor: 'tev_PREV_CURSOR', at: new Date(NOW).toISOString() }));
        let coolClock = NOW;
        const coolCalls = [];
        let listLimited = true;
        const coolFetch = async (url) => {
            const u = new URL(String(url));
            coolCalls.push(u.pathname);
            if (u.pathname === '/api/v1/events') {
                if (listLimited) return new Response(JSON.stringify({ code: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
                return json({ events: [], from: 'x', to: 'y' });
            }
            const m = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            if (m) return json(receipt(decodeURIComponent(m[1]), 'hidden'));
            return json({}, 404);
        };
        const coolSource = createFeedSources({
            db, fetchImpl: coolFetch, now: () => coolClock, log: { warn() {} }, selfToken: SVC_TOKEN,
            config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
        });
        await coolSource.todayEvents();
        assert.deepStrictEqual(coolCalls, ['/api/v1/events'], 'a list 429 skips detail reconciliation entirely');
        const stateValue = async () => {
            const v = (await db.prepare("SELECT value FROM feed_state WHERE key = 'today-reconcile'").get()).value;
            return typeof v === 'string' ? JSON.parse(v) : v;
        };
        let coolState = await stateValue();
        assert.strictEqual(coolState.cursor, 'tev_PREV_CURSOR', 'progress cursor preserved across the cooldown');
        assert.ok(Number(coolState.retry_until) > NOW, 'Retry-After is stored');
        // A forced poll (runOnce force or direct source call) during the cooldown makes zero Today requests.
        await coolSource.todayEvents();
        assert.deepStrictEqual(coolCalls, ['/api/v1/events'], 'forced poll during cooldown makes no requests');
        assert.deepStrictEqual((await rows()).map((r) => r.source_id), ['tev_COOLDOWN'], 'cards stay during cooldown');
        listLimited = false;
        coolClock = NOW + 31_000;
        await coolSource.todayEvents();
        assert.deepStrictEqual(coolCalls.slice(1), ['/api/v1/events', '/api/v1/events/tev_COOLDOWN'], 'after Retry-After the list and resumed detail run');
        assert.deepStrictEqual((await rows()).map((r) => r.source_id), [], 'remote progress resumed and removed the event');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), ['tev_COOLDOWN'], 'reversible hidden keeps its receipt');
        coolState = await stateValue();
        assert.strictEqual(coolState.retry_until, 0, 'completed resumed sweep clears the cooldown');

        // (8) Legacy-first: a public event moved beyond Today's 60-day window retires its stale card reversibly,
        // retains the position receipt across polls, and restores at the original position when it returns.
        await reset();
        const moved = 'tev_MOVED_FAR';
        const movedAt = '2026-12-02T00:00:00.000Z';
        await store.upsertItem(db, {
            source_service: 'today', source_type: 'event', source_id: moved, kind: 'event',
            title: 'Coming up: Moved far', text: 'Starts 2026-12-21 12:00 UTC', url: `${TODAY}/e/${moved}`,
            site: 'today', site_name: 'Today', origin: 'system', occurred_at: movedAt,
            starts_at: new Date(NOW + 86400000).toISOString(),
        });
        const originalMoved = await db.prepare("SELECT id, occurred_at FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(moved);
        const farEvent = () => makeFetch({ byId: async () => json(event(moved, {
            starts_at: new Date(NOW + 90 * 86400000).toISOString(), created_at: '2026-12-20T00:00:00.000Z',
        })) });
        await makeSource(farEvent()).todayEvents();
        assert.deepStrictEqual(strip(await rows()), [], 'moved-beyond-window public event retires its legacy card');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), [moved], 'reversible withdrawal keeps the position receipt');
        const receiptMoved = await db.prepare('SELECT * FROM feed_today_tombstones WHERE source_id = ?').get(moved);
        assert.strictEqual(Number(receiptMoved.feed_id), Number(originalMoved.id), 'receipt keeps the original feed id');
        assert.strictEqual(new Date(receiptMoved.occurred_at).toISOString(), movedAt, 'receipt keeps the original occurrence time');
        // Repeated polls (the 304-equivalent unchanged Today answer) retain the tombstone and do not re-add the card.
        await makeSource(farEvent()).todayEvents();
        assert.deepStrictEqual(strip(await rows()), []);
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), [moved]);
        // Eligibility returns: the event restores at its original position and clears the receipt.
        await makeSource(makeFetch({ byId: async () => json(event(moved, {
            title: 'Back in window', created_at: '2026-12-20T00:00:00.000Z',
        })) })).todayEvents();
        const restoredMoved = await db.prepare("SELECT id, occurred_at, title FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(moved);
        assert.ok(restoredMoved, 'returning public event restores its card');
        assert.strictEqual(Number(restoredMoved.id), Number(originalMoved.id), 'restored card keeps its original position id');
        assert.strictEqual(new Date(restoredMoved.occurred_at).toISOString(), movedAt, 'restored card keeps its original occurrence time');
        assert.deepStrictEqual(await tombstones(), [], 'restoration consumes the receipt');

        // (9) Delayed 429 deadlines are absolute at response receipt: list delay-seconds and detail HTTP-date do not
        // expire early, and forced polls make no Today request until the stored deadline passes.
        await reset();
        await seed('tev_DELAY_429', 'Delayed rate limit', startsAt2);
        let delayClock = NOW;
        const newListCalls = [];
        let newListLimited = true;
        let advanceOnList = true;
        const delayedListFetch = async (url) => {
            const u = new URL(String(url));
            newListCalls.push(u.pathname);
            if (u.pathname === '/api/v1/events') {
                if (newListLimited) {
                    if (advanceOnList) { advanceOnList = false; delayClock += 5000; }
                    return new Response(JSON.stringify({ code: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } });
                }
                return json({ events: [] });
            }
            return json({ code: 'today.not_found' }, 404);
        };
        const delayedListSource = createFeedSources({
            db, fetchImpl: delayedListFetch, now: () => delayClock, log: { warn() {} }, selfToken: SVC_TOKEN,
            config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
        });
        await delayedListSource.todayEvents();
        let delayedState = await stateValue();
        assert.strictEqual(delayedState.retry_until, NOW + 35_000, 'list 429 deadline is response time + delay-seconds, not request start');
        delayClock = NOW + 34_000;
        newListLimited = false;
        await delayedListSource.todayEvents();
        assert.deepStrictEqual(newListCalls, ['/api/v1/events'], 'forced poll before the delayed list deadline makes no request');
        delayClock = NOW + 36_000;
        await delayedListSource.todayEvents();
        assert.deepStrictEqual(newListCalls, ['/api/v1/events', '/api/v1/events', '/api/v1/events/tev_DELAY_429'], 'list resumes after the response deadline');

        await reset();
        await seed('tev_DELAY_DETAIL', 'Delayed detail limit', startsAt2);
        let detailClock = NOW;
        const newDetailCalls = [];
        let detailLimited = true;
        let detailDeadline = 0;
        let advanceOnDetail = true;
        const delayedDetailFetch = async (url) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/events') return json({ events: [] });
            const m = /^\/api\/v1\/events\/(.+)$/.exec(u.pathname);
            newDetailCalls.push(decodeURIComponent(m[1]));
            if (detailLimited) {
                if (advanceOnDetail) { advanceOnDetail = false; detailClock += 4000; }
                detailDeadline = Math.ceil((detailClock + 20_000) / 1000) * 1000;
                return new Response(JSON.stringify({ code: 'rate_limited' }), {
                    status: 429, headers: { 'content-type': 'application/json', 'retry-after': new Date(detailDeadline).toUTCString() },
                });
            }
            return json({ code: 'today.not_found' }, 404);
        };
        const delayedDetailSource = createFeedSources({
            db, fetchImpl: delayedDetailFetch, now: () => detailClock, log: { warn() {} }, selfToken: SVC_TOKEN,
            config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
        });
        await delayedDetailSource.todayEvents();
        delayedState = await stateValue();
        assert.strictEqual(delayedState.retry_until, detailDeadline, 'detail HTTP-date deadline is absolute at response receipt');
        assert.ok(detailDeadline >= NOW + 24_000, 'delayed HTTP-date deadline is not shortened by request time');
        detailLimited = false;
        detailClock = detailDeadline - 1000;
        await delayedDetailSource.todayEvents();
        assert.deepStrictEqual(newDetailCalls, ['tev_DELAY_DETAIL'], 'forced poll before the HTTP-date deadline makes no request');
        detailClock = detailDeadline + 1000;
        await delayedDetailSource.todayEvents();
        assert.deepStrictEqual(newDetailCalls, ['tev_DELAY_DETAIL', 'tev_DELAY_DETAIL'], 'detail resumes after the HTTP-date deadline');

        // (10) Network sends its own short-lived Today reconciliation token on the by-ID detail read.
        await reset();
        await seed('tev_AUTH_READ', 'Auth detail', startsAt2);
        const authCalls = [];
        const tokenCalls = [];
        const authFetch = async (url, opts = {}) => {
            const u = new URL(String(url));
            if (u.pathname === '/api/v1/events') return json({ events: [] });
            authCalls.push({ path: u.pathname, query: u.search, auth: (opts.headers || {}).authorization || (opts.headers || {}).Authorization || null });
            return json(receipt('tev_AUTH_READ', 'removed'));
        };
        const authSource = createFeedSources({
            db, fetchImpl: authFetch, now: () => NOW, log: { warn() {} },
            selfToken: (audience, caps) => { tokenCalls.push([audience, caps]); return 'today-svc-token'; },
            config: { networkUrl: 'https://openvibe.network', feed: { todayUrl: TODAY } },
        });
        await authSource.todayEvents();
        assert.deepStrictEqual(tokenCalls, [['openvibe.today', ['today.feed.reconcile']]]);
        assert.ok(authCalls.every((c) => c.auth === 'Bearer today-svc-token'), 'detail read presents Network service token');
        assert.ok(authCalls.every((c) => c.path === '/api/v1/events/tev_AUTH_READ' && c.query === '?feed_status=1'), 'Network requests Today\'s authenticated feed_status receipt');
        assert.deepStrictEqual(await rows(), [], 'service-only removed receipt is a terminal removal');
        assert.deepStrictEqual((await tombstones()).map((r) => r.source_id), [], 'service-confirmed removal purges the receipt');

        // (11) Today's public feed withdraws by { type, id } only: a bare `permanent` flag on the generic site-feed
        // path, or a receipt-shaped body read without Network's service token, never erases a saved position. Active
        // and already-hidden rows keep their receipts in both reader orders and across a 304 replay; hidden, 404,
        // malformed, unavailable and 429 authenticated reads keep them too; only an authenticated removed receipt (or
        // Network's own record of an erased owner account) purges.
        await reset();
        const permAt = '2026-12-04T00:00:00.000Z';
        for (const id of ['tev_PF_ACTIVE', 'tev_PF_HIDDEN', 'tev_PF_LEGACY', 'tev_PF_NEIGHBOR']) {
            await seed(id, `Legacy ${id}`, startsAt2, permAt);
        }
        const feedId = async (id) => Number((await db.prepare("SELECT id FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(id)).id);
        const permIds = {};
        for (const id of ['tev_PF_ACTIVE', 'tev_PF_HIDDEN', 'tev_PF_LEGACY', 'tev_PF_NEIGHBOR']) permIds[id] = await feedId(id);
        const receipts = async () => (await db.prepare('SELECT source_id, feed_id, occurred_at FROM feed_today_tombstones ORDER BY source_id').all())
            .map((r) => [r.source_id, Number(r.feed_id), new Date(r.occurred_at).toISOString()]);
        const permReceipt = (id) => [id, permIds[id], permAt];
        // Already hidden before the site feed speaks: a reversible withdrawal left only the position receipt.
        await store.removeItem(db, 'today', 'event', 'tev_PF_HIDDEN');
        // Legacy-first: the authenticated reader hides one card before the site feed withdraws it.
        await makeSource(makeFetch({
            byId: async (id) => json(['tev_PF_HIDDEN', 'tev_PF_LEGACY'].includes(id) ? receipt(id, 'hidden') : event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' })),
        })).todayEvents();
        assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_HIDDEN'), permReceipt('tev_PF_LEGACY')]);

        let siteAnswer = null;
        const siteCalls = [];
        const siteFeeds = createSiteFeeds({
            db, now: () => NOW, log: null,
            sites: [{ id: 'today', name: 'Today', url: TODAY }],
            fetchImpl: async (_url, opts = {}) => {
                const sent = (opts.headers || {})['If-None-Match'] || null;
                siteCalls.push(sent);
                if (sent && sent === siteAnswer.etag) return new Response(null, { status: 304, headers: { etag: siteAnswer.etag } });
                return new Response(JSON.stringify({ site: 'today', site_name: 'Today', items: [], restored: [], ...siteAnswer.body }), {
                    status: 200, headers: { 'content-type': 'application/json', etag: siteAnswer.etag },
                });
            },
        });
        // Site-first for the active card and a repeat for both hidden rows, each carrying a bare permanent flag.
        siteAnswer = { etag: '"perm-1"', body: { withdrawn: ['tev_PF_ACTIVE', 'tev_PF_HIDDEN', 'tev_PF_LEGACY'].map((id) => ({ type: 'event', id, permanent: true })) } };
        await siteFeeds.run();
        assert.deepStrictEqual(strip(await rows()), ['tev_PF_NEIGHBOR'], 'the site feed withdrawal still removes the active card');
        assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_ACTIVE'), permReceipt('tev_PF_HIDDEN'), permReceipt('tev_PF_LEGACY')],
            'a bare permanent flag keeps active, already-hidden and legacy-first positions reversible');
        // 304 replay of the same withdrawal: nothing is re-applied and every receipt stays.
        await siteFeeds.run();
        assert.deepStrictEqual(siteCalls, [null, '"perm-1"'], 'the replay sends the stored validator');
        assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_ACTIVE'), permReceipt('tev_PF_HIDDEN'), permReceipt('tev_PF_LEGACY')], '304 replay keeps receipts');

        // Without Network's service token a receipt-shaped removed/hidden body is not Today's verified answer:
        // active cards and already-hidden receipts both stay.
        await seed('tev_PF_UNAUTH', 'Legacy unauthenticated', startsAt2, permAt);
        const unauthHeaders = [];
        await makeSource(makeFetch({
            byId: async (id, opts) => {
                unauthHeaders.push((opts.headers || {}).Authorization || null);
                return json(receipt(id, id === 'tev_PF_NEIGHBOR' ? 'hidden' : 'removed'));
            },
        }), NOW, { selfToken: null }).todayEvents();
        assert.ok(unauthHeaders.length > 0 && unauthHeaders.every((h) => h === null), 'no token is sent when Network has none');
        assert.deepStrictEqual(strip(await rows()), ['tev_PF_NEIGHBOR', 'tev_PF_UNAUTH'], 'unauthenticated receipts retain active cards');
        assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_ACTIVE'), permReceipt('tev_PF_HIDDEN'), permReceipt('tev_PF_LEGACY')],
            'unauthenticated removed receipts never erase a saved position');
        await db.prepare("DELETE FROM feed_items WHERE source_service = 'today' AND source_id = 'tev_PF_UNAUTH'").run();

        // Authenticated reads that are not a verified removal keep every receipt and position.
        const keepAnswers = {
            hidden: (id) => json(receipt(id, 'hidden')),
            not_found: () => json({ code: 'today.not_found', message: 'No such event.' }, 404),
            malformed: (id) => json({ id, status: 'removed', at: '2026-12-21T11:00:00.000Z', title: 'extra' }),
            unavailable: () => json({ code: 'today.unavailable' }, 503),
            rate_limited: () => new Response(JSON.stringify({ code: 'rate_limited' }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } }),
        };
        for (const [kind, answer] of Object.entries(keepAnswers)) {
            await db.prepare("DELETE FROM feed_state WHERE key = 'today-reconcile'").run();
            await makeSource(makeFetch({ byId: async (id) => (id === 'tev_PF_NEIGHBOR' ? json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' })) : answer(id)) })).todayEvents();
            assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_ACTIVE'), permReceipt('tev_PF_HIDDEN'), permReceipt('tev_PF_LEGACY')], `${kind} keeps receipts`);
            assert.deepStrictEqual(strip(await rows()), ['tev_PF_NEIGHBOR'], `${kind} keeps the neighbouring card`);
        }
        await db.prepare("DELETE FROM feed_state WHERE key = 'today-reconcile'").run();

        // Both reader orders restore at the original id and time: the site feed restores the site-first card, the
        // authenticated by-ID read restores the legacy-first one; a replayed restore keeps the position.
        const restoredItem = (id) => ({ id, type: 'event', kind: 'event', title: `Coming up: ${id}`, text: 'Starts 2026-12-22 12:00 UTC', url: `${TODAY}/e/${id}`, at: '2026-12-20T00:00:00.000Z' });
        siteAnswer = { etag: '"perm-2"', body: { withdrawn: [], restored: [restoredItem('tev_PF_ACTIVE')] } };
        await siteFeeds.run();
        await siteFeeds.run();
        await makeSource(makeFetch({ byId: async (id) => json(event(id, { created_at: '2026-12-20T00:00:00.000Z' })) })).todayEvents();
        for (const id of ['tev_PF_ACTIVE', 'tev_PF_HIDDEN', 'tev_PF_LEGACY']) {
            const back = await db.prepare("SELECT id, occurred_at FROM feed_items WHERE source_service = 'today' AND source_id = ?").get(id);
            assert.ok(back, `${id} returns`);
            assert.deepStrictEqual([Number(back.id), new Date(back.occurred_at).toISOString()], [permIds[id], permAt], `${id} keeps its original position`);
        }
        assert.deepStrictEqual(await receipts(), [], 'restoration consumes every receipt');

        // Authenticated removal purges an active card and an already-hidden receipt.
        await store.removeItem(db, 'today', 'event', 'tev_PF_HIDDEN');
        await makeSource(makeFetch({
            byId: async (id) => (['tev_PF_ACTIVE', 'tev_PF_HIDDEN'].includes(id) ? json(receipt(id, 'removed')) : json(event(id, { status: 'done', starts_at: '2026-12-10T00:00:00.000Z' }))),
        })).todayEvents();
        assert.deepStrictEqual(strip(await rows()), ['tev_PF_LEGACY', 'tev_PF_NEIGHBOR'], 'an authenticated removed receipt removes the active card');
        assert.deepStrictEqual(await receipts(), [], 'an authenticated removed receipt purges the active and already-hidden positions');
        // Erasure: Network's own record of an erased owner account purges on the site-feed path, flag or not.
        await db.prepare("UPDATE feed_items SET actor_subject = ? WHERE source_service = 'today' AND source_id = 'tev_PF_LEGACY'").run(erasedSubject);
        siteAnswer = { etag: '"perm-3"', body: { withdrawn: [{ type: 'event', id: 'tev_PF_LEGACY' }, { type: 'event', id: 'tev_PF_NEIGHBOR' }] } };
        await siteFeeds.run();
        assert.deepStrictEqual(strip(await rows()), [], 'both withdrawn cards leave the feed');
        assert.deepStrictEqual(await receipts(), [permReceipt('tev_PF_NEIGHBOR')], 'an erased owner leaves no receipt; an active one stays reversible');

        // (9) The Today deployed before #379 is live: GET /api/v1/events/:id has no feed_status handler, ignores the
        // query and the Bearer, and answers the ordinary wire (a public cancelled event is a well-formed 200 with
        // status 'cancelled'; followers-only and deleted events are 404 today.not_found). A cancelled wire hides the
        // card reversibly and keeps its position receipt; an unknown 404 keeps both card and receipt; only Today's
        // authenticated `removed` receipt (the #379 live gate) purges the receipt.
        await reset();
        const mainAt = '2026-12-04T09:00:00.000Z';
        const mainStarts = new Date(NOW + 86400000).toISOString();
        for (const id of ['tev_MAIN_CANCEL', 'tev_MAIN_GONE', 'tev_MAIN_KEPT']) await seed(id, `Legacy ${id}`, mainStarts, mainAt);
        await seed('tev_MAIN_TOMB', 'Legacy tomb', mainStarts, mainAt);
        await store.removeItem(db, 'today', 'event', 'tev_MAIN_TOMB');
        const mainIds = new Map((await db.prepare("SELECT id, source_id FROM feed_items WHERE source_service = 'today'").all())
            .map((r) => [r.source_id, Number(r.id)]));
        const tombFeedId = Number((await db.prepare('SELECT feed_id FROM feed_today_tombstones WHERE source_id = ?').get('tev_MAIN_TOMB')).feed_id);
        const todayMainRows = {
            tev_MAIN_CANCEL: event('tev_MAIN_CANCEL', { status: 'cancelled', starts_at: mainStarts, created_at: mainAt }),
            tev_MAIN_KEPT: event('tev_MAIN_KEPT', { starts_at: mainStarts, created_at: mainAt }),
        };
        const todayMain = async (id) => {
            const row = todayMainRows[id];
            if (!row || row.visibility === 'followers') return json({ code: 'today.not_found', message: 'No such event.' }, 404);
            return json(row);
        };
        const positionOf = async (id) => {
            const t = await db.prepare('SELECT feed_id, occurred_at FROM feed_today_tombstones WHERE source_id = ?').get(id);
            return t ? [Number(t.feed_id), new Date(t.occurred_at).toISOString()] : null;
        };
        for (let pass = 0; pass < 2; pass++) {
            await makeSource(makeFetch({ byId: todayMain })).todayEvents();
            assert.deepStrictEqual(strip(await rows()), ['tev_MAIN_GONE', 'tev_MAIN_KEPT'],
                `pass ${pass}: a well-formed cancelled wire removes its card; unknown 404 and public cards stay`);
            assert.deepStrictEqual(await positionOf('tev_MAIN_CANCEL'), [mainIds.get('tev_MAIN_CANCEL'), mainAt],
                `pass ${pass}: the cancelled card keeps its original position receipt`);
            assert.deepStrictEqual(await positionOf('tev_MAIN_TOMB'), [tombFeedId, mainAt],
                `pass ${pass}: an unknown 404 keeps an existing position receipt`);
            assert.strictEqual(await positionOf('tev_MAIN_GONE'), null, `pass ${pass}: an unknown 404 card is not turned into a receipt`);
        }
        // The cancellation is reversed: the event returns public and the card comes back at its original position.
        todayMainRows.tev_MAIN_CANCEL = event('tev_MAIN_CANCEL', { starts_at: mainStarts, created_at: '2026-12-20T00:00:00.000Z' });
        await makeSource(makeFetch({ byId: todayMain })).todayEvents();
        const backCancel = await db.prepare("SELECT id, occurred_at FROM feed_items WHERE source_service = 'today' AND source_id = 'tev_MAIN_CANCEL'").get();
        assert.deepStrictEqual([Number(backCancel.id), new Date(backCancel.occurred_at).toISOString()], [mainIds.get('tev_MAIN_CANCEL'), mainAt],
            'an un-cancelled event returns at its original feed id and time');
        // Cancelled again, then Today #379 goes live: only its authenticated removed receipt purges the receipt.
        todayMainRows.tev_MAIN_CANCEL = event('tev_MAIN_CANCEL', { status: 'cancelled', starts_at: mainStarts, created_at: mainAt });
        await makeSource(makeFetch({ byId: todayMain })).todayEvents();
        assert.deepStrictEqual(await positionOf('tev_MAIN_CANCEL'), [mainIds.get('tev_MAIN_CANCEL'), mainAt], 'cancelled again keeps the receipt');
        await makeSource(makeFetch({ byId: async (id) => (id === 'tev_MAIN_CANCEL' ? json(receipt(id, 'removed')) : todayMain(id)) })).todayEvents();
        assert.strictEqual(await positionOf('tev_MAIN_CANCEL'), null, 'an authenticated removed receipt purges the cancelled position');
        assert.deepStrictEqual(await positionOf('tev_MAIN_TOMB'), [tombFeedId, mainAt], 'the unknown 404 receipt still survives');
        assert.deepStrictEqual(strip(await rows()), ['tev_MAIN_GONE', 'tev_MAIN_KEPT'], 'unknown 404 and public cards survive every pass');

        console.log('feed-today-reconcile: explicit Today results, cursor/budget advancement, tombstones and original-position restoration');
        process.exit(0);
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
})();
