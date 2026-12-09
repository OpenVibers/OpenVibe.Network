'use strict';
// Saved, across the network (plan 10.1, 12-09; UI note #290): one list per person on Network, written by every site's
// Save button. Saving twice keeps one row (and its place), the list is newest first with a cursor, the state read says
// which of a page's items are saved, removing works once, and every field is checked: an address must be https on
// the item's own site, kinds and ids are the site's own short words, a guest is refused. Each person sees only theirs.
//   node --import ./test/helpers/pg-preload.mjs test/saved.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const saved = require('../server/saved/routes');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    for (const [id, name] of [[81, 'saver'], [82, 'other']]) await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (?, ?, 'x', 'user') ON CONFLICT DO NOTHING").run(id, name);

    const requireAuth = (req, res, next) => { const id = Number(String(req.headers.authorization || '').replace(/^User /, '')); if (!id) return res.status(401).json({ error: 'sign in' }); req.user = { id }; next(); };
    const app = express();
    app.locals.db = db;
    app.use('/api/v1/me/saved', saved.router({ requireAuth }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/me/saved`;
    const call = async (method, path, who, body) => {
        const r = await fetch(base + path, { method, headers: { ...(who ? { Authorization: `User ${who}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json(), cache: r.headers.get('cache-control') };
    };
    try {
        const brief = { site: 'openvibe.news', kind: 'brief', id: '1234', title: '  Rain   in Seattle ', url: 'https://openvibe.news/briefs/1234' };
        let r = await call('PUT', '', 81, brief);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual({ ...r.body.item, saved_at: 'x' }, { site: 'openvibe.news', kind: 'brief', id: '1234', title: 'Rain in Seattle', url: 'https://openvibe.news/briefs/1234', saved_at: 'x' });
        assert.strictEqual(r.cache, 'private, no-store');
        r = await call('PUT', '', 81, { ...brief, title: 'Rain in Seattle, updated' });
        assert.strictEqual(r.status, 200);
        const n = (await db.prepare('SELECT COUNT(*) AS n FROM saved_items WHERE user_id = 81').get()).n;
        assert.strictEqual(Number(n), 1, 'saving again keeps one row');
        await call('PUT', '', 81, { site: 'openvibe.wiki', kind: 'page', id: 'Geese', title: 'Geese', url: 'https://openvibe.wiki/wiki/Geese' });
        await call('PUT', '', 81, { site: 'openvibe.video', kind: 'video', id: 'abc_DEF-9', title: 'A video', url: 'https://www.openvibe.video/watch?v=abc_DEF-9' });

        r = await call('GET', '?limit=2', 81);
        assert.deepStrictEqual(r.body.items.map((i) => i.id), ['abc_DEF-9', 'Geese'], 'newest first');
        assert.ok(r.body.next);
        r = await call('GET', `?limit=2&before=${r.body.next}`, 81);
        assert.deepStrictEqual(r.body.items.map((i) => [i.id, i.title]), [['1234', 'Rain in Seattle, updated']], 'the next page, the title updated in place');
        assert.strictEqual(r.body.next, null);

        r = await call('GET', `/state?keys=${encodeURIComponent('openvibe.news|brief|1234,openvibe.news|brief|999,bad key,openvibe.wiki|page|Geese')}`, 81);
        assert.deepStrictEqual(r.body.saved.sort(), ['openvibe.news|brief|1234', 'openvibe.wiki|page|Geese']);
        r = await call('GET', `/state?keys=${encodeURIComponent('openvibe.news|brief|1234')}`, 82);
        assert.deepStrictEqual(r.body.saved, [], 'another person sees none of them');
        r = await call('GET', '', 82);
        assert.deepStrictEqual(r.body.items, []);

        for (const [bad, code] of [
            [{ ...brief, url: 'http://openvibe.news/briefs/1234' }, 'saved.url'],
            [{ ...brief, url: 'https://evil.example/briefs/1234' }, 'saved.url_site'],
            [{ ...brief, url: 'https://openvibe.news.evil.example/x' }, 'saved.url_site'],
            [{ ...brief, url: 'javascript:alert(1)' }, 'saved.url'],
            [{ ...brief, site: 'not a site' }, 'saved.site'],
            [{ ...brief, kind: 'Brief Item' }, 'saved.kind'],
            [{ ...brief, id: 'a|b' }, 'saved.id'],
            [{ ...brief, id: '' }, 'saved.id'],
        ]) {
            r = await call('PUT', '', 81, bad);
            assert.strictEqual(r.status, 400, JSON.stringify(bad));
            assert.strictEqual(r.body.code, code, JSON.stringify(r.body));
        }
        r = await call('PUT', '', null, brief);
        assert.strictEqual(r.status, 401, 'a guest saves nothing');

        r = await call('DELETE', '?site=openvibe.news&kind=brief&id=1234', 82);
        assert.deepStrictEqual(r.body, { removed: false }, "another person cannot remove it");
        r = await call('DELETE', '?site=openvibe.news&kind=brief&id=1234', 81);
        assert.deepStrictEqual(r.body, { removed: true });
        r = await call('DELETE', '?site=openvibe.news&kind=brief&id=1234', 81);
        assert.deepStrictEqual(r.body, { removed: false }, 'once');
    } finally {
        server.close();
    }
    console.log('saved: one row per item, newest first with a cursor, state per page, checked fields, each person their own');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
