'use strict';
// SRC-01 (a site lowers its own cap): the reader takes silence as a withdrawal only when a type's list names fewer
// items than a clean list of it once did, since a cap that held more then is not full now. A site can lower that cap
// in a release (Design served 43 releases, then twelve). Once the lower cap has been seen full (a new release joins and
// the type still names as many as the read before, so one was pushed out) that count is the cap: a release the cap then
// pushes out stays, newer than the oldest listed one or not, as it does for a reader that never saw the higher cap. The
// old reader kept comparing against the higher count, so every push-out looked like a shrink and was deleted two reads
// later, never to come back. Design's list rule as it is (OpenVibe.Design server/app.js), with its cap as a variable,
// through the real openvibe-shared feed-source; synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { createFeedSource } = require('openvibe-shared/feed-source');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T18:00:00Z');
    const day = (i) => `2026-12-${String(i).padStart(2, '0')}`;
    // Changelog order, newest version first; 4.479.0 is dated after 4.480.0, and 4.478.0/4.477.0 are the oldest.
    const dates = [20, 20, 19, 19, 18, 18, 17, 17, 16, 16, 14, 15, 9, 8];
    let changelog = dates.map((d, i) => ({ version: `4.${490 - i}.0`, title: `Release ${490 - i}`, date: day(d) }));
    let cap = 14;
    const list = async ({ limit }) => {
        const releases = changelog.map((x) => ({
            id: `shared-${x.version}`, type: 'release', kind: 'update', title: `Every site, ${x.version}: ${x.title}`,
            url: `https://openvibe.design/changes/${encodeURIComponent(x.version)}`, at: `${x.date}T12:00:00.000Z`,
        }));
        const since = new Date(t - 14 * 86400000).toISOString();
        return releases.filter((x) => x.at >= since).slice(0, cap).sort((x, y) => y.at.localeCompare(x.at)).slice(0, limit);
    };
    const source = createFeedSource({ site: 'design', siteName: 'Design', origin: 'https://openvibe.design', list, now: () => t, log: null });
    const fetchImpl = async (url, opts) => {
        const u = new URL(url);
        const headers = {};
        let status = 200;
        let body = null;
        const req = { query: { limit: u.searchParams.get('limit') }, get: (h) => opts.headers[h === 'if-none-match' ? 'If-None-Match' : h] };
        const res = {
            set(k, v) { if (typeof k === 'object') Object.assign(headers, k); else headers[k] = v; return res; },
            setHeader(k, v) { headers[k] = v; return res; },
            removeHeader(k) { delete headers[k]; },
            status(n) { status = n; return res; },
            send(b) { body = b; return res; },
            end() { return res; },
        };
        await source(req, res);
        return new Response(status === 304 ? null : body, { status, headers: { 'content-type': 'application/json', ...(headers.ETag ? { etag: headers.ETag } : {}) } });
    };
    const sites = [{ id: 'design', name: 'Design', url: 'https://openvibe.design' }];
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites });
    const ids = async () => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'design' AND source_type = 'release' ORDER BY source_id").all()).map((r) => r.source_id);
    const read = async (reader = feeds) => { t += 5 * 60 * 1000; await reader.run(); };

    await read();
    assert.strictEqual((await ids()).length, 14, 'the old release of Design serves fourteen');

    // Design's new release caps at twelve: the two it cuts are older than every listed one, so they stay as history.
    cap = 12;
    await read();
    await read();
    assert.strictEqual((await ids()).length, 14, 'the lower cap removes nothing older than the oldest listed release');

    // A new release joins; still twelve, so the cap pushed one out: 4.479.0 (the 15th), newer than the listed 4.480.0
    // (the 14th). Design still publishes it. It stays, however often the list is read.
    changelog = [{ version: '4.491.0', title: 'Release 491', date: day(21) }, ...changelog];
    await read();
    await read();
    await read();
    const after = await ids();
    assert.ok(after.includes('shared-4.491.0'), 'the new release joins');
    assert.ok(after.includes('shared-4.479.0'), 'a release pushed out by the lowered cap stays, as it does under a cap the reader always knew');

    // A reader started now (a restart) never saw the higher cap; it keeps the same rows.
    const fresh = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites });
    await read(fresh);
    await read(fresh);
    assert.deepStrictEqual(await ids(), after, 'a fresh reader agrees');

    // A shrink below the cap still removes: days later the window holds eleven releases (the 16th to the 21st), and
    // 4.485.0 (the 18th) has left Design. Ten listed, fewer than twelve, read twice: it leaves. Older rows stay.
    changelog = changelog.filter((x) => x.version !== '4.485.0');
    t = Date.parse('2026-12-29T13:00:00Z');
    await read();
    assert.ok((await ids()).includes('shared-4.485.0'), 'one shrunken read removes nothing');
    await read();
    const pulled = await ids();
    assert.ok(!pulled.includes('shared-4.485.0'), 'a release Design dropped, on a list shorter than its cap, read twice, leaves');
    assert.ok(pulled.includes('shared-4.479.0') && pulled.includes('shared-4.480.0'), 'the older releases stay as history');

    console.log('feed-site-feeds-cap-change: a lowered cap, once seen full, keeps what it pushes out; a shrink still removes');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
