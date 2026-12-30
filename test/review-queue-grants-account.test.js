'use strict';
/**
 * App access requests reach the people who decide them (plan new 328), outside the review queue itself:
 * - GET /admin/review/count?only=grants: the count for a project's owner or admin only, without asking the publication
 *   services; a refused role is 403, a failed check or read is 503 (never 0).
 * - The account page (/my, my/approvals.js): an App access card with the count and a link to the queue's section,
 *   the number added to the Approvals tab; hidden for anyone else; a failed read is said, never shown as none; a late
 *   answer for another account or an older read is dropped.
 * - The card is the header's account's (myPageAccount): it waits for the header (a cookie-only sign-in), never reads
 *   or shows another account's count once another tab switched, and shows an answer only for the account it names.
 * - The link carries that account, and the queue (Network's own session) shows nothing to another account from it; a
 *   signed-out navigation goes to sign-in and comes back.
 * - The admin panel's Review queue tab (admin/boot.js loadReviewCount) names the app access requests in its label.
 *   node test/review-queue-grants-account.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const express = require('express');
const contracts = require('openvibe-contracts');
const { initDb } = require('../server/db/database');
const { createReviewQueueRouter } = require('../server/admin/review-queue');
const store = require('../server/developer/store');
const policy = require('../server/developer/policy');

const EDITOR_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });
const PUB = path.join(__dirname, '..', 'public');

class Node {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.listeners = {}; this._text = ''; this.dataset = {}; this.classList = new Set(); }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) { const n = typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k; n.parent = this; this.children.push(n); } }
    remove() { this.removed = true; if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({})); }
    querySelector(sel) { return sel === '.tab-badge' ? this.children.find((c) => c.className === 'tab-badge') || null : null; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
}

(async () => {
    const log = console.log; console.log = () => {};
    const db = await initDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES
        (1, 'ann', 'x', 'user'), (2, 'dev', 'x', 'user'), (4, 'ed', 'x', 'user'), (6, 'zed', 'x', 'user')`).run();
    const config = { developer: { sandboxAllowance: '' } };
    const o = { settings: policy.settings(config), ctx: {} };
    const actor = async (id) => await store.actorOf(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    const ann = await actor(1), dev = await actor(2), zed = await actor(6);
    await actor(4);
    const P = (await store.createProject(db, ann, { name: 'Photo tools' }, o)).id;
    const A = (await store.createApp(db, ann, P, { name: 'Photo Box', environment: 'sandbox', type: 'confidential' }, o)).id;
    await store.addMember(db, ann, P, { username: 'dev', role: 'developer' }, o);
    await store.requestGrant(db, dev, P, A, { capability: 'media.object.upload' }, o);
    await store.requestGrant(db, dev, P, A, { capability: 'media.object.read' }, o);
    await db.prepare('UPDATE dev_grants SET requested_at = ? WHERE app_id = ? AND capability = ?').run(new Date(Date.now() - 3 * 86400000 - 60000).toISOString(), A, 'media.object.upload');
    const Q = (await store.createProject(db, zed, { name: 'Zed lab' }, o)).id;
    const B = (await store.createApp(db, zed, Q, { name: 'Zed Bot', environment: 'sandbox', type: 'confidential' }, o)).id;
    await store.requestGrant(db, zed, Q, B, { capability: 'media.object.read' }, o);

    // The same database, except that the queries matching `failing` throw (a dropped connection).
    let failing = null;
    const flaky = new Proxy(db, {
        get(target, prop) {
            if (prop === 'prepare') return (sql) => {
                if (failing && failing.test(sql)) { const fail = async () => { throw new Error('connection terminated unexpectedly'); }; return { get: fail, all: fail, run: fail }; }
                return target.prepare(sql);
            };
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role, username: u.name };
        req.token = `token-${u.id}`;
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const asked = [];
    const fetchImpl = async (url) => { asked.push(String(url)); throw new Error('the publication services are not asked here'); };
    const app = express();
    app.locals.db = flaky;
    app.locals.config = config;
    app.use('/admin/review', createReviewQueueRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network' }, privateKey: 'k', fetchImpl, timeoutMs: 300 }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const who = (id, role = 'user', caps = [], name) => ({ 'x-test-user': JSON.stringify({ id, role, caps, name }) });
    const H = { ann: who(1, 'user', [], 'ann'), dev: who(2), ed: who(4, 'user', EDITOR_CAPS), zed: who(6, 'user', [], 'zed'), boss: who(9, 'admin') };
    const only = async (headers) => { const r = await fetch(`${base}/admin/review/count?only=grants`, { headers }); return { status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }; };

    try {
        // ── The count for the account page ──
        let r = await only(H.ann);
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.strictEqual(r.cache, 'no-store');
        assert.deepStrictEqual(r.body.counts, { grants: 2 }, 'her own project\'s two requests, nobody else\'s');
        assert.strictEqual(r.body.total, 2);
        assert.strictEqual(r.body.oldest_days, 3, 'how long the oldest has waited');
        assert.strictEqual(r.body.account_id, '1', 'the answer names whose count it is');
        assert.strictEqual((await only(H.zed)).body.counts.grants, 1, 'another owner counts only his own');
        for (const [name, h] of [['a developer member', H.dev], ['an editor', H.ed], ['a site admin', H.boss]]) {
            const x = await only(h);
            assert.strictEqual(x.status, 403, `${name} is not a project owner or admin`);
            assert.strictEqual(x.body.counts, undefined, `${name} is told no number`);
        }
        assert.strictEqual((await fetch(`${base}/admin/review/count?only=grants`)).status, 401, 'signed out');
        assert.deepStrictEqual(asked, [], 'the publication services are never asked for this count');
        // Changed since the last read: ann is no longer an owner or admin of any project.
        await db.prepare("UPDATE dev_project_members SET role = 'developer' WHERE project_id = ? AND subject_id = ?").run(P, ann.subject);
        assert.strictEqual((await only(H.ann)).status, 403, 'a demoted owner sees no count');
        await db.prepare("UPDATE dev_project_members SET role = 'owner' WHERE project_id = ? AND subject_id = ?").run(P, ann.subject);
        // A failed check, then a failed read: an error to say, never 0.
        failing = /FROM dev_project_members m JOIN dev_projects p/;
        r = await only(H.ann);
        assert.strictEqual(r.status, 503, 'the role check failed');
        assert.strictEqual(r.body.counts, undefined);
        failing = /FROM dev_grants g/;
        r = await only(H.ann);
        assert.strictEqual(r.status, 503, 'the requests could not be read');
        assert.strictEqual(r.body.counts, undefined);
        failing = null;
        // The queue's section the card links to.
        const page = await (await fetch(`${base}/admin/review`, { headers: H.ann })).text();
        assert.ok(page.includes('id="rq-grants"'), 'the review queue has the section the link opens');
        // The card's link names the account it counted for; Network's own session may be another account.
        let nav = await fetch(`${base}/admin/review?account=1`, { headers: H.ann });
        assert.strictEqual(nav.status, 200, 'the account the link names is signed in: its queue');
        assert.ok((await nav.text()).includes('Photo Box asks for media.object.upload'));
        nav = await fetch(`${base}/admin/review?account=1`, { headers: H.zed });
        const other = await nav.text();
        assert.strictEqual(nav.status, 409, 'another account is signed in here');
        assert.strictEqual(nav.headers.get('cache-control'), 'no-store');
        assert.ok(!other.includes('id="rq-grants"') && !other.includes('Zed Bot') && !other.includes('Photo Box'), 'no queue at all from that link, neither account\'s');
        assert.ok(other.includes('signed in as @zed'), 'it says who is signed in here');
        assert.ok(other.includes('href="/login?return=%2Fadmin%2Freview%3Faccount%3D1"'), 'and offers to sign in with the account the link was for');
        nav = await fetch(`${base}/admin/review?account=1`, { headers: H.dev });
        assert.strictEqual(nav.status, 409, 'checked before the role: not a staff-only page for the wrong account');
        nav = await fetch(`${base}/admin/review?account=1`, { redirect: 'manual' });
        assert.strictEqual(nav.status, 302, 'signed out here: a page navigation goes to sign-in, not a 401 answer');
        assert.strictEqual(nav.headers.get('location'), '/login?return=%2Fadmin%2Freview%3Faccount%3D1', 'and comes back to the same account\'s queue');
        assert.strictEqual((await fetch(`${base}/admin/review/action`, { method: 'POST', redirect: 'manual' })).status, 401, 'a form without a session is still refused');
    } finally {
        server.close();
    }

    // ── The account page's card ──
    const html = fs.readFileSync(path.join(PUB, 'my.html'), 'utf8');
    const card = html.slice(html.indexOf('id="app-access-card"') - 30, html.indexOf('</section>', html.indexOf('id="app-access-card"')));
    assert.ok(/<section[^>]*id="app-access-card"[^>]*hidden/.test(card), 'the card starts hidden');
    assert.ok(card.includes('href="/admin/review#rq-grants"'), 'it links to the queue\'s App access section');
    assert.ok(html.indexOf('id="app-access-card"') > html.indexOf('id="sec-approvals"') && html.indexOf('id="app-access-card"') < html.indexOf('id="sec-apps"'), 'inside Approvals');
    assert.ok(/refreshAppAccess\(\);/.test(fs.readFileSync(path.join(PUB, 'js', 'my', 'boot.js'), 'utf8')), 'read when the page opens');

    const ids = {};
    for (const id of ['app-access-card', 'app-access-text', 'app-access-retry', 'app-access-open', 'approvals-list']) ids[id] = new Node(id === 'app-access-retry' ? 'button' : 'div');
    ids['app-access-card'].hidden = true;
    ids['app-access-retry'].hidden = true;
    const tab = new Node('button');
    tab.setAttribute('onclick', "showSection('approvals',this)");
    let answer = null;
    let token = 'tok-ann';
    let active = '1';
    const calls = [];
    const sb = {
        document: { getElementById: (id) => ids[id] || null, createElement: (t) => new Node(t), querySelectorAll: () => [tab] },
        console, Date, Number, String, Math, JSON, Promise, Object, Array, Set, Map, URLSearchParams,
        localStorage: { getItem: (k) => (k === 'openvibe_active_account' ? active : null) },
        myPageAccount: { active: '1', token: 'tok-ann', userId: '1' },
        isAnonSession: () => false,
        getAuthToken: () => token,
        getActiveAccount: () => ({ id: active }),
        apiFetch: (url, opts) => { calls.push([url, opts && opts.token]); return answer(url, opts); },
        toast: () => {},
    };
    vm.runInNewContext(fs.readFileSync(path.join(PUB, 'js', 'my', 'approvals.js'), 'utf8'), sb);
    const badge = () => { const b = tab.children.find((c) => c.className === 'tab-badge'); return b ? b.textContent : null; };
    const refused = (status) => async () => { throw Object.assign(new Error('no'), { status }); };

    answer = refused(403);
    await sb.refreshAppAccess();
    assert.deepStrictEqual(calls[0], ['/admin/review/count?only=grants', 'tok-ann'], 'the cheap count, as the account that asked');
    assert.strictEqual(ids['app-access-card'].hidden, true, 'not a project owner: no card');
    assert.strictEqual(badge(), null);
    answer = refused(503);
    await sb.refreshAppAccess();
    assert.strictEqual(ids['app-access-card'].hidden, true, 'a failure before anything was known shows no card');

    answer = async () => ({ account_id: '1', total: 2, counts: { grants: 2 }, oldest_days: 3 });
    sb.setApprovalsBadge(1);
    await sb.refreshAppAccess();
    assert.strictEqual(ids['app-access-card'].hidden, false, 'a project owner sees the card');
    assert.strictEqual(ids['app-access-text'].textContent, '2 app access requests wait for your decision in your projects. The oldest has waited 3 days.');
    assert.strictEqual(ids['app-access-open'].textContent, 'Review the requests');
    assert.strictEqual(ids['app-access-open'].getAttribute('href'), '/admin/review?account=1#rq-grants', 'the link names the account it counted for');
    assert.strictEqual(badge(), '3', 'the tab counts one agent request and two app access requests');

    answer = refused(503);
    await sb.refreshAppAccess();
    assert.strictEqual(ids['app-access-card'].hidden, false);
    assert.strictEqual(ids['app-access-text'].textContent, 'App access requests could not be checked just now.', 'a failed read is said, not shown as none');
    assert.strictEqual(ids['app-access-retry'].hidden, false, 'with Try again');
    assert.strictEqual(badge(), '3', 'the tab keeps its last number');
    answer = async () => ({ account_id: '1', total: 0, counts: { grants: 0 }, oldest_days: null });
    ids['app-access-retry'].click();
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(ids['app-access-text'].textContent, 'No app in your projects waits for access.', 'Try again reads it again');
    assert.strictEqual(ids['app-access-retry'].hidden, true);
    assert.strictEqual(badge(), '1', 'only the agent request is left on the tab');

    // Late answers: an older read that lands after a newer one, and an answer that lands after the account changed.
    let release;
    answer = () => new Promise((res) => { release = () => res({ account_id: '1', total: 9, counts: { grants: 9 }, oldest_days: 1 }); });
    const slow = sb.refreshAppAccess();
    answer = async () => ({ account_id: '1', total: 1, counts: { grants: 1 }, oldest_days: 0 });
    await sb.refreshAppAccess();
    release();
    await slow;
    assert.strictEqual(ids['app-access-text'].textContent, '1 app access request waits for your decision in your projects.', 'the older read does not overwrite the newer');
    assert.strictEqual(badge(), '2');
    // The server answers for whom the token is: a token of another account (ann still active here) is not ann's count.
    token = 'tok-zed';
    answer = async () => ({ account_id: '6', total: 7, counts: { grants: 7 }, oldest_days: 0 });
    await sb.refreshAppAccess();
    const SWITCHED = 'You switched accounts in another tab. Reload this page to see this account\u2019s app access requests.';
    assert.strictEqual(ids['app-access-text'].textContent, SWITCHED, 'a count answered for another account is never shown under ann\'s name');
    assert.strictEqual(badge(), '1', 'nor added to the tab');
    assert.strictEqual(ids['app-access-open'].hidden, true, 'and the link to the queue goes');
    token = 'tok-ann';
    answer = async () => ({ account_id: '1', total: 1, counts: { grants: 1 }, oldest_days: 0 });
    await sb.refreshAppAccess();
    assert.strictEqual(ids['app-access-open'].hidden, false, 'ann\'s own answer brings the card back');
    assert.strictEqual(badge(), '2');
    answer = () => new Promise((res) => { release = () => res({ account_id: '1', total: 5, counts: { grants: 5 }, oldest_days: 1 }); });
    const late = sb.refreshAppAccess();
    token = 'tok-dev'; active = '2';
    release();
    await late;
    assert.strictEqual(ids['app-access-text'].textContent, SWITCHED, 'ann\'s late answer is not shown once another account is active');
    assert.strictEqual(badge(), '1', 'and her number leaves the tab');
    // With ann's page still open, another tab made zed active: opening Approvals reads nothing as zed, shows nothing of his.
    token = 'tok-zed'; active = '6';
    const counted = () => calls.filter((c) => c[0].startsWith('/admin/review/count')).length;
    const before = counted();
    answer = async () => ({ account_id: '6', total: 7, counts: { grants: 7 }, oldest_days: 0 });
    await sb.refreshAppAccess();
    assert.strictEqual(counted(), before, 'no count is read with another account\'s token');
    assert.ok(!ids['app-access-text'].textContent.includes('7'), 'zed\'s seven requests never appear under ann\'s name');
    assert.strictEqual(ids['app-access-text'].textContent, SWITCHED);
    assert.strictEqual(ids['app-access-open'].hidden, true);
    assert.strictEqual(badge(), '1');

    // ── A cookie-only sign-in: the account list is filled in while the page starts ──
    // boot.js asks for the card at once; loadUser (profile.js) learns the header's account later. The owner's answer is
    // read for that account and shown, not dropped because the account appeared meanwhile.
    {
        const pf = fs.readFileSync(path.join(PUB, 'js', 'my', 'profile.js'), 'utf8');
        const set = pf.indexOf('myPageAccount = { active, token: authToken');
        const ready = pf.indexOf('appAccessPageReady()', set);
        assert.ok(set > 0 && ready > set && ready < pf.indexOf('renderHeader(data.user)', set), 'loadUser asks for the card once the header\'s account is known');
        const el = (tag) => Object.assign(new Node(tag), { hidden: true });
        const page = { 'app-access-card': el('section'), 'app-access-text': el('p'), 'app-access-retry': el('button'), 'app-access-open': el('a') };
        const tab3 = new Node('button');
        tab3.setAttribute('onclick', "showSection('approvals',this)");
        let act = null, go = null;
        const asked3 = [];
        const box = {
            document: { getElementById: (id) => page[id] || null, createElement: (t) => new Node(t), querySelectorAll: () => [tab3] },
            console, Date, Number, String, Math, JSON, Promise, Object, Array, Set, Map, URLSearchParams,
            localStorage: { getItem: (k) => (k === 'openvibe_active_account' ? act : null) },
            myPageAccount: null,
            isAnonSession: () => false,
            getAuthToken: () => 'tok-cookie',
            getActiveAccount: () => (act ? { id: act } : null),
            apiFetch: (url, opts) => { asked3.push([url, opts && opts.token]); return new Promise((res) => { go = () => res({ account_id: '1', total: 2, counts: { grants: 2 }, oldest_days: 0 }); }); },
            toast: () => {},
        };
        vm.runInNewContext(fs.readFileSync(path.join(PUB, 'js', 'my', 'approvals.js'), 'utf8'), box);
        const first = box.refreshAppAccess();                                  // boot.js
        act = '1';                                                              // _bootstrapFromCookie fills in the list
        box.myPageAccount = { active: '1', token: 'tok-cookie', userId: '1' };  // loadUser has the header
        if (typeof box.appAccessPageReady === 'function') box.appAccessPageReady();
        await new Promise((res) => setImmediate(res));
        if (go) go();
        await first;
        await new Promise((res) => setImmediate(res));
        assert.strictEqual(page['app-access-card'].hidden, false, 'the owner\'s count is shown, not dropped');
        assert.strictEqual(page['app-access-text'].textContent, '2 app access requests wait for your decision in your projects.');
        assert.strictEqual(asked3.length, 1, 'read once, for the header\'s account');
        assert.deepStrictEqual(asked3[0], ['/admin/review/count?only=grants', 'tok-cookie']);
    }

    // ── A renewed session is the same account (the page's own apiFetch and getAuthToken from my/core.js) ──
    // requireAuth renews a token that is due (X-OV-Token), on this read too, and apiFetch stores the new one: the answer
    // is still this account's, and a later failure is said on its card, not hidden behind the last number.
    {
        const core = fs.readFileSync(path.join(PUB, 'js', 'my', 'core.js'), 'utf8');
        const fnSource = (name) => { const s = core.search(new RegExp(`^(async )?function ${name}\\(`, 'm')); assert.ok(s >= 0, `${name} in core.js`); return core.slice(s, core.indexOf('\n}\n', s) + 3); };
        const kept = new Map([['openvibe_accounts', JSON.stringify([{ id: 1, token: 'tok-1' }, { id: 2, token: 'tok-2' }])], ['openvibe_active_account', '1'], ['ov_token', 'tok-1']]);
        const localStorage = { getItem: (k) => (kept.has(k) ? kept.get(k) : null), setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) };
        const el = (tag) => Object.assign(new Node(tag), { hidden: true });
        const page = { 'app-access-card': el('section'), 'app-access-text': el('p'), 'app-access-retry': el('button'), 'app-access-open': el('a') };
        const tab2 = new Node('button');
        tab2.setAttribute('onclick', "showSection('approvals',this)");
        let reply = null;
        const sent = [];
        const ctx = vm.createContext({
            API: 'https://openvibe.network', API_CREDENTIALS: 'omit', localStorage, location: { protocol: 'https:' },
            document: { cookie: '', getElementById: (id) => page[id] || null, createElement: (t) => new Node(t), querySelectorAll: () => [tab2] },
            AbortController, Date, Math, Number, String, Object, Error, Promise, JSON, Array, Set, Map, URLSearchParams, console,
            myPageAccount: { active: '1', token: 'tok-1', userId: '1' },
            setTimeout: () => 0, clearTimeout: () => {},
            fetch: async (url, opts) => { sent.push(opts.headers.Authorization); const a = reply(); return { ok: a.status < 300, status: a.status, statusText: '', headers: { get: (k) => (a.headers || {})[k] || null }, json: async () => a.body || {} }; },
        });
        vm.runInContext(['const RETRY_WAIT_MAX_MS = (' + (core.match(/^const RETRY_WAIT_MAX_MS = (.*);$/m) || [])[1] + ');',
            ...['getStoredAccounts', 'getActiveAccount', 'isAnonSession', '_getCookieToken', 'getAuthToken', 'retryWaitMs', 'fetchWithTimeout', 'apiFetch'].map(fnSource)].join('\n'), ctx);
        vm.runInContext(fs.readFileSync(path.join(PUB, 'js', 'my', 'approvals.js'), 'utf8'), ctx);
        const tabNumber = () => { const b = tab2.children.find((c) => c.className === 'tab-badge'); return b ? b.textContent : null; };
        reply = () => ({ status: 200, body: { account_id: '1', total: 2, counts: { grants: 2 }, oldest_days: 1 }, headers: { 'X-OV-Token': 'tok-1b' } });
        await vm.runInContext('refreshAppAccess()', ctx);
        assert.strictEqual(sent[0], 'Bearer tok-1');
        assert.strictEqual(kept.get('ov_token'), 'tok-1b', 'the page keeps the renewed token');
        assert.strictEqual(page['app-access-card'].hidden, false, 'the answer to a read that renewed the session is shown');
        assert.strictEqual(page['app-access-text'].textContent, '2 app access requests wait for your decision in your projects. The oldest has waited 1 day.');
        assert.strictEqual(tabNumber(), '2');
        // Another read renews the session meanwhile, then this one fails (Retry-After beyond the wait: no second try).
        kept.set('ov_token', 'tok-1c');
        reply = () => ({ status: 503, body: { error: 'unavailable' }, headers: { 'Retry-After': '30' } });
        await vm.runInContext('refreshAppAccess()', ctx);
        assert.strictEqual(sent[1], 'Bearer tok-1c');
        assert.strictEqual(page['app-access-text'].textContent, 'App access requests could not be checked just now.', 'the failure is said, not the last number kept as if read');
        assert.strictEqual(page['app-access-retry'].hidden, false, 'with Try again');
        assert.strictEqual(tabNumber(), '2', 'the tab keeps its last number');
        // Another account becomes active (another tab): nothing is read with its token, and account 1's number goes.
        kept.set('openvibe_active_account', '2'); kept.set('ov_token', 'tok-2');
        await vm.runInContext('refreshAppAccess()', ctx);
        assert.strictEqual(sent.length, 2, 'no read as account 2 on account 1\'s page');
        assert.ok(/switched accounts in another tab/.test(page['app-access-text'].textContent), 'the card says the account changed');
        assert.strictEqual(page['app-access-open'].hidden, true, 'and offers no link to a queue');
        assert.strictEqual(tabNumber(), null, 'nor its number on the tab');
    }

    // ── The admin panel's Review queue tab names the app access requests ──
    const boot = fs.readFileSync(path.join(PUB, 'js', 'admin', 'boot.js'), 'utf8');
    const start = boot.indexOf('async function loadReviewCount()');
    const fn = boot.slice(start, boot.indexOf('\nasync function init()', start));
    assert.ok(start > 0 && fn.length > 100);
    const pill = new Node('span');
    pill.classList = { toggle: () => {} };
    const admin = { document: { getElementById: (id) => (id === 'review-count' ? pill : null) }, Number, String, Math, api: null };
    vm.runInNewContext(fn, admin);
    admin.api = async () => ({ total: 5, counts: { wiki: 3, grants: 2 }, oldest_days: 8 });
    await admin.loadReviewCount();
    assert.strictEqual(pill.textContent, '5');
    assert.strictEqual(pill.getAttribute('aria-label'), '5 waiting for review (2 app access requests), the oldest for 8 days');
    admin.api = async () => ({ total: 1, counts: { grants: 1 }, oldest_days: 0 });
    await admin.loadReviewCount();
    assert.strictEqual(pill.getAttribute('aria-label'), '1 waiting for review (an app access request)');
    admin.api = async () => ({ total: 4, counts: { wiki: 4 }, oldest_days: 2 });
    await admin.loadReviewCount();
    assert.strictEqual(pill.getAttribute('aria-label'), '4 waiting for review, the oldest for 2 days', 'no app access requests: the label as before');

    console.log('review-queue-grants-account: ok');
})().catch((err) => { console.error(err); process.exit(1); });
