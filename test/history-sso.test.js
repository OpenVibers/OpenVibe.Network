'use strict';
// Cross-site history API and the sign-in-everywhere target list.
//   node test/history-sso.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createHistoryRoutes, allowedUrl, serviceFromUrl } = require('../server/history/routes');
const { ssoTargets, safeNext } = require('../server/auth/sso-targets');

// ── pure helpers ─────────────────────────────────────────────
(async () => {
assert.strictEqual(allowedUrl('https://json.openvibe.tools/?x=1&token=abc#frag'), 'https://json.openvibe.tools/?x=1', 'tokens + fragments stripped');
assert.strictEqual(allowedUrl('https://evil.example.com/'), null, 'off-network URLs are dropped');
assert.strictEqual(allowedUrl('javascript:alert(1)'), null);
assert.deepStrictEqual(serviceFromUrl('https://pastes.openvibe.tools/p/x'), { service: 'tools', sub: 'pastes' });
assert.deepStrictEqual(serviceFromUrl('https://openvibe.live/@someone'), { service: 'live', sub: null });
assert.deepStrictEqual(serviceFromUrl('https://openvibe.space/s/general'), { service: 'space', sub: null });
assert.deepStrictEqual(serviceFromUrl('https://ingest.openre.stream/'), { service: 'openre', sub: 'ingest' });

const t = ssoTargets({});
assert.ok(t.find(x => x.id === 'live') && t.find(x => x.id === 'tools') && t.find(x => x.id === 'community') && t.find(x => x.id === 'space'), 'default targets');
assert.strictEqual(t.find(x => x.id === 'space').login, 'https://openvibe.space/auth/login?silent=1&next={next}');
assert.ok(t.every(x => x.login.includes('{next}')), 'every login hop carries the continuation');
// My acknowledges its own completion; a silent hop that preserves an existing account does not claim to switch it.
assert.deepStrictEqual(t.find(x => x.id === 'my'), { id: 'my', name: 'OpenVibe.My', origin: 'https://openvibe.my', login: 'https://openvibe.my/sso/fanout-hop?action=login&next={next}', logout: 'https://openvibe.my/sso/fanout-hop?action=logout&next={next}' });
assert.strictEqual(safeNext('https://openvibe.my/security'), 'https://openvibe.my/security', 'the chain may end on the hub');
assert.deepStrictEqual(ssoTargets({ OV_SSO_TARGETS_DISABLED: 'games, community' }).map(x => x.id), ['live', 'tools', 'space', 'my'], 'disabled targets are dropped');
assert.strictEqual(safeNext('https://openvibe.space/s/general'), 'https://openvibe.space/s/general');
assert.strictEqual(safeNext('https://openvibe.live/@x?y=1'), 'https://openvibe.live/@x?y=1');
assert.strictEqual(safeNext('https://phish.example/'), '/', 'foreign hosts fall back to /');
assert.strictEqual(safeNext('//evil'), '/');
assert.strictEqual(safeNext('/my#linked'), '/my#linked');

// ── API against the process database ─────────────────────────
const db = getDb();
await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'alex', 'x'), (2, 'other', 'x')").run();
const users = { a: { id: 1, username: 'alex' }, b: { id: 2, username: 'other' }, anon: { id: 3, username: 'anon', is_anon: true } };
const requireAuth = (req, res, next) => { const u = users[req.headers['x-user']]; if (!u) return res.status(401).json({ error: 'no' }); req.user = u; next(); };
// The routes run on a handle whose statements can carry a one-shot hook: a test lands a settings change between two of
// the route's own statements (the person pausing while an agent read is running), in order, with no timers.
let hook = null;
const hooked = new Proxy(db, { get(target, prop) {
    if (prop !== 'prepare') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
    return (sql) => {
        const st = target.prepare(sql);
        const fire = async () => { if (hook && hook.match.test(sql)) { const h = hook; hook = null; await h.fn(); } };
        return { get: async (...a) => { await fire(); return st.get(...a); }, all: async (...a) => { await fire(); return st.all(...a); }, run: async (...a) => { await fire(); return st.run(...a); } };
    };
} });
const app = express();
app.use(express.json());
app.use('/api/history', await createHistoryRoutes(hooked, requireAuth));
app.use('/api/v1/history', await createHistoryRoutes(hooked, requireAuth));
const server = http.createServer(app);

(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, path, user, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) }, body: body ? JSON.stringify(body) : undefined }).then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }));

    let r = await call('POST', '/api/history', 'a', { type: 'tool', title: 'JSON Formatter', url: 'https://json.openvibe.tools/', icon: 'fa-code' });
    assert.strictEqual(r.status, 201);
    r = await call('POST', '/api/history', 'a', { type: 'tool', title: 'JSON Formatter (again)', url: 'https://json.openvibe.tools/' });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.merged, true, 'same URL within the window merges');
    r = await call('POST', '/api/history', 'a', { type: 'stream', title: 'goosely live', url: 'https://openvibe.live/@goosely' });
    assert.strictEqual(r.status, 201);
    r = await call('POST', '/api/history', 'a', { type: 'page', title: 'nope', url: 'https://evil.example/' });
    assert.strictEqual(r.status, 400, 'off-network URL rejected');
    r = await call('POST', '/api/history', 'anon', { type: 'page', title: 'x', url: 'https://openvibe.live/' });
    assert.strictEqual(r.status, 403, 'anonymous sessions keep no history');
    r = await call('POST', '/api/v1/history', 'a', { type: 'video', title: 'private title', url: 'https://openvibe.media/v/private', private: true });
    assert.strictEqual(r.body.skipped, 'private_or_mature', 'private pages never enter history');
    r = await call('POST', '/api/history', null, { type: 'page', title: 'x', url: 'https://openvibe.live/' });
    assert.strictEqual(r.status, 401);

    r = await call('GET', '/api/history?limit=10', 'a');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.total, 2);
    assert.strictEqual(r.body.items[0].title, 'goosely live', 'newest first');
    assert.strictEqual(r.body.items[1].hits, 2, 'merged entry counted twice');
    assert.strictEqual(r.body.items[1].service_label, 'json.Tools');
    assert.deepStrictEqual(r.body.services.map(s => s.service).sort(), ['live', 'tools']);
    r = await call('GET', '/api/history?service=live', 'a');
    assert.strictEqual(r.body.items.length, 1);
    r = await call('GET', '/api/history?q=json', 'a');
    assert.strictEqual(r.body.items.length, 1);
    r = await call('GET', '/api/history', 'b');
    assert.strictEqual(r.body.total, 0, 'other accounts see nothing');
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(r.status, 403, 'agents are denied until the person opts in');
    r = await call('GET', '/api/v1/history', 'a');
    assert.strictEqual(r.body.agents_last_read, null, 'a refused read leaves no mark: nothing was read');
    r = await call('PUT', '/api/v1/history/settings', 'a', { agents_allowed: true });
    assert.strictEqual(r.body.agents_allowed, true);
    assert.strictEqual(r.body.keep_history, true, 'changing agent access leaves personal history on');
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(r.body.items.length, 2, 'the opt-in agent read returns only the owner history');
    r = await call('GET', '/api/v1/history', 'a');
    assert.strictEqual(r.body.agents_last_read.items, 2, 'the person can review how many items the agent read');
    assert.strictEqual(r.body.agents_last_read.reads, 1, 'and how many reads in all');
    assert.match(r.body.agents_last_read.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, 'and when, as UTC');
    r = await call('GET', '/api/v1/history', 'b');
    assert.strictEqual(r.body.agents_last_read, null, 'another account sees no agent read of its own');
    r = await call('GET', '/api/v1/history?q=formatter', 'a');
    assert.strictEqual(r.body.items.length, 1, 'search matches titles');
    assert.ok(r.body.next_cursor === null || typeof r.body.next_cursor === 'string');
    r = await call('GET', '/api/v1/history?limit=1', 'a');
    assert.ok(r.body.next_cursor, 'a full page supplies a cursor');
    const firstId = r.body.items[0].id;
    r = await call('GET', `/api/v1/history?limit=1&cursor=${encodeURIComponent(r.body.next_cursor)}`, 'a');
    assert.notStrictEqual(r.body.items[0].id, firstId, 'cursor continues the newest-first timeline');
    assert.strictEqual(r.body.total, 2, 'the total is independent of the cursor position');
    r = await call('GET', '/api/v1/history/summary?period=week', 'a');
    assert.strictEqual(r.body.period, 'week');
    assert.ok(r.body.text.includes('goosely live') && !r.body.text.includes('openvibe.live'), 'summary uses titles and kinds, never page addresses');
    r = await call('GET', '/api/v1/history', null);
    assert.strictEqual(r.status, 401, 'signed-out reads are unauthorized');

    // pause → nothing recorded
    r = await call('PUT', '/api/history/settings', 'a', { paused: true });
    assert.strictEqual(r.body.paused, true);
    r = await call('POST', '/api/history', 'a', { type: 'page', title: 'paused', url: 'https://openvibe.games/' });
    assert.strictEqual(r.body.paused, true);
    r = await call('GET', '/api/history', 'a'); assert.strictEqual(r.body.total, 2); assert.strictEqual(r.body.paused, true);
    const id = r.body.items[0].id;
    r = await call('GET', '/api/v1/history/agents/recent', 'b'); assert.strictEqual(r.status, 403, 'a different person without opt-in receives no rows');
    // Plan 372: paused history never reaches an agent, even with the opt-in still on.
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(r.status, 403, 'a paused history is not read by agents');
    assert.strictEqual(r.body.error, 'paused');
    assert.ok(!r.body.items, 'no rows ride along with the refusal');
    r = await call('GET', '/api/v1/history', 'a');
    assert.strictEqual(r.body.agents_last_read.reads, 1, 'a refused read is not counted as a read');
    await call('PUT', '/api/history/settings', 'a', { paused: false });

    // delete one / all, ownership enforced
    r = await call('DELETE', `/api/history/${id}`, 'b'); assert.strictEqual(r.status, 404, 'cannot delete another account\'s entry');
    r = await call('DELETE', `/api/history/${id}`, 'a'); assert.strictEqual(r.status, 200);
    r = await call('GET', '/api/v1/history?q=goosely', 'a'); assert.strictEqual(r.body.items.length, 0, 'a deleted row is gone from search');
    r = await call('DELETE', '/api/history', 'a'); assert.strictEqual(r.body.deleted, 1);
    r = await call('GET', '/api/history', 'a'); assert.strictEqual(r.body.total, 0);

    // ── Searches follow the account (plan §AB.34): the menu records each one, reads them back, clears only them ──
    r = await call('POST', '/api/history', 'a', { type: 'search', title: 'lofi streams', url: 'https://search.openvibe.network/?q=lofi%20streams', service: 'search' });
    assert.strictEqual(r.status, 201, 'a search is recorded');
    r = await call('POST', '/api/history', 'a', { type: 'search', title: 'lofi streams', url: 'https://search.openvibe.network/?q=lofi%20streams' });
    assert.strictEqual(r.body.merged, true, 'the same search again bumps it');
    await call('POST', '/api/history', 'a', { type: 'tool', title: 'JSON Formatter', url: 'https://json.openvibe.tools/' });
    r = await call('GET', '/api/history?type=search&limit=8', 'a');
    assert.deepStrictEqual(r.body.items.map((x) => [x.type, x.title, x.icon, x.service_label]), [['search', 'lofi streams', 'fa-magnifying-glass', 'Search']], 'only searches, newest first');
    r = await call('GET', '/api/history?type=search', 'b');
    assert.strictEqual(r.body.total, 0, 'another account sees none of them');
    r = await call('DELETE', '/api/history/type/search', 'b');
    assert.strictEqual(r.body.deleted, 0, 'clearing one\'s own searches touches nobody else\'s');
    r = await call('DELETE', '/api/history/type/search', 'a');
    assert.strictEqual(r.body.deleted, 1, 'clear removes the searches');
    r = await call('GET', '/api/history', 'a');
    assert.deepStrictEqual(r.body.items.map((x) => x.type), ['tool'], 'and nothing else');
    r = await call('DELETE', '/api/history/type/nope', 'a');
    assert.strictEqual(r.status, 400, 'an unknown kind is refused');

    // ── Plan 372 review C1: the agent read follows the consent in force at the read, and the one-year limit ──
    const agentReads = async () => (await call('GET', '/api/v1/history', 'a')).body.agents_last_read?.reads || 0;
    r = await call('PUT', '/api/v1/history/settings', 'a', { agents_allowed: true, keep_history: true });
    assert.strictEqual(r.body.agents_allowed, true); assert.strictEqual(r.body.paused, false);
    // Retention: a row past the one-year window (not yet trimmed, since trimming runs on a write) never reaches an agent.
    const twoYearsAgo = new Date(Date.now() - 2 * 366 * 86400e3).toISOString().slice(0, 19).replace('T', ' ');
    await db.prepare("INSERT INTO user_history (user_id, service, type, title, url, created_at, updated_at) VALUES (1, 'tools', 'tool', 'kept too long', 'https://old.openvibe.tools/', ?, ?)").run(twoYearsAgo, twoYearsAgo);
    let before = await agentReads();
    r = await call('GET', '/api/v1/history/agents/recent?limit=50', 'a');
    assert.strictEqual(r.status, 200);
    assert.ok(!r.body.items.some((x) => x.title === 'kept too long'), 'a row older than a year is not sent to an agent');
    assert.deepStrictEqual(r.body.items.map((x) => x.title), ['JSON Formatter'], 'the agent gets exactly the timeline the person sees');
    let own = await call('GET', '/api/v1/history', 'a');
    assert.strictEqual(own.body.agents_last_read.items, 1, 'the recorded item count leaves the expired row out');
    assert.strictEqual(own.body.agents_last_read.reads, before + 1);
    await db.prepare("DELETE FROM user_history WHERE user_id = 1 AND title = 'kept too long'").run();
    // Current consent: a pause that lands after the opt-in check but before the rows are read sends nothing.
    before = await agentReads();
    hook = { match: /FROM user_history/, fn: () => db.prepare('UPDATE users SET history_paused = 1 WHERE id = 1').run() };
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(hook, null, 'the pause landed during the read');
    assert.strictEqual(r.status, 403, 'a pause during the read refuses it'); assert.strictEqual(r.body.error, 'paused');
    assert.ok(!r.body.items, 'and no rows ride along');
    assert.strictEqual(await agentReads(), before, 'and it is not recorded as a read');
    await call('PUT', '/api/v1/history/settings', 'a', { keep_history: true });
    // A revocation that lands after the rows were read but before the read is recorded also sends nothing.
    hook = { match: /history_agents_reads = history_agents_reads \+ 1/, fn: () => db.prepare('UPDATE users SET history_agents_allowed = 0 WHERE id = 1').run() };
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(hook, null, 'the revocation landed during the read');
    assert.strictEqual(r.status, 403, 'a revocation during the read refuses it'); assert.strictEqual(r.body.error, 'not_allowed');
    assert.ok(!r.body.items, 'and the rows already read are withheld');
    assert.strictEqual(await agentReads(), before, 'and it is not recorded as a read');
    // Revoking takes effect at once for the next read too.
    r = await call('GET', '/api/v1/history/agents/recent', 'a');
    assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed', 'a revoked opt-in refuses the next read');
    r = await call('GET', '/api/v1/history', 'a');
    assert.strictEqual(r.body.agents_allowed, false, 'and the person sees agents off');

    server.close();
    console.log('history + sso targets: all checks passed');
})().catch((err) => { console.error(err); server.close(); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
