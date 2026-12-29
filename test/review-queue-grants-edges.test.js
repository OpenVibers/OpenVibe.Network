'use strict';
/**
 * The review queue's app access section at its edges.
 * - More requests than the section lists (one developer may ask for every capability on every app): the page and the
 *   count say the true number waiting, not the 500 rows shown.
 * - The database cannot say who owns which project (a dropped connection, a statement timeout): the failed lookup is
 *   an error said on the page, never a crashed process, a redirect loop, a "Staff only" refusal to the project's
 *   owner, nor a decision.
 *   node test/review-queue-grants-edges.test.js
 */
const assert = require('assert');
const express = require('express');
const contracts = require('openvibe-contracts');
const { initDb } = require('../server/db/database');
const { createReviewQueueRouter, csrfToken } = require('../server/admin/review-queue');
const store = require('../server/developer/store');
const policy = require('../server/developer/policy');

const EDITOR_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });

(async () => {
    const crashed = [];
    process.on('unhandledRejection', (e) => crashed.push(String(e && e.message)));
    const log = console.log; console.log = () => {};
    const db = await initDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES (1, 'ann', 'x', 'user'), (2, 'dev', 'x', 'user'), (4, 'ed', 'x', 'user')`).run();
    const config = { developer: { sandboxAllowance: '' } };
    const o = { settings: policy.settings(config), ctx: {} };
    const actor = async (id) => await store.actorOf(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    const ann = await actor(1), dev = await actor(2);
    await actor(4);
    const P = (await store.createProject(db, ann, { name: 'Photo tools' }, o)).id;
    const A = (await store.createApp(db, ann, P, { name: 'Photo Box', environment: 'sandbox', type: 'confidential' }, o)).id;
    await store.addMember(db, ann, P, { username: 'dev', role: 'developer' }, o);
    assert.strictEqual((await store.requestGrant(db, dev, P, A, { capability: 'media.object.read' }, o)).status, 'requested');

    // The same database, except that the project-membership lookups fail while `down` is set.
    let down = false;
    const membership = /FROM dev_project_members m JOIN dev_projects p|JOIN dev_project_members m ON m\.project_id = p\.id/;
    const flaky = new Proxy(db, {
        get(target, prop) {
            if (prop === 'prepare') {
                return (sql) => {
                    const st = target.prepare(sql);
                    if (!down || !membership.test(sql)) return st;
                    const fail = async () => { throw new Error('connection terminated unexpectedly'); };
                    return { get: fail, all: fail, run: fail };
                };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });

    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role };
        req.token = `token-${u.id}`;
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const trade = { items: [{ site: 'trade', kind: 'company_page', id: 'p1', title: 'A company page', revision: 1, createdAt: '2026-12-01T00:00:00Z' }] };
    const fetchImpl = async (url) => {
        if (String(url).startsWith('http://trade.test/')) return new Response(JSON.stringify(trade), { status: 200, headers: { 'content-type': 'application/json' } });
        throw new Error('down');
    };
    const env = { OV_WIKI_INTERNAL_URL: 'http://down.test', OV_BLOG_INTERNAL_URL: 'http://down.test', OV_NEWS_INTERNAL_URL: 'http://down.test', OV_TRADE_INTERNAL_URL: 'http://trade.test' };
    const app = express();
    app.locals.db = flaky;
    app.locals.config = config;
    app.use('/admin/review', createReviewQueueRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network' }, privateKey: 'k', env, fetchImpl, timeoutMs: 300 }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const who = (id, caps = []) => ({ 'x-test-user': JSON.stringify({ id, role: 'user', caps }) });
    const H = { ann: who(1), ed: who(4, EDITOR_CAPS) };
    const get = async (path, headers) => {
        const r = await fetch(`${base}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(3000) });
        return { status: r.status, location: r.headers.get('location'), text: await r.text() };
    };

    try {
        // Up: the owner sees her request (the lookup works when nothing fails).
        let r = await get('/admin/review', H.ann);
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Photo Box asks for media.object.read'));

        // 540 more requests than the one: four more apps, each asking for 135 capabilities of the catalog, as
        // requestGrant writes them. The section lists the oldest 500; the numbers are the true ones.
        const ids = policy.grantableCatalog().map((c) => c.id).filter((id) => id !== 'media.object.read').slice(0, 135);
        assert.strictEqual(ids.length, 135);
        for (let k = 0; k < 4; k += 1) {
            const X = (await store.createApp(db, ann, P, { name: `Box ${k}`, environment: 'sandbox', type: 'confidential' }, o)).id;
            for (const id of ids) {
                await db.prepare(`INSERT INTO dev_grants (app_id, capability, audience, status, requested_by, requested_at) VALUES (?, ?, ?, 'requested', ?, ?)`)
                    .run(X, id, policy.audienceOf(id), dev.label, new Date(Date.UTC(2026, 11, 2, 0, k, 0)).toISOString());
            }
        }
        const waiting = 1 + 4 * 135;
        r = await get('/admin/review/count', H.ann);
        const cnt = JSON.parse(r.text);
        assert.deepStrictEqual([cnt.total, cnt.counts.grants], [waiting, waiting], `the count says every request waiting: ${cnt.total}/${cnt.counts.grants}`);
        r = await get('/admin/review', H.ann);
        assert.strictEqual((r.text.match(/name="kind" value="app_grant"/g) || []).length > 0, true);
        assert.ok(r.text.includes(`${waiting} in all`), 'the section says the true number, not the rows it lists');
        assert.ok(!r.text.includes('500 in all'));
        await db.prepare("DELETE FROM dev_grants WHERE app_id <> ?").run(A);

        down = true;
        // The count the admin panel polls: an error to read, not a crashed process or a hung request.
        r = await get('/admin/review/count', H.ann);
        assert.deepStrictEqual(crashed, [], 'a failed membership lookup on /count is never an unhandled rejection');
        assert.strictEqual(r.status, 503, `the count says it could not check: ${r.status} ${r.text.slice(0, 200)}`);

        // The page, for the project's owner: said as a failure, not "Staff only", and not a redirect back to itself.
        r = await get('/admin/review', H.ann);
        assert.notStrictEqual(r.status, 303, `no redirect to ${r.location}: the queue would send the browser back to itself`);
        assert.strictEqual(r.status, 503, `the owner is told it could not check her projects: ${r.status}`);
        assert.ok(!r.text.includes('Staff only'), 'a failed lookup is not read as "not a reviewer"');

        // For editorial staff: their publications still show, and the app access section is said to be missing.
        r = await get('/admin/review', H.ed);
        assert.strictEqual(r.status, 200, `editorial staff keep their queue: ${r.status} ${r.location || ''}`);
        assert.ok(r.text.includes('A company page'), 'the publications still show');
        assert.ok(r.text.includes('App access requests did not answer'), 'the missing section is said');
        r = await get('/admin/review/count', H.ed);
        assert.strictEqual(r.status, 200);
        assert.ok(JSON.parse(r.text).unreachable.includes('grants'), 'the count names the section it could not read');

        // A decision posted meanwhile changes nothing.
        const res = await fetch(`${base}/admin/review/action`, { method: 'POST', redirect: 'manual', headers: { ...H.ann, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ csrf: csrfToken({ id: 1 }, 'k'), site: 'grants', kind: 'app_grant', project: P, app: A, id: 'media.object.read', decision: 'rejected' }).toString(), signal: AbortSignal.timeout(3000) });
        await res.text();
        assert.notStrictEqual(res.status, 200);
        down = false;
        assert.strictEqual((await db.prepare('SELECT status FROM dev_grants WHERE app_id = ? AND capability = ?').get(A, 'media.object.read')).status, 'requested');
        assert.deepStrictEqual(crashed, []);
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('review-queue-grants-edges.test.js: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
