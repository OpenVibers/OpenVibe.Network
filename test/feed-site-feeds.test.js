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
        if (u.origin === 'https://openvibe.tools' && opts.headers['If-None-Match'] === '"v1"') return new Response(null, { status: 304 });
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
    console.log('feed-site-feeds: every site is read one way, and only what is its own and public is taken');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
