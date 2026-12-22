'use strict';
// SRC-01 (a site's own cap per type): a site may cut one type before the page limit. OpenVibe.Design serves the 12
// newest releases of the last 14 days, then its rules (OpenVibe.Design server/app.js, the feed list), all releases at
// `${date}T12:00`. A new release pushes the 13th off the list; when it shares the day of the oldest listed release
// the old reader read that silence as a withdrawal and deleted a release Design still publishes, and the next 304
// left it missing. At a type's oldest listed time silence is not a deletion; a row strictly newer that is gone still
// leaves, and an explicit withdrawal still removes a row at any time. The producer is the real openvibe-shared
// feed-source with Design's list rule copied as it is (the clock injected). Synthetic rows only.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createSiteFeeds } = require('../server/feed/site-feeds');
const { createFeedSource } = require('openvibe-shared/feed-source');

(async () => {
    const db = getDb();
    let t = Date.parse('2026-12-21T18:00:00Z');
    // Design's changelog, newest first; 4.479.0 and 4.480.0 came out the same day.
    const day = (i) => `2026-12-${String(i).padStart(2, '0')}`;
    let changelog = [
        ...Array.from({ length: 10 }, (_, i) => ({ version: `4.${490 - i}.0`, title: `Release ${490 - i}`, date: day(20 - Math.floor(i / 2)) })),
        { version: '4.480.0', title: 'Release 480', date: day(14) },
        { version: '4.479.0', title: 'Release 479', date: day(14) },
    ];
    const RULES = [
        { id: 'rule-calm', n: 1, rule: 'Calm reduces', why: 'Only Off removes', decided: '2026-12-01' },
        { id: 'rule-phone', n: 2, rule: 'Phone first', why: 'Most people read on a phone', decided: '2026-11-20' },
    ];
    let withdrawn = null;
    // Design's list({ limit }) as it is, reading the clock above instead of Date.now().
    const list = async ({ limit }) => {
        const rules = RULES.filter((r) => /^\d{4}-\d{2}-\d{2}$/.test(String(r.decided || ''))).map((r) => ({
            id: r.id, type: 'rule', kind: 'update', title: `Design rule ${r.n}: ${r.rule}`, text: r.why || r.detail || '',
            url: `https://openvibe.design/rules#${encodeURIComponent(r.id)}`, at: `${r.decided}T00:00:00.000Z`,
        }));
        const releases = changelog.filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(String(x.date || ''))).map((x) => ({
            id: `shared-${x.version}`, type: 'release', kind: 'update', title: `Every site, ${x.version}: ${String(x.title || 'what changed').replace(/[`*_]/g, '').replace(/[:;,\s]+$/, '')}`,
            url: `https://openvibe.design/changes/${encodeURIComponent(x.version)}`, at: `${x.date}T12:00:00.000Z`,
        }));
        const since = (days) => new Date(t - days * 86400000).toISOString();
        const recent = [...releases.filter((x) => x.at >= since(14)).slice(0, 12), ...rules.filter((x) => x.at >= since(60))];
        return recent.sort((x, y) => y.at.localeCompare(x.at)).slice(0, limit);
    };
    const source = createFeedSource({ site: 'design', siteName: 'Design', origin: 'https://openvibe.design', list, now: () => t, log: null });
    const statuses = [];
    // The real handler behind a minimal request/response pair; a `withdrawn` array is added only when a step sets one.
    const fetchImpl = async (url, opts) => {
        const u = new URL(url);
        const headers = {};
        let status = 200;
        let body = null;
        // A body with `withdrawn` is a different list: asked unconditionally, under its own validator.
        const req = { query: { limit: u.searchParams.get('limit') }, get: (h) => (withdrawn ? '' : opts.headers[h === 'if-none-match' ? 'If-None-Match' : h]) };
        const res = {
            set(k, v) { if (typeof k === 'object') Object.assign(headers, k); else headers[k] = v; return res; },
            status(n) { status = n; return res; },
            send(b) { body = b; return res; },
            end() { return res; },
        };
        await source(req, res);
        statuses.push(status);
        if (status === 200 && withdrawn) { body = JSON.stringify({ ...JSON.parse(body), withdrawn }); headers.ETag = '"withdrawn"'; }
        return new Response(status === 304 ? null : body, { status, headers: { 'content-type': 'application/json', ...(headers.ETag ? { etag: headers.ETag } : {}) } });
    };
    const feeds = createSiteFeeds({ db, fetchImpl, now: () => t, log: null, sites: [{ id: 'design', name: 'Design', url: 'https://openvibe.design' }] });
    const ids = async (type) => (await db.prepare("SELECT source_id FROM feed_items WHERE source_service = 'design' AND source_type = ? ORDER BY source_id").all(type)).map((r) => r.source_id);

    await feeds.run();
    assert.strictEqual((await ids('release')).length, 12, 'the first read: the twelve releases');
    assert.deepStrictEqual(await ids('rule'), ['rule-calm', 'rule-phone']);

    // A new release: Design now serves 4.480.0..4.491.0 and its cap leaves 4.479.0 out, on 4.480.0's day.
    changelog = [{ version: '4.491.0', title: 'Release 491', date: day(21) }, ...changelog];
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.strictEqual(statuses[statuses.length - 1], 200);
    const after = await ids('release');
    assert.ok(after.includes('shared-4.491.0'), 'the new release joins');
    assert.ok(after.includes('shared-4.479.0'), 'a release past Design\'s cap of twelve, on the day of the oldest listed one, stays');
    assert.strictEqual(after.length, 13);

    // Unchanged: Design answers 304 and the release is still there.
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.strictEqual(statuses[statuses.length - 1], 304, 'an unchanged list answers 304');
    assert.ok((await ids('release')).includes('shared-4.479.0'), 'after the 304 the release is still in the feed');

    // Inside the time the releases cover, silence still means gone: 4.485.0 leaves the changelog and the feed.
    changelog = changelog.filter((x) => x.version !== '4.485.0');
    t += 5 * 60 * 1000;
    await feeds.run();
    const pulled = await ids('release');
    assert.ok(!pulled.includes('shared-4.485.0'), 'a release newer than the oldest listed one that is gone leaves');
    assert.ok(pulled.includes('shared-4.479.0') && pulled.includes('shared-4.480.0'), 'the releases at and past the edge stay');

    // A confirmed withdrawal still removes a row at the edge's time.
    withdrawn = [{ type: 'release', id: 'shared-4.479.0' }];
    t += 5 * 60 * 1000;
    await feeds.run();
    assert.ok(!(await ids('release')).includes('shared-4.479.0'), 'an explicit withdrawal removes the release at the edge');
    assert.deepStrictEqual(await ids('rule'), ['rule-calm', 'rule-phone'], 'the rules stay');

    console.log('feed-site-feeds-type-cap: a row past a site\'s own cap stays; confirmed withdrawals still remove');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
