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
const { createReviewQueueRouter } = require('../server/admin/review-queue');

const EDITOR_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });

(async () => {
    const log = console.log; console.log = () => {};
    const db = await initDb();
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'ann', 'x', 'user'), (3, 'boss', 'x', 'admin'), (4, 'ed', 'x', 'user')").run();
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
        // An admin who is not editorial staff: the theme section only, with the theme source's own words.
        let r = await page(admin);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes('Community themes') && r.text.includes('Ember Night') && r.text.includes('Moss'));
        assert.ok(r.text.includes('Approve theme') && r.text.includes('name="note" required'), 'reject asks for its reason');
        assert.ok(r.text.includes('/rq-ember · dark · by ann'), 'the card says which theme and whose');
        assert.ok(r.text.indexOf('Ember Night') < r.text.indexOf('Moss'), 'oldest first');
        assert.ok(!r.text.includes('OpenVibe.Wiki') && !r.text.includes('Wiki page A'), 'no publication section for a non-editor');
        assert.ok(!seen.length, 'publications are not even asked with an admin\'s token');
        const cnt = await (await fetch(`${base}/admin/review/count`, { headers: admin })).json();
        assert.strictEqual(cnt.total, 2);
        assert.strictEqual(cnt.counts.themes, 2);
        assert.strictEqual(cnt.oldest_at, '2026-12-01T08:00:00.000Z', 'the theme\'s UTC time is read as UTC');
        const adminCsrf = csrfOf(r.text);

        // An editor sees publications, not themes, and cannot decide a theme through the list.
        r = await page(editor);
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Wiki page A'));
        assert.ok(!r.text.includes('Community themes') && !r.text.includes('Ember Night'), 'no theme section for a non-admin');
        const editorCsrf = csrfOf(r.text);
        let loc = await post(editor, { csrf: editorCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'approved' });
        assert.match(loc, /error=Only an admin reviews community themes/);
        assert.strictEqual((await row('community-rq-ember')).review_status, 'pending', 'the editor\'s try changed nothing');

        // And an admin cannot decide a publication through it.
        seen.length = 0;
        loc = await post(admin, { csrf: adminCsrf, site: 'wiki', kind: 'wiki_page', id: 'pg_a', revision: '2', decision: 'approved' });
        assert.match(loc, /error=Only editorial staff review the publications/);
        assert.ok(!seen.some((x) => x.method === 'POST'), 'no write reached the Wiki');

        // The theme source's own rule: a rejection needs a reason.
        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'rejected', note: '' });
        assert.match(loc, /error=Say why it is rejected/);
        assert.strictEqual((await row('community-rq-ember')).review_status, 'pending');
        loc = await post(admin, { csrf: 'bad', site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'approved' });
        assert.match(loc, /error=That form expired/);

        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'rejected', note: 'Text is hard to read' });
        assert.match(loc, /saved=Rejected: Ember Night\./);
        let t = await row('community-rq-ember');
        assert.deepStrictEqual([t.review_status, Number(t.is_public), Number(t.reviewed_by), t.review_note], ['rejected', 0, 3, 'Text is hard to read'], 'recorded as the theme source records it');
        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-moss', decision: 'approved' });
        assert.match(loc, /saved=Approved: Moss\./);
        t = await row('community-rq-moss');
        assert.deepStrictEqual([t.review_status, Number(t.is_public), Number(t.reviewed_by)], ['approved', 1, 3]);
        r = await page(admin);
        assert.ok(r.text.includes('No theme waits for review.') || r.text.includes('Every community theme has a decision.'), 'the section empties');

        // Neither role: no page, no count. And nobody was alerted.
        assert.strictEqual((await page(nobody)).status, 403);
        assert.strictEqual((await fetch(`${base}/admin/review/count`, { headers: nobody })).status, 403);
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n), notesBefore, 'no alert is sent');
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await new Promise((resolve) => wiki.close(resolve));
    }
    console.log('review-queue-themes.test.js: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
