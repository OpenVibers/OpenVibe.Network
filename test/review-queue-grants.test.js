'use strict';
/**
 * The review inbox beyond publications (plan new 328): a developer app's access request (dev_grants,
 * status requested) is a section of /admin/review. Only the role that approves it today sees and decides
 * it: the project's owner or admin (developer/store.js decideGrant), never site staff as such, never a
 * developer member, never another project's owner. The decision is decideGrant's own (allowance rule,
 * dev_audit row), a settled request stays settled, and nothing sends an alert.
 *   node test/review-queue-grants.test.js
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
    const log = console.log; console.log = () => {};
    const db = await initDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES
        (1, 'ann', 'x', 'user'), (2, 'dev', 'x', 'user'), (3, 'boss', 'x', 'admin'), (4, 'ed', 'x', 'user'), (6, 'zed', 'x', 'user')`).run();
    const config = { developer: { sandboxAllowance: '' } };          // only the staff-set allowance counts
    const o = { settings: policy.settings(config), ctx: {} };
    const actor = async (id) => await store.actorOf(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    const ann = await actor(1), dev = await actor(2), boss = await actor(3), zed = await actor(6);

    const P = (await store.createProject(db, ann, { name: 'Photo tools' }, o)).id;
    await store.setAllowance(db, boss, P, { capabilities: ['media.object.upload'] }, o);
    const A = (await store.createApp(db, ann, P, { name: 'Photo Box', environment: 'sandbox', type: 'confidential' }, o)).id;
    await store.addMember(db, ann, P, { username: 'dev', role: 'developer' }, o);
    assert.strictEqual((await store.requestGrant(db, dev, P, A, { capability: 'media.object.upload' }, o)).status, 'requested');
    assert.strictEqual((await store.requestGrant(db, dev, P, A, { capability: 'media.object.read' }, o)).status, 'requested');
    const Q = (await store.createProject(db, zed, { name: 'Zed lab' }, o)).id;
    const B = (await store.createApp(db, zed, Q, { name: 'Zed Bot', environment: 'sandbox', type: 'confidential' }, o)).id;
    assert.strictEqual((await store.requestGrant(db, zed, Q, B, { capability: 'media.object.read' }, o)).status, 'requested');
    const notesBefore = Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n);

    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role };
        req.token = `token-${u.id}`;
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const down = 'http://127.0.0.1:9';
    const env = { OV_WIKI_INTERNAL_URL: down, OV_BLOG_INTERNAL_URL: down, OV_NEWS_INTERNAL_URL: down, OV_TRADE_INTERNAL_URL: down };
    const app = express();
    app.locals.db = db;
    app.locals.config = config;
    app.use('/admin/review', createReviewQueueRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network' }, privateKey: 'k', env, timeoutMs: 300 }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const who = (id, role = 'user', caps = []) => ({ 'x-test-user': JSON.stringify({ id, role, caps }) });
    const H = { ann: who(1), dev: who(2), boss: who(3, 'admin'), ed: who(4, 'user', EDITOR_CAPS), zed: who(6) };
    const page = async (headers) => { const r = await fetch(`${base}/admin/review`, { headers }); return { status: r.status, text: await r.text() }; };
    const post = async (headers, id, form) => {
        const r = await fetch(`${base}/admin/review/action`, { method: 'POST', redirect: 'manual', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ csrf: csrfToken({ id }, 'k'), site: 'grants', kind: 'app_grant', ...form }).toString() });
        return decodeURIComponent(r.headers.get('location') || '');
    };
    const status = async (appId, cap) => (await db.prepare('SELECT status, decided_by FROM dev_grants WHERE app_id = ? AND capability = ?').get(appId, cap));

    try {
        // The project's owner: the access section only, her own project's requests, oldest first, in plain words.
        let r = await page(H.ann);
        assert.strictEqual(r.status, 200, r.text.slice(0, 300));
        assert.ok(r.text.includes('App access requests'));
        assert.ok(r.text.includes('Photo Box asks for media.object.upload') && r.text.includes('Photo Box asks for media.object.read'));
        assert.ok(r.text.includes('Photo tools · sandbox app · asked by dev'), 'the card says which project and who asked');
        assert.ok(r.text.includes('Outside the project&#39;s allowance') || r.text.includes('Outside the project\'s allowance'), 'the allowance rule is said before the button');
        assert.strictEqual((r.text.match(/name="decision" value="approved"/g) || []).length, 1, 'only the request inside the allowance offers Approve');
        assert.ok(!r.text.includes('Zed Bot'), 'another owner\'s project is not listed');
        assert.ok(!r.text.includes('OpenVibe.Wiki') && !r.text.includes('Community themes'), 'no other source for a project owner');
        assert.ok(r.text.includes('href="/my"'), 'a project owner is sent back to her account, not the admin panel');
        let cnt = await (await fetch(`${base}/admin/review/count`, { headers: H.ann })).json();
        assert.deepStrictEqual([cnt.total, cnt.counts.grants], [2, 2]);

        // A developer member, an editor and site staff who are not the project's owner or admin: no access section.
        assert.strictEqual((await page(H.dev)).status, 403, 'a developer cannot approve, so has no inbox');
        assert.strictEqual((await fetch(`${base}/admin/review/count`, { headers: H.dev })).status, 403);
        r = await page(H.boss);
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Every community theme has a decision.') && !r.text.includes('App access requests') && !r.text.includes('Photo Box'), 'staff see their own sections only');
        r = await page(H.ed);
        assert.ok(!r.text.includes('App access requests') && !r.text.includes('Photo Box'));

        // None of them, nor another project's owner, can decide it through the list; nothing changes.
        let loc = await post(H.boss, 3, { project: P, app: A, id: 'media.object.upload', decision: 'approved' });
        assert.match(loc, /error=Only a project's owner or admin decides its app access/);
        loc = await post(H.ed, 4, { project: P, app: A, id: 'media.object.upload', decision: 'approved' });
        assert.match(loc, /error=Only a project's owner or admin/);
        loc = await post(H.zed, 6, { project: P, app: A, id: 'media.object.upload', decision: 'approved' });
        assert.match(loc, /error=no such project/, 'decideGrant refuses a stranger to the project');
        assert.strictEqual((await status(A, 'media.object.upload')).status, 'requested');
        r = await page(H.zed);
        assert.ok(r.text.includes('Zed Bot asks for media.object.read') && !r.text.includes('Photo Box'));

        // The owner decides through decideGrant: its allowance rule, its record and audit.
        loc = await post(H.ann, 1, { project: P, app: A, id: 'media.object.read', decision: 'approved' });
        assert.match(loc, /error=media\.object\.read is not in this project's allowance/, loc);
        assert.strictEqual((await status(A, 'media.object.read')).status, 'requested');
        loc = await post(H.ann, 1, { project: P, app: A, id: 'media.object.upload', decision: 'approved', csrf: 'bad' });
        assert.match(loc, /error=That form expired/);
        loc = await post(H.ann, 1, { project: P, app: A, id: 'media.object.upload', decision: 'approved' });
        assert.match(loc, /saved=Approved: media\.object\.upload\./, loc);
        assert.deepStrictEqual(await status(A, 'media.object.upload'), { status: 'approved', decided_by: ann.label });
        loc = await post(H.ann, 1, { project: P, app: A, id: 'media.object.read', decision: 'rejected' });
        assert.match(loc, /saved=Denied: media\.object\.read\./);
        assert.deepStrictEqual(await status(A, 'media.object.read'), { status: 'denied', decided_by: ann.label });
        const audit = (await db.prepare("SELECT action, actor FROM dev_audit WHERE project_id = ? AND action IN ('grant.approved', 'grant.denied') ORDER BY id").all(P));
        assert.deepStrictEqual(audit.map((a) => [a.action, a.actor]), [['grant.approved', ann.label], ['grant.denied', ann.label]], 'decideGrant wrote its own audit rows');

        // The first decision stands: a stale Approve form does not turn the denial into an approval.
        loc = await post(H.ann, 1, { project: P, app: A, id: 'media.object.read', decision: 'approved' });
        assert.match(loc, /error=This request was already denied; nothing changed/);
        assert.strictEqual((await status(A, 'media.object.read')).status, 'denied');
        r = await page(H.ann);
        assert.ok(r.text.includes('Every app access request in your projects has a decision.'), 'the section empties');
        cnt = await (await fetch(`${base}/admin/review/count`, { headers: H.ann })).json();
        assert.deepStrictEqual([cnt.total, cnt.counts.grants], [0, 0]);

        // Approve and Deny sent at once (two tabs, two admins): one decision, the other refused; never denied then approved.
        assert.strictEqual((await store.requestGrant(db, dev, P, A, { capability: 'media.object.read' }, o)).status, 'requested');
        await store.setAllowance(db, boss, P, { capabilities: ['media.object.upload', 'media.object.read'] }, o);
        const before = Number((await db.prepare("SELECT COUNT(*) AS n FROM dev_audit WHERE project_id = ? AND action IN ('grant.approved', 'grant.denied')").get(P)).n);
        const both = await Promise.all([
            post(H.ann, 1, { project: P, app: A, id: 'media.object.read', decision: 'rejected' }),
            post(H.ann, 1, { project: P, app: A, id: 'media.object.read', decision: 'approved' }),
        ]);
        const savedN = both.filter((l) => /saved=/.test(l)).length;
        assert.strictEqual(savedN, 1, `exactly one of two simultaneous decisions stands: ${both.join(' | ')}`);
        const after = Number((await db.prepare("SELECT COUNT(*) AS n FROM dev_audit WHERE project_id = ? AND action IN ('grant.approved', 'grant.denied')").get(P)).n);
        assert.strictEqual(after - before, 1, 'one decision, one audit row');
        const won = /saved=Approved/.test(both.find((l) => /saved=/.test(l))) ? 'approved' : 'denied';
        assert.strictEqual((await status(A, 'media.object.read')).status, won, 'the decision that was reported is the one that stands');

        // The same at decideGrant itself, where the queue's decision is made: two decisions read the request as waiting,
        // and the one that writes second is refused instead of overwriting the first (a Deny then an Approve).
        const C = (await store.createApp(db, ann, P, { name: 'Photo Two', environment: 'sandbox', type: 'confidential' }, o)).id;
        assert.strictEqual((await store.requestGrant(db, dev, P, C, { capability: 'media.object.read' }, o)).status, 'requested');
        const raced = await Promise.allSettled([
            store.decideGrant(db, ann, P, C, 'media.object.read', 'denied', { ...o, pendingOnly: true }),
            store.decideGrant(db, ann, P, C, 'media.object.read', 'approved', { ...o, pendingOnly: true }),
        ]);
        const ok = raced.filter((x) => x.status === 'fulfilled');
        assert.strictEqual(ok.length, 1, `one of two simultaneous decisions: ${raced.map((x) => x.status === 'fulfilled' ? x.value.status : x.reason.code).join(', ')}`);
        assert.ok(raced.some((x) => x.status === 'rejected' && ['grant.changed', 'grant.not_pending'].includes(x.reason.code)), 'the other is refused as already decided');
        assert.strictEqual((await status(C, 'media.object.read')).status, ok[0].value.status, 'the reported decision is the one that stands');
        assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM dev_audit WHERE target = ? AND action IN ('grant.approved', 'grant.denied')").get(`app:${C}`)).n), 1, 'one audit row');

        // Another project's owner learns nothing from the list's form: her post about a decided request in a project
        // she is not in gets decideGrant's "no such project", not that request's status.
        loc = await post(H.zed, 6, { project: P, app: A, id: 'media.object.read', decision: 'approved' });
        assert.match(loc, /error=no such project/, `a stranger is told nothing of another project's request: ${loc}`);
        assert.ok(!/denied|approved/.test(loc.split('error=')[1] || ''), loc);


        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications').get()).n), notesBefore, 'no alert is sent');
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('review-queue-grants.test.js: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
