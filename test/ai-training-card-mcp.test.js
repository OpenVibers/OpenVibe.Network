'use strict';
// "Use my public posts for AI training" off reaches every read of the person, not only /@name: the person card
// (GET /api/v1/people/:username/card, and the older GET /api/users/:id/card the shared card asks) sends X-Robots-Tag
// noai, noimageai and Content-Signal ai-train=no, and the MCP person-page tool (/mcp, both protocol eras, and a script
// on /mcp/all that reads the person) says it in the result's _meta and in the HTTP headers. A switch turned off while
// the card sat in its 30 s cache counts on the next read; a switch that cannot be read counts as off; a person who kept
// it on (every account made before the switch) gets no signal.
//   node test/ai-training-card-mcp.test.js
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
await require('../server/identity/username-policy').initializeActivation(db);

const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0AAAA';   // turns the switch off
const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0BBBB';   // turns it off while his card is cached
const CY = 'usr_01JAB2C3D4E5F6G7H8J9K0CCCC';    // never touches it: on
// Rows as the release before the switch wrote them: no AI training columns named.
await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role, public_page_bio) VALUES
    (1, 'ann', 'Ann', 'x', ?, 'user', 'Hi'), (2, 'bob', 'Bob', 'x', ?, 'user', 'Hi'), (3, 'cyd', 'Cyd', 'x', ?, 'user', 'Hi')`).run(ANN, BOB, CY);
await db.prepare("UPDATE site_settings SET value = 'true' WHERE key = 'user_card_enabled'").run();

const aiTraining = require('../server/identity/ai-training');
const { NO_TRAIN_SIGNAL } = aiTraining;
await aiTraining.setChoice(db, 1, false);

const noFetch = async () => { throw new Error('offline'); };
const profiles = require('../server/profile/public').createPublicProfiles({ db, fetchImpl: noFetch, log: { warn() {} } });
const { createUserCards } = require('../server/profile/card');
let clock = Date.now();
const cards = createUserCards({ db, profiles, fetchImpl: noFetch, now: () => clock });
// The same card over a database whose switch read fails (every other read works).
const failing = new Proxy(db, { get(t, k) {
    if (k === 'prepare') return (sql) => { if (/SELECT ai_training_opt_out FROM users/.test(sql)) throw new Error('connection lost'); return t.prepare(sql); };
    const v = t[k]; return typeof v === 'function' ? v.bind(t) : v;
} });
const failingCards = createUserCards({ db: failing, profiles, fetchImpl: noFetch, now: () => clock });

const subjects = require('../server/identity/subjects');
const callers = require('../server/connect/callers');
const { createGateway } = require('../server/connect/gateway');
const { createMcpHandler, createPersonPage } = require('../server/connect/mcp');
const { createCodeMode } = require('../server/connect/mcp-all');
const config = { secrets: { key: crypto.randomBytes(32).toString('base64') }, jwt: { issuer: 'https://openvibe.network' } };
const gateway = createGateway({ db, config, defs: [] });
const publicPage = createPersonPage({ db, profiles });

const app = express();
app.use(express.json());
app.locals.db = db; app.locals.config = {};
app.get('/api/v1/people/:username/card', cards.api);
app.get('/failing/:username/card', failingCards.api);
app.get('/api/users/:id/card', require('../server/auth/routes').cardAlias);
app.post('/mcp', createMcpHandler({ db, config, gateway, publicPage }));
app.post('/mcp/all', createMcpHandler({ db, config, gateway, publicPage, codeMode: createCodeMode({ servers: [], log: { warn() {} } }) }));
const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

const owner = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 3').get());
const { key } = await callers.createKeyCaller(db, owner, 'Agent');

const signals = (r) => ({ robots: r.headers.get('x-robots-tag'), signal: r.headers.get('content-signal') });
const OFF = { robots: 'noai, noimageai', signal: NO_TRAIN_SIGNAL };
const ON = { robots: null, signal: null };
const rpc = (path, method, params, headers = {}) => fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
});
const V = '2026-07-28';
const modern = (name, args) => rpc('/mcp', 'tools/call', { name, arguments: args, _meta: { 'io.modelcontextprotocol/protocolVersion': V, 'io.modelcontextprotocol/clientCapabilities': {} } },
    { 'mcp-protocol-version': V, 'mcp-method': 'tools/call', 'mcp-name': name, accept: 'application/json, text/event-stream' });
const META = 'openvibe.network/content-signal';

try {
    // The person card.
    let r = await fetch(base + '/api/v1/people/ann/card');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(signals(r), OFF, 'switch off: the card says no training');
    assert.strictEqual((await r.json()).username, 'ann', 'the card itself is unchanged');
    r = await fetch(base + '/api/v1/people/cyd/card');
    assert.deepStrictEqual([r.status, signals(r)], [200, ON], 'never touched (on): no signal');

    // Bob's card is built and cached while he is on; he turns it off; the cached card is served with the signal.
    r = await fetch(base + '/api/v1/people/bob/card');
    assert.deepStrictEqual(signals(r), ON);
    await aiTraining.setChoice(db, 2, false);
    clock += 1000;
    r = await fetch(base + '/api/v1/people/bob/card');
    assert.deepStrictEqual(signals(r), OFF, 'a switch turned off while the card was cached counts on the next read');
    // Two reads at once after the change both carry it.
    const both = await Promise.all([fetch(base + '/api/v1/people/bob/card'), fetch(base + '/api/v1/people/bob/card')]);
    assert.deepStrictEqual(both.map(signals), [OFF, OFF]);

    // A switch that cannot be read counts as off, even for a person who is on.
    r = await fetch(base + '/failing/cyd/card');
    assert.deepStrictEqual([r.status, signals(r)], [200, OFF], 'an unreadable switch is never "use it"');

    // The older card address the shared person card asks, by name, @name, subject and id.
    for (const k of ['ann', '%40ann', ANN, '1']) {
        r = await fetch(base + `/api/users/${k}/card`);
        assert.deepStrictEqual([r.status, signals(r)], [200, OFF], `/api/users/${k}/card says no training`);
    }
    r = await fetch(base + '/api/users/cyd/card');
    assert.deepStrictEqual([r.status, signals(r)], [200, ON]);

    // The MCP person-page tool, the handshake era.
    r = await rpc('/mcp', 'tools/call', { name: 'network.person_page.read', arguments: { handle: 'ann' } });
    let b = await r.json();
    assert.ok(!b.result.isError, JSON.stringify(b));
    assert.strictEqual(b.result.structuredContent.username, 'ann');
    assert.deepStrictEqual(b.result._meta, { 'openvibe.network/robots': 'noai, noimageai', [META]: NO_TRAIN_SIGNAL }, 'the result says no training');
    assert.deepStrictEqual(signals(r), OFF, 'and so does the response');
    r = await rpc('/mcp', 'tools/call', { name: 'network.person_page.read', arguments: { handle: 'cyd' } });
    b = await r.json();
    assert.ok(!b.result.isError && !('_meta' in b.result), 'on: no signal in the result');
    assert.deepStrictEqual(signals(r), ON);
    // The stateless era.
    r = await modern('network.person_page.read', { handle: 'bob' });
    b = await r.json();
    assert.strictEqual(b.result.resultType, 'complete');
    assert.strictEqual(b.result._meta[META], NO_TRAIN_SIGNAL);
    assert.deepStrictEqual(signals(r), OFF);

    // /mcp/all: a script that reads the person passes the signal on; one that reads only Cyd does not.
    const run = (code) => rpc('/mcp/all', 'tools/call', { name: 'execute', arguments: { code } });
    r = await run('const p = await tools.network_person_page_read({ handle: "ann" }); return p.username;');
    b = await r.json();
    assert.match(b.result.content[0].text, /"value": "ann"/, JSON.stringify(b));
    assert.strictEqual(b.result._meta && b.result._meta[META], NO_TRAIN_SIGNAL, 'the script\'s answer says no training');
    assert.deepStrictEqual(signals(r), OFF);
    r = await run('const p = await tools.network_person_page_read({ handle: "cyd" }); return p.username;');
    b = await r.json();
    assert.ok(!('_meta' in b.result));
    assert.deepStrictEqual(signals(r), ON);

    // A switch that cannot be read: the MCP read counts it as off too.
    const failingPage = createPersonPage({ db: failing, profiles });
    assert.deepStrictEqual((await failingPage('cyd')).noTraining, true);
    console.log('ai training card and mcp: the card, the older card, /mcp and /mcp/all say no training for a person who is off');
} finally { server.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
