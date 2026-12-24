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

        // settled-retry: the first decision stands. A stale form (the page loaded before the decision), a second
        // admin or a retry cannot flip it, and its reviewer, time and reason stay as first recorded.
        const settledRow = (id) => db.prepare('SELECT review_status, is_public, reviewed_by, reviewed_at, review_note FROM themes WHERE id = ?').get(id);
        const emberFirst = await settledRow('community-rq-ember');
        const mossFirst = await settledRow('community-rq-moss');
        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'approved' });
        assert.match(loc, /error=This theme was already rejected; nothing changed/, loc);
        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-ember', decision: 'rejected', note: 'Another reason' });
        assert.match(loc, /error=This theme was already rejected/, 'a repeated rejection does not rewrite the reason');
        const admin2 = { 'x-test-user': JSON.stringify({ id: 5, role: 'admin', caps: [] }) };
        const admin2Csrf = csrfToken({ id: 5, role: 'admin' }, 'k');   // a second admin's form (the empty page has none)
        loc = await post(admin2, { csrf: admin2Csrf, site: 'themes', kind: 'community_theme', id: 'community-rq-moss', decision: 'rejected', note: 'Changed my mind' });
        assert.match(loc, /error=This theme was already approved; nothing changed/, loc);
        // Taking an approved theme down is the admin API's deliberate act (`from`); the queue's form cannot ask for it.
        loc = await post(admin2, { csrf: admin2Csrf, site: 'themes', kind: 'community_theme', id: 'community-rq-moss', decision: 'rejected', note: 'Down', from: 'approved' });
        assert.match(loc, /error=This theme was already approved; nothing changed/, loc);
        assert.deepStrictEqual(await settledRow('community-rq-ember'), emberFirst, 'the first rejection, its reviewer, time and reason are kept');
        assert.deepStrictEqual(await settledRow('community-rq-moss'), mossFirst, 'the first approval stays public with its reviewer');
        // The admin tab's route runs the same function: 409, nothing written.
        const [st409, out409] = await themeSource.reviewTheme(db, 5, 'community-rq-moss', 'reject', 'late');
        assert.deepStrictEqual([st409, out409.code, out409.review_status], [409, 'theme.already_decided', 'approved']);
        assert.deepStrictEqual(await settledRow('community-rq-moss'), mossFirst);

        // blank-reason: a reason of only spaces or newlines is no reason; the theme stays pending, untouched.
        await theme('community-rq-fern', 'Fern', '2026-12-12 08:00:00');
        r = await page(admin);
        assert.ok(r.text.includes('pattern=".*\\S.*"'), 'the reject form asks for a reason with words in it');
        for (const blank of ['   ', '\t\n ', '\u00a0']) {
            loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-fern', decision: 'rejected', note: blank });
            assert.match(loc, /error=Say why it is rejected/, `a blank reason ${JSON.stringify(blank)} is refused`);
            const f = await settledRow('community-rq-fern');
            assert.deepStrictEqual([f.review_status, Number(f.is_public), f.reviewed_by, f.reviewed_at, f.review_note], ['pending', 0, null, null, null], 'pending and unchanged');
        }
        const [stBlank] = await themeSource.reviewTheme(db, 3, 'community-rq-fern', 'reject', '  \n ');
        assert.strictEqual(stBlank, 400, 'the admin tab\'s route refuses it too');
        loc = await post(admin, { csrf: adminCsrf, site: 'themes', kind: 'community_theme', id: 'community-rq-fern', decision: 'rejected', note: '  Too dim  ' });
        assert.match(loc, /saved=Rejected: Fern\./);
        assert.strictEqual((await settledRow('community-rq-fern')).review_note, 'Too dim', 'the reason is kept without its padding');

        // pagination: 201 pending themes are counted as 201, and the one past the first page is one link away.
        await db.prepare(`INSERT INTO themes (id, name, slug, author_id, mode, variables, is_builtin, is_public, review_status, created_at)
            SELECT 'community-pg-' || lpad(g::text, 3, '0'), 'Paged ' || lpad(g::text, 3, '0'), 'pg-' || lpad(g::text, 3, '0'), 1, 'dark', '{}', 0, 0, 'pending',
                CASE WHEN g <= 100 THEN '2026-11-01 08:00:00' ELSE '2026-11-02 08:00:00' END
            FROM generate_series(1, 201) AS g`).run();
        const cnt201 = await (await fetch(`${base}/admin/review/count`, { headers: admin })).json();
        assert.deepStrictEqual([cnt201.total, cnt201.counts.themes], [201, 201], 'the count is the true number pending');
        r = await page(admin);
        assert.ok(r.text.includes('This page shows 200 of the 201 waiting.'), 'the page says it shows only part');
        assert.ok(r.text.includes('201 in all'), 'the section counts every pending theme');
        const idsOf = (text) => [...new Set([...text.matchAll(/name="id" value="(community-pg-\d+)"/g)].map((m) => m[1]))];
        const first = idsOf(r.text);
        assert.strictEqual(first.length, 200);
        assert.ok(!first.includes('community-pg-201'));
        const nextHref = (r.text.match(/href="(\/admin\/review\?themes_after=[^"#]+)/) || [])[1];
        assert.ok(nextHref, 'a link reaches the rest');
        const r2 = await (await fetch(`${base}${nextHref.replace(/&amp;/g, '&')}`, { headers: admin })).text();
        const second = idsOf(r2);
        assert.deepStrictEqual(second, ['community-pg-201'], 'the next page holds the remaining theme');
        assert.ok(r2.includes('This page shows 1 of the 201 waiting.') && r2.includes('Back to the oldest') && !r2.includes('themes_after='), 'the last page links back, not on');
        assert.strictEqual(new Set([...first, ...second]).size, 201, 'every pending theme is reachable, none twice');
        // The admin tab's list pages the same way.
        const api1 = await themeSource.listForReview(db, 'pending');
        assert.deepStrictEqual([api1.themes.length, api1.total, api1.next], [200, 201, api1.themes[199].id]);
        const api2 = await themeSource.listForReview(db, 'pending', { after: api1.next });
        assert.deepStrictEqual([api2.themes.map((t) => t.id), api2.total, api2.next], [['community-pg-201'], 201, null]);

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
