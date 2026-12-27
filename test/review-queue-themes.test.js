'use strict';
/**
 * The review inbox beyond publications (plan new 328): Network's community themes are one more section
 * of /admin/review. Each source keeps its own reviewer role (themes: the admin role of /api/admin/themes;
 * publications: staff.editorial.manage), the theme decision is the theme source's own (reason needed to
 * reject, reviewed_by recorded), one role never decides the other's items, and nothing sends an alert.
 *   node test/review-queue-themes.test.js
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { initDb } = require('../server/db/database');
const { createReviewQueueRouter, csrfToken } = require('../server/admin/review-queue');
const themeSource = require('../server/themes/routes');

const EDITOR_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });

(async () => {
    const log = console.log; console.log = () => {};
    const db = await initDb();
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'ann', 'x', 'user'), (3, 'boss', 'x', 'admin'), (4, 'ed', 'x', 'user'), (5, 'kay', 'x', 'admin')").run();
    const theme = (id, name, at) => db.prepare(`INSERT INTO themes (id, name, slug, author_id, mode, variables, is_builtin, is_public, review_status, created_at)
        VALUES (?, ?, ?, 1, 'dark', '{"--accent":"#ff6a3d"}', 0, 0, 'pending', ?)`).run(id, name, id.replace('community-', ''), at);
    await theme('community-rq-ember', 'Ember Night', '2026-12-01 08:00:00');
    await theme('community-rq-moss', 'Moss', '2026-12-10 08:00:00');
    const notesBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n);

    // One publication service: it answers its queue and records any write.
    const seen = [];
    const wiki = http.createServer((req, res) => {
        seen.push({ method: req.method, url: req.url });
        const items = [{ site: 'wiki', id: 'pg_a', kind: 'wiki_page', title: 'Wiki page A', revision: 2, url: '/w/pg_a', createdAt: '2026-12-05T00:00:00Z' }];
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(req.url === '/api/v1/review-queue' ? { items } : { ok: true }));
    });
    await new Promise((r) => wiki.listen(0, '127.0.0.1', r));
    const down = 'http://127.0.0.1:9';
    const env = { OV_WIKI_INTERNAL_URL: `http://127.0.0.1:${wiki.address().port}`, OV_BLOG_INTERNAL_URL: down, OV_NEWS_INTERNAL_URL: down, OV_TRADE_INTERNAL_URL: down };

    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role };
        req.token = `token-${u.id}`;
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const app = express();
    app.locals.db = db;
    app.use('/admin/review', createReviewQueueRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network' }, privateKey: 'k', env, timeoutMs: 500 }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const admin = { 'x-test-user': JSON.stringify({ id: 3, role: 'admin', caps: [] }) };          // themes only
    const editor = { 'x-test-user': JSON.stringify({ id: 4, role: 'user', caps: EDITOR_CAPS }) };  // publications only
    const nobody = { 'x-test-user': JSON.stringify({ id: 1, role: 'user', caps: [] }) };
    const page = async (headers) => { const r = await fetch(`${base}/admin/review`, { headers }); return { status: r.status, text: await r.text() }; };
    const csrfOf = (text) => (text.match(/name="csrf" value="([^"]+)"/) || [])[1];
    const post = async (headers, form) => {
        const r = await fetch(`${base}/admin/review/action`, { method: 'POST', redirect: 'manual', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() });
        return decodeURIComponent(r.headers.get('location') || '');
    };
    const row = (id) => db.prepare('SELECT review_status, is_public, reviewed_by, review_note FROM themes WHERE id = ?').get(id);

    try {
        await db.prepare(`UPDATE themes SET variables = '{"--made-up":"red"}' WHERE id = 'community-rq-moss'`).run();
        const r = await page(admin);
        assert.strictEqual(r.status, 200);
        const ember = await row('community-rq-ember');
        const moss = await row('community-rq-moss');
        assert.deepStrictEqual([ember.review_status, Number(ember.is_public), ember.reviewed_by], ['approved', 1, null]);
        assert.match(ember.review_note, /automatic/i);
        assert.deepStrictEqual([moss.review_status, Number(moss.is_public), moss.reviewed_by], ['rejected', 0, null]);
        assert.ok(moss.review_note, 'invalid legacy values have a recorded reason');
        const cnt = await (await fetch(`${base}/admin/review/count`, { headers: admin })).json();
        assert.strictEqual(cnt.total, 0);
        assert.ok(!r.text.includes('name="id" value="community-rq-ember"'));
        const csrf = csrfToken({ id: 3 }, 'k');
        const loc = await post(admin, { csrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'rejected', note: 'stale form' });
        assert.match(loc, /already approved/);
        assert.deepStrictEqual(await row('community-rq-ember'), ember, 'a stale form cannot undo validation');
        assert.strictEqual((await page(nobody)).status, 403);
        assert.strictEqual((await fetch(`${base}/admin/review/count`, { headers: nobody })).status, 403);
        const editorPage = await page(editor);
        assert.ok(!editorPage.text.includes('Wiki page A'), 'automatic publications stay out of the human queue');
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n), notesBefore, 'no approval notification');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => wiki.close(resolve));
    }
    console.log('review-queue-themes.test.js: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
