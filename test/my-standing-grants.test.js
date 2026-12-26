'use strict';
// Plan 378, review account approvals before acting: the Approvals tab on /my lists what may run without asking, from
// both places that keep it (an agent's standing rules, GET /api/v1/confirmations/rules; Connect's recipes, GET
// /api/v1/connect/rules), each with the host and the operation it covers, and Revoke takes it back where it lives.
// Server: only the owner sees and revokes their agents' rules; a lapsed rule is not listed; a revoke cancels what the
// rule approved and nobody spent; two revokes at once revoke once; the project route does the same. Connect: the app,
// its host and the action's title. Page: a failed source says so (never "nothing"); Revoke sends the account that
// loaded the list; a reply after an account switch is dropped.
//   node test/my-standing-grants.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const confirmations = require('../server/developer/confirmations');
const policy = require('../server/developer/policy');
const connectApprovals = require('../server/connect/approvals');
const { createConnectRoutes } = require('../server/connect/routes');

const APPROVALS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'approvals.js'), 'utf8');

class Node {
    constructor(tag) { this.tagName = String(tag).toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.listeners = {}; this._text = ''; this.parent = null; this.disabled = false; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    removeAttribute(k) { delete this.attrs[k]; }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) { const n = typeof k === 'string' || k == null ? Object.assign(new Node('#text'), { _text: String(k) }) : k; n.parent = this; this.children.push(n); } }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({ preventDefault() {} })); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
    byClass(cls) { return this.all((c) => c.className.split(/\s+/).includes(cls)); }
}
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role) VALUES
        (40, 'gowner', 'x', 'user'), (41, 'gstranger', 'x', 'user'), (42, 'gstaff', 'x', 'admin')`).run();
    const S = {};
    for (const [id, name] of [[40, 'owner'], [41, 'stranger'], [42, 'staff']]) S[name] = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));

    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h' }, developer: { sandboxAllowance: 'media.object.read', agentHostServices: 'actor' } };
    app.locals.privateKey = keys.privateKey;
    app.locals.publicKey = keys.publicKey;
    app.use(express.json());
    app.use('/api/v1/projects', require('../server/developer/routes').router());
    app.use('/api/v1/confirmations', confirmations.router());
    let connectUser = { id: 40, subject_id: S.owner };
    app.use('/api/v1/connect', createConnectRoutes({ db, config: {}, requireAuth: (req, _res, next) => { req.user = connectUser; next(); } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const T = { owner: 40, stranger: 41, staff: 42 };
    for (const k of Object.keys(T)) T[k] = jwt.sign({ sub: T[k], id: T[k] }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    const call = async (who, method, p, body) => {
        const r = await fetch(base + p, { method, headers: { ...(who ? { authorization: `Bearer ${T[who]}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        return { status: r.status, body: text ? JSON.parse(text) : null };
    };
    const ok = (r, status = 200) => { assert.strictEqual(r.status, status, JSON.stringify(r.body)); return r.body; };
    const D = crypto.createHash('sha256').update('DELETE /v1/objects/obj_1').digest('hex');
    const ask = (agentId) => confirmations.create(db, { agentId, capability: 'media.object.delete', audience: 'openvibe.media', summary: 'Delete a photo',
        resources: [], requestDigest: D });
    const spend = (c) => confirmations.consume(db, { id: c.id, audience: 'openvibe.media', requestDigest: D });

    try {
        // A project whose production app "Photo Desk" hosts an agent with media.object.delete (confirm).
        const P = ok(await call('owner', 'POST', '/api/v1/projects', { name: 'Grants' }), 201).id;
        ok(await call('staff', 'PUT', `/api/v1/projects/${P}/environment-policy`, { environment_policy: 'sandbox+production' }));
        ok(await call('staff', 'PUT', `/api/v1/projects/${P}/allowance`, { capabilities: ['media.object.delete'] }));
        const PR = ok(await call('owner', 'POST', `/api/v1/projects/${P}/apps`, { name: 'Photo Desk', environment: 'production' }), 201).id;
        ok(await call('owner', 'POST', `/api/v1/projects/${P}/apps/${PR}/grants`, { capability: 'media.object.delete' }), 201);
        const agent = ok(await call('owner', 'POST', `/api/v1/projects/${P}/agents`, { name: 'Tidy bot', host: { type: 'app', id: PR } }), 201).id;
        ok(await call('owner', 'PUT', `/api/v1/projects/${P}/agents/${agent}/grants/media.object.delete`, {}));

        // ── The owner's list: host and operation by name; nobody else's ──
        assert.deepStrictEqual(ok(await call('owner', 'GET', '/api/v1/confirmations/rules')).rules, [], 'no rule yet');
        const first = await ask(agent);
        const until = new Date(Date.now() + 3 * 86400e3).toISOString();
        const untilRule = ok(await call('owner', 'POST', `/api/v1/confirmations/${first.id}/approve`, { standing_rule: 'until', until })).rule;
        let rules = ok(await call('owner', 'GET', '/api/v1/confirmations/rules')).rules;
        assert.strictEqual(rules.length, 1);
        assert.deepStrictEqual([rules[0].id, rules[0].capability, rules[0].rule, rules[0].until_at, rules[0].agent, rules[0].host],
            [untilRule.id, 'media.object.delete', 'until', until, { id: agent, name: 'Tidy bot' }, { type: 'app', id: PR, name: 'Photo Desk' }], 'the host and operation it covers');
        assert.ok(!('session_id' in rules[0]) && !('source' in rules[0]), 'Network-local fields stay out');
        assert.deepStrictEqual(ok(await call('stranger', 'GET', '/api/v1/confirmations/rules')).rules, [], "a stranger sees no one else's rules");
        assert.strictEqual((await call(null, 'GET', '/api/v1/confirmations/rules')).status, 401);

        // ── A lapsed rule (the clock past until_at) is not listed: it approves nothing ──
        await db.prepare('UPDATE dev_standing_rules SET until_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), untilRule.id);
        assert.deepStrictEqual(ok(await call('owner', 'GET', '/api/v1/confirmations/rules')).rules, [], 'a lapsed rule is not shown as live');
        assert.strictEqual((await ask(agent)).state, 'pending', 'and indeed approves nothing');

        // ── Revoke: only the owner; it cancels what the rule approved and nobody spent ──
        const second = await ask(agent);
        const always = ok(await call('owner', 'POST', `/api/v1/confirmations/${second.id}/approve`, { standing_rule: 'always' })).rule;
        const byRule = await ask(agent);
        assert.strictEqual(byRule.state, 'approved', 'the rule approved it at once');
        assert.strictEqual(ok(await call('stranger', 'DELETE', `/api/v1/confirmations/rules/${always.id}`), 404).code, 'rule.not_found', "someone else's rule is 404");
        assert.strictEqual(ok(await call('owner', 'DELETE', '/api/v1/confirmations/rules/abc'), 404).code, 'rule.not_found');
        assert.strictEqual((await db.prepare('SELECT revoked_at FROM dev_standing_rules WHERE id = ?').get(always.id)).revoked_at, null, 'the refused revoke changed nothing');
        // Two taps at once: both answer, one revocation, one cancellation.
        const [r1, r2] = await Promise.all([call('owner', 'DELETE', `/api/v1/confirmations/rules/${always.id}`), call('owner', 'DELETE', `/api/v1/confirmations/rules/${always.id}`)]);
        for (const r of [r1, r2]) { ok(r); assert.ok(r.body.rule.revoked_at); assert.strictEqual(r.body.rule.host.name, 'Photo Desk'); }
        assert.strictEqual(Number((await db.prepare("SELECT count(*) AS n FROM dev_audit WHERE action = 'agent.rule_revoked' AND target = ?").get(`agent:${agent}`)).n), 1, 'revoked once');
        const cancelled = await db.prepare('SELECT state, cancel_reason FROM dev_confirmations WHERE id = ?').get(byRule.id);
        assert.deepStrictEqual([cancelled.state, cancelled.cancel_reason], ['cancelled', 'grant_revoked'], 'the approval the rule issued is taken back');
        assert.strictEqual(Number((await db.prepare("SELECT count(*) AS n FROM dev_audit WHERE action = 'confirmation.cancelled' AND target = ?").get(`confirmation:${byRule.id}`)).n), 1, 'cancelled once');
        await assert.rejects(spend(byRule), (e) => e.status === 409, 'and cannot be spent');
        assert.strictEqual((await ask(agent)).state, 'pending', 'the next request asks again');
        assert.deepStrictEqual(ok(await call('owner', 'GET', '/api/v1/confirmations/rules')).rules, []);

        // ── The twin path: the project's revoke takes back the rule's unspent approval too ──
        const third = await ask(agent);
        const again = ok(await call('owner', 'POST', `/api/v1/confirmations/${third.id}/approve`, { standing_rule: 'always' })).rule;
        const byRule2 = await ask(agent);
        assert.strictEqual(byRule2.state, 'approved');
        ok(await call('owner', 'DELETE', `/api/v1/projects/${P}/agents/${agent}/rules/${again.id}`));
        assert.strictEqual((await db.prepare('SELECT state FROM dev_confirmations WHERE id = ?').get(byRule2.id)).state, 'cancelled', 'the project route cancels it as well');

        // ── A rule revoked while its approval stayed approved (the previous release's revoke, or a create that raced the
        // revoke) lets nothing run: consume refuses it, and a revoke again cancels what is left ──
        const fourth = await ask(agent);
        const leaky = ok(await call('owner', 'POST', `/api/v1/confirmations/${fourth.id}/approve`, { standing_rule: 'always' })).rule;
        const [left1, left2] = [await ask(agent), await ask(agent)];
        assert.deepStrictEqual([left1.state, left2.state], ['approved', 'approved']);
        await db.prepare("UPDATE dev_standing_rules SET revoked_at = ?, revoked_by = 'old release' WHERE id = ?").run(new Date().toISOString(), leaky.id);
        await assert.rejects(spend(left1), (e) => e.status === 409 && e.code === 'confirmation.cancelled', 'an approval of a revoked rule is not spent');
        assert.strictEqual((await db.prepare('SELECT used_at FROM dev_confirmations WHERE id = ?').get(left1.id)).used_at, null);
        // With NETWORK_CONFIRMATION_RESUME on, the same request asked again is not handed that dead approval back: it is a
        // new ask the owner sees (the revoked rule approves nothing), not an "approved" consume then refuses. The owner's
        // own approvals of the same request (no rule_id) stay spendable and its pending asks live, and either would resume,
        // so they are spent and cancelled first: what is left to resume is only what the revoked rule approved.
        for (const c of [first, second, third, fourth]) await spend(c);
        for (const c of await db.prepare("SELECT id FROM dev_confirmations WHERE agent_id = ? AND state = 'pending'").all(agent)) {
            await confirmations.cancel(db, { id: c.id, audience: 'openvibe.media' });
        }
        const asked = await confirmations.createOrResume(db, { agentId: agent, capability: 'media.object.delete', audience: 'openvibe.media', summary: 'Delete a photo',
            resources: [], requestDigest: D }, { settings: { ...policy.settings(app.locals.config), confirmationResume: true } });
        assert.deepStrictEqual([asked.resumed, asked.confirmation.state], [false, 'pending'], 'an approval of a revoked rule is not resumed');
        assert.ok(![left1.id, left2.id].includes(asked.confirmation.id));
        await confirmations.cancel(db, { id: asked.confirmation.id, audience: 'openvibe.media' });
        ok(await call('owner', 'DELETE', `/api/v1/confirmations/rules/${leaky.id}`));
        assert.deepStrictEqual(Object.values(await db.prepare('SELECT state, cancel_reason FROM dev_confirmations WHERE id = ?').get(left2.id)), ['cancelled', 'grant_revoked'],
            'a revoke of a rule revoked before cancels what it left approved');

        // ── Both revokes lock the agent row before the rule, as create and consume do, so a create that races them waits
        // and its approval is seen and cancelled (PGlite runs transactions one at a time; the order is what PostgreSQL needs) ──
        const locks = [];
        const prepare = db.prepare;
        db.prepare = function (sql) { const m = /FROM (\w+) .*FOR UPDATE/s.exec(sql); if (m) locks.push(m[1]); return prepare.apply(this, arguments); };
        try {
            for (const via of ['owner', 'project']) {
                const c = await ask(agent);
                const rr = ok(await call('owner', 'POST', `/api/v1/confirmations/${c.id}/approve`, { standing_rule: 'always' })).rule;
                locks.length = 0;
                ok(await call('owner', 'DELETE', via === 'owner' ? `/api/v1/confirmations/rules/${rr.id}` : `/api/v1/projects/${P}/agents/${agent}/rules/${rr.id}`));
                assert.deepStrictEqual(locks, ['dev_agents', 'dev_standing_rules'], `the ${via} revoke locks the agent first`);
            }
        } finally { db.prepare = prepare; }

        // ── Connect: the app, its host and the action by its title; revoked with on: false ──
        await connectApprovals.setRule(db, S.owner, 'github', 'github.issue.create', true);
        await connectApprovals.setRule(db, S.owner, 'design', 'design.delete_vector', true);
        await connectApprovals.setRule(db, S.owner, 'gone', 'gone.thing', true);
        await connectApprovals.setRule(db, S.stranger, 'github', 'github.issue.comment', true);
        const cr = ok(await call(null, 'GET', '/api/v1/connect/rules')).rules;
        const by = Object.fromEntries(cr.map((r) => [r.app, r]));
        assert.deepStrictEqual(Object.keys(by).sort(), ['design', 'github', 'gone'], "only the person's own");
        assert.deepStrictEqual([by.github.app_name, by.github.host, by.github.action_title, by.github.risk], ['GitHub', 'api.github.com', 'Create an issue', 'write']);
        assert.deepStrictEqual([by.design.app_name, by.design.host], ['OpenVibe Design', null], 'a first-party app by its name, no host made up');
        assert.deepStrictEqual([by.gone.app_name, by.gone.action_title], ['gone', null], 'an app no longer in the catalogue is still listed, to be revoked');
        ok(await call(null, 'PUT', '/api/v1/connect/rules', { app: 'github', action: 'github.issue.create', on: false }));
        assert.deepStrictEqual(ok(await call(null, 'GET', '/api/v1/connect/rules')).rules.map((r) => r.app).sort(), ['design', 'gone']);
        connectUser = { id: 41, subject_id: S.stranger };
        assert.deepStrictEqual(ok(await call(null, 'GET', '/api/v1/connect/rules')).rules.map((r) => r.action), ['github.issue.comment']);
    } finally {
        server.close();
    }

    // ── The page: one list from both sources, a failure said, Revoke on the account that loaded it ──
    const list = new Node('div');
    const toasts = [];
    const calls = [];
    let token = 'tok-A';
    const replies = {};
    const box = {
        document: { getElementById: (id) => ({ 'grants-list': list }[id] || null), createElement: (t) => new Node(t), querySelectorAll: () => [] },
        console, Date, Number, String, Map, Set, Math, JSON, Promise, Object, Array,
        isAnonSession: () => false,
        getAuthToken: () => token,
        toast: (msg, kind) => toasts.push([msg, kind]),
        apiFetch: (url, opts = {}) => { calls.push([url, opts.method || 'GET', opts.token, opts.body]); return replies[`${opts.method || 'GET'} ${url.split('/').slice(0, 5).join('/')}`](url, opts); },
    };
    vm.createContext(box);
    vm.runInContext(APPROVALS, box);
    const agentRule = { id: 7, capability: 'media.object.delete', rule: 'always', until_at: null, agent: { id: 'agt_x', name: 'Tidy bot' }, host: { type: 'app', id: 'app_x', name: 'Photo Desk' } };
    replies['GET /api/v1/confirmations/rules'] = async () => ({ rules: [agentRule] });
    replies['GET /api/v1/connect/rules'] = async () => { throw Object.assign(new Error('offline'), { status: 0 }); };
    await box.loadStandingGrants();
    let rows = list.byClass('grant');
    assert.strictEqual(rows.length, 1);
    assert.match(rows[0].textContent, /Tidy bot/);
    assert.match(rows[0].textContent, /on Photo Desk/, 'the host it covers');
    assert.strictEqual(rows[0].byClass('approval-cap')[0].textContent, 'media.object.delete', 'the operation it covers');
    assert.doesNotMatch(list.textContent, /agt_x|app_x/, 'no raw ids on the page');
    assert.match(list.textContent, /Could not load what your apps may do without asking/, 'a failed source says so');
    assert.doesNotMatch(list.textContent, /Nothing runs without asking/, 'and is never read as nothing allowed');
    assert.ok(calls.every(([, , t]) => t === 'tok-A'), 'the reads carry the account that loads');

    // Both load and are empty: say so plainly.
    replies['GET /api/v1/confirmations/rules'] = async () => ({ rules: [] });
    replies['GET /api/v1/connect/rules'] = async () => ({ rules: [] });
    await box.loadStandingGrants();
    assert.match(list.textContent, /Nothing runs without asking/);

    // Connect rows: app, host, action title; Revoke is PUT on: false.
    replies['GET /api/v1/confirmations/rules'] = async () => ({ rules: [agentRule] });
    replies['GET /api/v1/connect/rules'] = async () => ({ rules: [{ app: 'github', action: 'github.issue.create', app_name: 'GitHub', host: 'api.github.com', action_title: 'Create an issue' }] });
    await box.loadStandingGrants();
    rows = list.byClass('grant');
    assert.strictEqual(rows.length, 2);
    assert.match(rows[1].textContent, /Create an issue/);
    assert.match(rows[1].textContent, /in GitHub \(api\.github\.com\)/);

    // An account switch while the list loads: the late reply is dropped.
    let release;
    replies['GET /api/v1/confirmations/rules'] = () => new Promise((r) => { release = () => r({ rules: [{ ...agentRule, agent: { id: 'agt_b', name: 'Other account bot' } }] }); });
    const late = box.loadStandingGrants();
    token = 'tok-B';
    release();
    await late;
    assert.doesNotMatch(list.textContent, /Other account bot/, "another account's grants are never drawn");
    token = 'tok-A';
    replies['GET /api/v1/confirmations/rules'] = async () => ({ rules: [agentRule] });
    await box.loadStandingGrants();

    // Revoke: the button is off at once, the DELETE carries the loading account even after a switch, the row goes.
    calls.length = 0;
    let finish;
    replies['DELETE /api/v1/confirmations/rules'] = () => new Promise((r) => { finish = r; });
    const btn = list.byClass('grant')[0].all((c) => c.tagName === 'BUTTON')[0];
    assert.strictEqual(btn.textContent, 'Revoke');
    assert.strictEqual(btn.getAttribute('aria-label'), 'Revoke: Tidy bot on Photo Desk', 'named for what it revokes');
    btn.click();
    assert.ok(btn.disabled, 'a second tap sends nothing');
    token = 'tok-B';
    finish({ rule: { ...agentRule, revoked_at: new Date().toISOString() } });
    await tick();
    assert.deepStrictEqual(calls[0].slice(0, 3), ['/api/v1/confirmations/rules/7', 'DELETE', 'tok-A'], 'revoked on the account that showed it');
    assert.deepStrictEqual(toasts.at(-1), ['Revoked: it asks you again next time', 'success']);
    token = 'tok-A';
    replies['GET /api/v1/confirmations/rules'] = async () => ({ rules: [] });
    await box.loadStandingGrants();
    calls.length = 0;
    replies['PUT /api/v1/connect/rules'] = async () => ({ rules: [] });
    list.byClass('grant')[0].all((c) => c.tagName === 'BUTTON')[0].click();
    await tick();
    assert.deepStrictEqual([calls[0][0], calls[0][1], JSON.parse(calls[0][3])], ['/api/v1/connect/rules', 'PUT', { app: 'github', action: 'github.issue.create', on: false }]);

    // A revoke that fails leaves the row and its button; one already gone (404) reloads.
    replies['GET /api/v1/connect/rules'] = async () => ({ rules: [{ app: 'github', action: 'github.issue.create', app_name: 'GitHub', host: 'api.github.com', action_title: 'Create an issue' }] });
    await box.loadStandingGrants();
    replies['PUT /api/v1/connect/rules'] = async () => { throw Object.assign(new Error('Server error'), { status: 500 }); };
    const b2 = list.byClass('grant')[0].all((c) => c.tagName === 'BUTTON')[0];
    b2.click();
    await tick();
    assert.ok(!b2.disabled && list.byClass('grant').length === 1, 'a failed revoke keeps the row, ready to try again');
    assert.deepStrictEqual(toasts.at(-1), ['Could not revoke: Server error', 'error']);

    console.log('my standing grants: host and operation per grant from both sources, owner-only revoke that takes back unspent approvals, once; failures said, account kept');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
