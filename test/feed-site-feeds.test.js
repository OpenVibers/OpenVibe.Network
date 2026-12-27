'use strict';
// 12-11 (the owner: the feed "is missing stuff and missing some sites … made more modular and useful"): Network reads
// every open site's own feed (openvibe-shared/feed-source at /api/v1/feed/public) the same way. A site with a list is
// read every pass (304 while unchanged); one without (404) an hour later; a list naming another site, an off-site
// address or a bad row is not taken.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-11T12:00:00Z');
    const asked = [];
    let toolsTag = '"v1"';
    let funTag = null;
    const answers = {
        'https://openvibe.tools': () => new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', items: [
            { id: 'tool_pdf', type: 'tool', kind: 'update', title: 'PDF to text', text: 'Plain text from a PDF.', url: 'https://openvibe.tools/pdf', picture: 'https://openvibe.tools/p.png', at: '2026-12-11T10:00:00Z', counts: { views: 3 } },
            { id: 'off', type: 'tool', title: 'Off site', url: 'https://evil.example/x', at: '2026-12-11T10:00:00Z' },
            { id: 'bad/id', type: 'tool', title: 'Bad', url: 'https://openvibe.tools/y', at: '2026-12-11T10:00:00Z' },
            { id: 'by_alex', type: 'guide', kind: 'post', title: 'A guide', url: 'https://openvibe.tools/g', at: '2026-12-11T11:00:00Z', actor: { subject: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', name: 'Alex' } },
        ] }), { status: 200, headers: { 'content-type': 'application/json', etag: '"v1"' } }),
        'https://openvibe.help': () => new Response('{"error":"Not found"}', { status: 404 }),
        'https://openvibe.fun': () => new Response(JSON.stringify({ site: 'tools', items: [{ id: 'x', type: 'tool', title: 'Pretends', url: 'https://openvibe.fun/x', at: '2026-12-11T10:00:00Z' }] }), { status: 200 }),
    };
    const fetchImpl = async (url, opts) => {
        const u = new URL(url);
        asked.push({ origin: u.origin, path: u.pathname, inm: opts.headers['If-None-Match'] || null });
        if (u.origin === 'https://openvibe.tools' && opts.headers['If-None-Match'] === toolsTag) return new Response(null, { status: 304 });
        if (u.origin === 'https://openvibe.fun' && funTag && opts.headers['If-None-Match'] === funTag) return new Response(null, { status: 304 });
        return answers[u.origin]();
    };
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [
        { id: 'tools', name: 'Tools', url: 'https://openvibe.tools' }, { id: 'help', name: 'Help', url: 'https://openvibe.help' }, { id: 'fun', name: 'Fun', url: 'https://openvibe.fun' },
    ] });
    let r = await feeds.run();
    assert.deepStrictEqual(r, { asked: 3, changed: 1, created: 2, missing: 1 });
    assert.ok(asked.every((a) => a.path === '/api/v1/feed/public'), 'one address on every site');
    const rows = await db.prepare("SELECT source_service, source_type, source_id, kind, title, site, site_name, origin, actor_name, picture_url, visibility FROM feed_items WHERE site IN ('tools', 'fun') ORDER BY source_id").all();
    assert.deepStrictEqual(rows.map((x) => [x.source_service, x.source_type, x.source_id, x.kind, x.site_name, x.origin, x.actor_name]),
        [['tools', 'guide', 'by_alex', 'post', 'Tools', 'user', 'Alex'], ['tools', 'tool', 'tool_pdf', 'update', 'Tools', 'system', null]],
        'the two good rows; not the off-site one, the bad id, or the list that names another site');
    assert.ok(rows.every((x) => x.visibility === 'public'));

    asked.length = 0;
    t += 5 * 60 * 1000;
    r = await feeds.run();
    assert.deepStrictEqual(asked.map((a) => [a.origin, a.inm]), [['https://openvibe.tools', '"v1"'], ['https://openvibe.fun', null]], 'unchanged answers 304; a site without a feed waits an hour');
    assert.strictEqual(r.changed, 0);
    t += 61 * 60 * 1000;
    asked.length = 0;
    await feeds.run();
    assert.ok(asked.some((a) => a.origin === 'https://openvibe.help'), 'after an hour it is asked again');
    // A list that shrinks: what it no longer lists, inside the time it covers, leaves the feed (12-11, Design's 43 releases).
    answers['https://openvibe.tools'] = () => new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', items: [
        { id: 'by_alex', type: 'guide', kind: 'post', title: 'A guide', url: 'https://openvibe.tools/g', at: '2026-12-11T11:00:00Z' },
        { id: 'tool_new', type: 'tool', title: 'A newer tool', url: 'https://openvibe.tools/n', at: '2026-12-11T10:30:00Z' },
    ] }), { status: 200, headers: { 'content-type': 'application/json', etag: '"v2"' } });
    toolsTag = '"v2"';
    t += 5 * 60 * 1000;
    const r3 = await feeds.run();
    const left = (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools' ORDER BY source_id").all()).map((x) => x.source_id);
    assert.deepStrictEqual(left, ['by_alex', 'tool_new', 'tool_pdf'], 'tool_pdf is older than the list now covers: kept as history');
    answers['https://openvibe.tools'] = () => new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', items: [
        { id: 'tool_new', type: 'tool', title: 'A newer tool', url: 'https://openvibe.tools/n', at: '2026-12-11T10:30:00Z' },
        { id: 'tool_old', type: 'tool', title: 'An old one', url: 'https://openvibe.tools/o', at: '2026-12-11T09:00:00Z' },
    ] }), { status: 200, headers: { 'content-type': 'application/json', etag: '"v3"' } });
    toolsTag = '"v3"';
    t += 5 * 60 * 1000;
    await feeds.run();
    const once = (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools' AND source_type = 'tool' ORDER BY source_id").all()).map((x) => x.source_id);
    assert.deepStrictEqual(once, ['tool_new', 'tool_old', 'tool_pdf'], 'one read that misses tool_pdf does not remove it (SRC-01)');
    assert.strictEqual(await db.prepare("SELECT count(*) AS n FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id WHERE i.source_service = 'tools'").get().then((x) => Number(x.n)), 0, 'a list that proves nothing leaves no receipt');
    asked.length = 0;
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.ok(asked.some((a) => a.origin === 'https://openvibe.tools' && a.inm === '"v3"'), 'nothing is waiting on a second read, so the validator is kept and the same answer is a 304');
    const left2 = (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools' AND source_type = 'tool' ORDER BY source_id").all()).map((x) => x.source_id);
    // SRC-01: the list grew (two tools where one was): a cap of the site's could have dropped tool_pdf for tool_old, so
    // its silence proves nothing, however many reads repeat it. It stays until the site withdraws it (below) or a
    // clean list shrinks.
    assert.deepStrictEqual(left2, ['tool_new', 'tool_old', 'tool_pdf'], 'tool_pdf (10:00) is not listed, but a list that grew proves no withdrawal: it stays');
    void r3;
    // Explicit withdrawals from a site: remove both types regardless of the page's time window, ignore bad entries,
    // preserve still-listed rows, and handle the last item / empty feed (including a fresh ETag after withdrawal).
    answers['https://openvibe.tools'] = () => new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', items: [
        { id: 'tool_new', type: 'tool', title: 'A newer tool', url: 'https://openvibe.tools/n', at: '2026-12-11T10:30:00Z' },
    ], withdrawn: [
        { id: 'tool_old', type: 'tool' }, { id: 'tool_pdf', type: 'tool' }, { id: 'by_alex', type: 'guide' }, { id: 'bad/id', type: 'tool' }, { id: 'x', type: 'not a type' },
    ] }), { status: 200, headers: { 'content-type': 'application/json', etag: '"v4"' } });
    toolsTag = '"v4"';
    t += 5 * 60 * 1000;
    await feeds.run();
    const left3 = (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools' ORDER BY source_id").all()).map((x) => x.source_id);
    assert.deepStrictEqual(left3, ['tool_new'], 'explicit withdrawals remove the old tools and the guide; invalid entries and the still-listed row stay safe');
    answers['https://openvibe.tools'] = () => new Response(JSON.stringify({ site: 'tools', site_name: 'Tools', items: [], withdrawn: [
        { id: 'tool_new', type: 'tool' },
    ] }), { status: 200, headers: { 'content-type': 'application/json', etag: '"v5"' } });
    toolsTag = '"v5"';
    t += 5 * 60 * 1000;
    await feeds.run();
    const left4 = (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'tools' ORDER BY source_id").all()).map((x) => x.source_id);
    assert.deepStrictEqual(left4, [], 'empty feed explicit withdrawal removes the last item of its type');

    // Explicit-withdrawal sources own their removals: still-public history omitted from a page (even between the
    // oldest and newest shown items) is never cut by the generic time-window rule. Withdrawal wins over items and
    // restored entries before ingestion, and `restored` republishes rows outside the page at original timestamps.
    const funResponse = (tag, body) => () => new Response(JSON.stringify({ site: 'fun', site_name: 'Fun', ...body }), {
        status: 200, headers: { 'content-type': 'application/json', etag: tag },
    });
    const funOld = { id: 'fun_old', type: 'quest', kind: 'quest', title: 'Old quest', text: 'Old text', url: 'https://openvibe.fun/q/old', at: '2026-12-11T08:00:00.000Z' };
    const funX = { id: 'fun_x', type: 'quest', kind: 'quest', title: 'History quest', text: 'History text', url: 'https://openvibe.fun/q/x', at: '2026-12-11T10:00:00.000Z' };
    const funNew = { id: 'fun_new', type: 'new', kind: 'event', title: 'New quest', text: 'New text', url: 'https://openvibe.fun/q/new', at: '2026-12-11T11:00:00.000Z' };
    answers['https://openvibe.fun'] = funResponse('"fun1"', { items: [funOld, funX], withdrawn: [], restored: [] });
    funTag = '"fun1"';
    t += 5 * 60 * 1000;
    await feeds.run();
    let funRows = await db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'fun' ORDER BY source_id").all();
    assert.deepStrictEqual(funRows.map((x) => x.source_id), ['fun_old', 'fun_x'], 'explicit source initial page stored');
    // Page drops fun_x while still public history (between oldest 08:00 and newest 11:00); explicit protocol keeps it.
    answers['https://openvibe.fun'] = funResponse('"fun2"', { items: [funNew, funOld], withdrawn: [], restored: [] });
    funTag = '"fun2"';
    t += 5 * 60 * 1000;
    await feeds.run();
    funRows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'fun' ORDER BY source_id").all();
    assert.deepStrictEqual(funRows.map((x) => x.source_id), ['fun_new', 'fun_old', 'fun_x'], 'explicit withdrawals keep still-public history outside the current page');
    // Same key in items/restored and withdrawn: withdrawal wins (removed existing rows, never creates new ones).
    const funBoth = { id: 'fun_both', type: 'new', kind: 'event', title: 'Never ingest this', text: 'Never', url: 'https://openvibe.fun/q/both', at: '2026-12-11T12:00:00.000Z' };
    answers['https://openvibe.fun'] = funResponse('"fun3"', {
        items: [
            { ...funX, title: 'Stale leak title', text: 'Stale leak text' }, funBoth, funNew,
        ],
        withdrawn: [
            { type: 'quest', id: 'fun_x' }, { type: 'new', id: 'fun_both' }, { type: 'quest', id: 'fun_old' },
        ],
        restored: [
            { ...funBoth, title: 'Restored but withdrawn', at: '2026-12-02T00:00:00.000Z' },
            { ...funOld, title: 'Restored but withdrawn', at: '2026-12-01T00:00:00.000Z' },
        ],
    });
    funTag = '"fun3"';
    t += 5 * 60 * 1000;
    await feeds.run();
    funRows = await db.prepare("SELECT source_id, title, text FROM feed_items WHERE source_service = 'fun' ORDER BY source_id").all();
    assert.deepStrictEqual(funRows.map((x) => x.source_id), ['fun_new'], 'withdrawal wins over overlapping items and restored entries');
    assert.strictEqual(funRows[0].title, 'New quest', 'the surviving row keeps its stable card fields');
    // Restore fun_old outside the page limit with its original timestamp; invalid restored rows are ignored.
    const funRestoredOld = { ...funOld, title: 'Restored old quest', text: 'Back from expiry' };
    answers['https://openvibe.fun'] = funResponse('"fun4"', {
        items: [],
        withdrawn: [],
        restored: [
            funRestoredOld,
            { id: 'fun_bad_origin', type: 'quest', kind: 'quest', title: 'Bad origin', url: 'https://evil.example/q', at: '2026-12-11T08:00:00.000Z' },
            { id: 'bad/id', type: 'quest', kind: 'quest', title: 'Bad id', url: 'https://openvibe.fun/q/bad', at: '2026-12-11T08:00:00.000Z' },
            { id: 'fun_bad_date', type: 'quest', kind: 'quest', title: 'Bad date', url: 'https://openvibe.fun/q/bad-date', at: 'not-a-date' },
        ],
    });
    funTag = '"fun4"';
    t += 5 * 60 * 1000;
    await feeds.run();
    funRows = await db.prepare("SELECT source_id, title, text, occurred_at FROM feed_items WHERE source_service = 'fun' ORDER BY source_id").all();
    assert.deepStrictEqual(funRows.map((x) => x.source_id), ['fun_new', 'fun_old'], 'restored outside-window row returns; invalid restored rows and active history stay safe');
    assert.strictEqual(funRows[1].title, 'Restored old quest');
    assert.strictEqual(new Date(funRows[1].occurred_at).toISOString(), '2026-12-11T08:00:00.000Z', 'restored row keeps its original timestamp');
    // The next poll conditions on the new ETag and receives 304 without stale title/text sneaking back.
    answers['https://openvibe.fun'] = funResponse('"fun4"', { items: [], withdrawn: [], restored: [] });
    asked.length = 0;
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.ok(asked.some((a) => a.origin === 'https://openvibe.fun' && a.inm === '"fun4"'), 'conditional request sends the updated ETag');
    funRows = await db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'fun' ORDER BY source_id").all();
    assert.deepStrictEqual(funRows.map((x) => x.source_id), ['fun_new', 'fun_old'], '304 keeps restored and active rows stable');
    assert.strictEqual(funRows[1].title, 'Restored old quest');

    // More than 2,000 explicit withdrawals: Network advances bounded batches until every entry is handled, and only
    // then accepts the ETag; the next poll gets 304 with nothing skipped.
    const bulkCount = 2007;
    await db.exec(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, occurred_at)
        SELECT 'bulk', 'item', 'bulk_' || g, 'update', 'Bulk job ' || g, 'https://openvibe.bulk/jobs/' || g, 'bulk', 'Bulk', '2026-12-11T00:00:00Z'::timestamptz
        FROM generate_series(1, ${bulkCount}) AS g`);
    const bulkWithdrawn = [];
    for (let i = 1; i <= bulkCount; i++) bulkWithdrawn.push({ type: 'item', id: `bulk_${i}` });
    const bulkInm = [];
    const bulkFeeds = createSiteFeeds({
        db, now: () => t, log: null, sites: [{ id: 'bulk', name: 'Bulk', url: 'https://openvibe.bulk' }],
        fetchImpl: async (url, opts) => {
            bulkInm.push(opts.headers['If-None-Match'] || null);
            if (opts.headers['If-None-Match'] === '"bulk1"') return new Response(null, { status: 304 });
            return new Response(JSON.stringify({ site: 'bulk', site_name: 'Bulk', items: [], withdrawn: bulkWithdrawn }), {
                status: 200, headers: { 'content-type': 'application/json', etag: '"bulk1"' },
            });
        },
    });
    const bulkRun = await bulkFeeds.run();
    assert.strictEqual(bulkRun.changed, 1);
    const bulkLeft = await db.prepare("SELECT COUNT(*)::int AS n FROM feed_items WHERE source_service = 'bulk'").get();
    assert.strictEqual(Number(bulkLeft.n), 0, 'all withdrawals beyond the first 2,000 are removed before the ETag is accepted');
    t += 5 * 60 * 1000;
    const bulkAgain = await bulkFeeds.run();
    assert.strictEqual(bulkAgain.changed, 0);
    assert.deepStrictEqual(bulkInm, [null, '"bulk1"'], 'only after every bounded batch is handled does the next poll get 304');
    // Mid-batch failures: the response is applied atomically (all writes in one transaction) and the previous
    // ETag is invalidated before the first write. A failed response leaves the prior rows intact and forces the
    // next poll to ask unconditionally, so a source that reverts to its last public state cannot answer 304 and
    // leave a card missing; an ETag is accepted only after the whole response committed.
    {
        const store = require('../server/feed/store');
        const atomItem = (id, title, at = '2026-12-11T10:00:00.000Z') => ({
            id, type: 'item', kind: 'update', title, text: title, url: `https://openvibe.atomic/i/${id}`, at,
        });
        const atomInm = [];
        let atomBody = { site: 'atomic', site_name: 'Atomic', items: [atomItem('atom_a', 'Atom A'), atomItem('atom_b', 'Atom B')], withdrawn: [], restored: [] };
        let atomTag = '"atom0"';
        const atomFeeds = createSiteFeeds({
            db, now: () => t, log: null, sites: [{ id: 'atomic', name: 'Atomic', url: 'https://openvibe.atomic' }],
            fetchImpl: async (url, opts) => {
                atomInm.push(opts.headers['If-None-Match'] || null);
                if (opts.headers['If-None-Match'] === atomTag) return new Response(null, { status: 304 });
                return new Response(JSON.stringify(atomBody), { status: 200, headers: { 'content-type': 'application/json', etag: atomTag } });
            },
        });
        t += 5 * 60 * 1000;
        await atomFeeds.run();
        let atomRows = await db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'atomic' ORDER BY source_id").all();
        assert.deepStrictEqual(atomRows.map((x) => x.source_id), ['atom_a', 'atom_b'], 'atomic baseline stored');

        // Second response: withdraw atom_a, restore/update atom_b, insert atom_c; fail when upserting atom_c after
        // the withdrawal and restore already ran inside the batch. Everything must roll back.
        atomBody = {
            site: 'atomic', site_name: 'Atomic', items: [atomItem('atom_c', 'Atom C')],
            withdrawn: [{ type: 'item', id: 'atom_a' }],
            restored: [atomItem('atom_b', 'Atom B restored', '2026-12-10T09:00:00.000Z')],
        };
        atomTag = '"atom1"';
        const origUpsert = store.upsertItem;
        let upserts = 0;
        store.upsertItem = async (...args) => {
            upserts++;
            if (args[1] && args[1].source_id === 'atom_c') throw new Error('mid-batch upsert failure');
            return await origUpsert(...args);
        };
        let atomRun;
        try {
            t += 5 * 60 * 1000;
            atomRun = await atomFeeds.run();
        } finally { store.upsertItem = origUpsert; }
        assert.strictEqual(atomRun.changed, 0, 'failed response is not counted as changed');
        atomRows = await db.prepare("SELECT source_id, title FROM feed_items WHERE source_service = 'atomic' ORDER BY source_id").all();
        assert.deepStrictEqual(atomRows.map((x) => x.source_id), ['atom_a', 'atom_b'], 'mid-batch failure rolls back the withdrawal and restore in the same response');
        assert.strictEqual(atomRows[1].title, 'Atom B', 'rolled-back restore keeps the prior card fields');
        assert.strictEqual(upserts, 1, 'the failing upsert ran after earlier writes in the batch');

        // Retry with the same (unchanged) response: the invalidated validator forces an unconditional 200; all
        // writes commit before the new ETag is accepted, and only then can a conditional poll answer 304.
        atomInm.length = 0;
        t += 5 * 60 * 1000;
        const atomRetry = await atomFeeds.run();
        assert.ok(atomInm.every((v) => v === null), 'after a failed response the next poll sends no stale validator');
        assert.strictEqual(atomRetry.changed, 1, 'unchanged retry reconciles the whole response');
        atomRows = await db.prepare("SELECT source_id, title, occurred_at FROM feed_items WHERE source_service = 'atomic' ORDER BY source_id").all();
        assert.deepStrictEqual(atomRows.map((x) => x.source_id), ['atom_b', 'atom_c'], 'unchanged retry applies withdrawal, restore and insert together');
        assert.strictEqual(atomRows[0].title, 'Atom B restored');
        assert.strictEqual(new Date(atomRows[0].occurred_at).toISOString(), '2026-12-10T09:00:00.000Z');
        atomInm.length = 0;
        t += 5 * 60 * 1000;
        const atom304 = await atomFeeds.run();
        assert.deepStrictEqual(atomInm, ['"atom1"'], 'conditional poll sends the accepted ETag only after full reconciliation');
        assert.strictEqual(atom304.changed, 0, '304 only after the full response committed');

        // Reverted source: start from its last public state, fail a withdrawal batch mid-way, then let the source
        // return to that same last public state and ETag. Because the old validator was invalidated before writes,
        // the next poll asks unconditionally (200) and reconciles instead of getting a 304 that skips missing cards.
        const revItem = (id, title) => ({
            id, type: 'item', kind: 'update', title, text: title, url: `https://openvibe.revert/i/${id}`, at: '2026-12-11T10:00:00.000Z',
        });
        const revInm = [];
        let revMode = 'initial';
        const revLastPublic = { site: 'revert', site_name: 'Revert', items: [revItem('rev_a', 'Revert A'), revItem('rev_b', 'Revert B')], withdrawn: [], restored: [] };
        const revWithdraw = { site: 'revert', site_name: 'Revert', items: [], withdrawn: [{ type: 'item', id: 'rev_a' }, { type: 'item', id: 'rev_b' }], restored: [] };
        const revFeeds = createSiteFeeds({
            db, now: () => t, log: null, sites: [{ id: 'revert', name: 'Revert', url: 'https://openvibe.revert' }],
            fetchImpl: async (url, opts) => {
                const inm = opts.headers['If-None-Match'] || null;
                revInm.push({ inm, mode: revMode });
                if (revMode === 'reverted' && inm === '"rev0"') return new Response(null, { status: 304 });
                if (revMode === 'initial') return new Response(JSON.stringify(revLastPublic), { status: 200, headers: { 'content-type': 'application/json', etag: '"rev0"' } });
                if (revMode === 'withdraw') return new Response(JSON.stringify(revWithdraw), { status: 200, headers: { 'content-type': 'application/json', etag: '"rev1"' } });
                if (revMode === 'reverted') return new Response(JSON.stringify(revLastPublic), { status: 200, headers: { 'content-type': 'application/json', etag: '"rev0"' } });
                return new Response(null, { status: 304 });
            },
        });
        t += 5 * 60 * 1000;
        await revFeeds.run();
        revMode = 'withdraw';
        const origRemove = store.removeItem;
        let removes = 0;
        store.removeItem = async (...args) => {
            removes++;
            if (removes === 2) throw new Error('mid-batch withdrawal failure');
            return await origRemove(...args);
        };
        try {
            t += 5 * 60 * 1000;
            const failed = await revFeeds.run();
            assert.strictEqual(failed.changed, 0, 'mid-batch withdrawal failure does not commit');
        } finally { store.removeItem = origRemove; }
        let revRows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'revert' ORDER BY source_id").all();
        assert.deepStrictEqual(revRows.map((x) => x.source_id), ['rev_a', 'rev_b'], 'partial withdrawal rolls back entirely');

        revMode = 'reverted';
        revInm.length = 0;
        t += 5 * 60 * 1000;
        const revRetry = await revFeeds.run();
        assert.deepStrictEqual(revInm, [{ inm: null, mode: 'reverted' }], 'reverted source is asked unconditionally, not with its stale ETag');
        assert.strictEqual(revRetry.changed, 1, 'reverted retry flushes back to its last public state');
        revRows = await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'revert' ORDER BY source_id").all();
        assert.deepStrictEqual(revRows.map((x) => x.source_id), ['rev_a', 'rev_b'], 'both public cards are present after reverted reconciliation');
        revInm.length = 0;
        t += 5 * 60 * 1000;
        await revFeeds.run();
        assert.deepStrictEqual(revInm, [{ inm: '"rev0"', mode: 'reverted' }], 'the reverted ETag is accepted only after reconciliation');
        revRows = await db.prepare("SELECT COUNT(*)::int AS n FROM feed_items WHERE source_service = 'revert'").get();
        assert.strictEqual(Number(revRows.n), 2, '304 after reverted reconciliation keeps both cards');
    }
    console.log('feed-site-feeds: every site is read one way, and only what is its own and public is taken');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
