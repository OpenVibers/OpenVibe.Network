'use strict';
// The Action Center (server/actions, capability network.actions.read): GET /api/v1/me/actions merges the person's pending
// confirmations with Actor's, Codes' and AI's items into five buckets (network.me-actions-result@1), with Network's own
// token per service and the person's subject; a slow, missing or not-yet-deployed service is named in `sources`, never
// fails the answer; an invalid item or one claiming another service is dropped; the answer is cached per person and
// dropped when they act; approve/decline go to Network's confirmations or to Actor's decide route.
//   node --import ./test/helpers/pg-preload.mjs test/me-actions.test.js
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const actionsMod = require('../server/actions');
const { signToken } = require('../server/auth/routes');

const T0 = Date.parse('2026-10-28T15:00:00Z');
const iso = (min) => new Date(T0 - min * 60000).toISOString();
const item = (over) => ({
    service: 'actor', id: 'tsk_1', kind: 'agent_task', title: 'Find three cheap flights', summary: 'Read 4 pages', bucket: 'running', state: 'running',
    agent: 'deepseek-flash', cost_usd: 0.004, steps: 6, error: null, created_at: iso(10), updated_at: iso(2), next_run_at: null,
    href: 'https://openvibe.actor/tasks/tsk_1', actions: ['open', 'cancel'], ...over,
});

(async () => {
const db = getDb();
const log = console.log; console.log = () => {};
await db.prepare("INSERT INTO users (id, username, email, password_hash, email_verified) VALUES (51, 'acto', 'acto@example.test', 'x', 1)").run();

// Fake Actor (two items, one invalid, one claiming to be Codes) and AI (slow); Codes is not deployed (404).
const calls = [];
let aiDelay = 0;
let cancelled = false;
let skillReads = 0;
const svc = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        const u = new URL(req.url, 'http://x');
        calls.push({ method: req.method, path: u.pathname, subject: u.searchParams.get('subject') || req.headers['x-ov-subject'] || null, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
        const json = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
        if (u.pathname === '/actor/api/v1/skills') { skillReads++; return json(200, { listings: [
            { id: 'skl_ok', skill: { name: 'Research brief', slug: 'research-brief', instructions: 'secret prompt' }, scan: { state: 'passed' }, curator: { state: 'active' } },
            { id: 'skl_flagged', skill: { name: 'Flagged', slug: 'flagged' }, scan: { state: 'failed' }, curator: { state: 'active' } },
            { id: '../x', skill: { name: 'Odd id', slug: 'odd' }, scan: { state: 'passed' }, curator: { state: 'active' } },
        ] }); }
        if (u.pathname === '/actor/api/v1/runs' && req.method === 'POST') return json(201, { run: { id: 'tsk_new', skill: 'research-brief', subject: 'Research brief' } });
        if (u.pathname === '/actor/api/v1/actions') return json(200, { items: [
            item(cancelled ? { state: 'cancelled', bucket: 'failed', actions: ['open'], updated_at: iso(1) } : {}),
            item({ id: 'apr_1', kind: 'approval', title: 'Spend $0.40 on a desk hour', bucket: 'waiting', state: 'pending', actions: ['approve', 'decline', 'open'], updated_at: iso(5), href: 'https://openvibe.actor/me/approvals' }),
            // HO1: an approval of one of the new kinds, with the kind in plain words, the agent by its name and
            // its own page.
            item({ id: 'apr_publish', kind: 'approval', title: 'Publish your post on openvibe.blog', summary: 'publishing for others to see · Weekly digest', agent: 'Vibe', bucket: 'waiting', state: 'pending', actions: ['approve', 'decline', 'open'], updated_at: iso(2), href: 'https://openvibe.actor/me/approvals/apr_publish' }),
            item({ id: 'apr_send', kind: 'approval', title: 'Send one email to the venue', summary: 'sending something to someone · Trip planner', agent: 'Trip planner', bucket: 'waiting', state: 'pending', actions: ['approve', 'decline', 'open'], updated_at: iso(3), href: 'https://openvibe.actor/me/approvals/apr_send' }),
            item({ id: 'tsk_bad', href: 'http://openvibe.actor/tasks/x' }),
            item({ id: 'tsk_spoof', service: 'codes' }),
            item({ id: 'agt_1', bucket: 'scheduled', state: 'scheduled', next_run_at: new Date(T0 + 3600000).toISOString(), actions: ['open'] }),
            item({ id: 'tsk_old', bucket: 'failed', state: 'failed', error: 'The page asked for a login', actions: ['open'], updated_at: iso(300) }),
        ] });
        if (u.pathname === '/ai/api/v1/actions') return setTimeout(() => json(200, { items: [item({ service: 'ai', id: 'run_1', kind: 'ai_run', bucket: 'done', state: 'succeeded', href: 'https://ai.openvibe.services/runs/run_1', actions: ['open'] })] }), aiDelay);
        if (u.pathname === '/actor/api/v1/approvals/apr_1/decide') return json(200, item({ id: 'apr_1', kind: 'approval', bucket: 'done', state: 'approved', actions: ['open'] }));
        if (u.pathname === '/actor/api/v1/approvals/apr_404/decide') return json(404, { code: 'not_found' });
        if (u.pathname === '/actor/api/v1/tasks/tsk_1/cancel') { cancelled = true; return json(200, { id: 'tsk_1', state: 'cancelled' }); }
        if (u.pathname === '/actor/api/v1/tasks/tsk_old/retry') return json(201, { run: { id: 'tsk_retry', state: 'queued' } });
        if (u.pathname === '/actor/api/v1/tasks/tsk_404/cancel') return json(404, { code: 'not_found' });
        if (u.pathname === '/domains/api/v1/actions') return json(200, { items: [item({ service: 'domains', id: 'dpr_1', kind: 'approval', title: 'Add a TXT record to example.com', bucket: 'waiting', state: 'pending', actions: ['approve', 'decline', 'open'], updated_at: iso(20), href: 'https://openvibe.domains/panel/p/dpr_1' })] });
        if (u.pathname === '/domains/api/v1/proposals/dpr_1/decide') return json(200, item({ service: 'domains', id: 'dpr_1', kind: 'approval', bucket: 'done', state: 'applied', actions: ['open'], href: 'https://openvibe.domains/panel/p/dpr_1' }));
        if (u.pathname === '/domains/api/v1/proposals/dpr_2/decide') return json(409, { code: 'proposal.decided', detail: 'This proposal is applied already.' });
        json(404, { code: 'not_found' });
    });
});
await new Promise((r) => svc.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${svc.address().port}`;
const decided = [];
const fakeConfirmations = {
    list: async () => ({
        confirmations: [{ id: 'cnf_01JAB2C3D4E5F6G7H8J9K0MNPQ', owner: { type: 'user', id: 'x' }, requested_by: { type: 'agent', id: 'agt_x' }, capability: 'mail.send', summary: 'Send one email to the venue', state: 'pending', created_at: iso(1), expires_at: iso(-15) }],
        agents: { agt_x: { id: 'agt_x', name: 'Trip planner' } },
    }),
    decide: async (_db, actor, id, action) => { decided.push([actor.subject, id, action]); return { confirmation: { id, capability: 'mail.send', summary: 'Send one email to the venue', state: action === 'approve' ? 'approved' : 'denied', created_at: iso(1) } }; },
};
let clock = T0;
const actions = actionsMod.createActions({
    db, urls: { actor: `${base}/actor`, codes: `${base}/codes`, ai: `${base}/ai`, domains: `${base}/domains` }, timeoutMs: 150, now: () => clock,
    selfToken: (aud, caps) => `tok:${aud}:${caps.join(',')}`, confirmationsImpl: fakeConfirmations, log: { warn() {} },
});

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const user = await db.prepare('SELECT * FROM users WHERE id = 51').get();
const token = signToken(user, keys.privateKey, config);
const app = express();
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/api/v1/me/actions', actionsMod.router({ actions, requireAuth }));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const api = `http://127.0.0.1:${server.address().port}/api/v1/me/actions`;
const call = (method, path = '', auth = true, body = null) => fetch(api + path, { method, headers: { ...(auth ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
    assert.strictEqual((await call('GET', '', false)).status, 401, 'a session is needed');

    aiDelay = 400;   // AI is slower than the 150 ms budget
    let r = await call('GET');
    assert.strictEqual(r.status, 200);
    const doc = r.body;
    const legacyDoc = { ...doc, buckets: Object.fromEntries(Object.entries(doc.buckets).map(([name, items]) => [name, items.map(({ run_error, skill, subject, model, maker, duration_ms, step, ...legacy }) => legacy)])) };
    assert.ok(validate('network.me-actions-result@1', legacyDoc).valid, JSON.stringify(validate('network.me-actions-result@1', legacyDoc).errors));
    assert.ok(validate('network.me-actions-result@1', doc).valid, `the whole answer is the pinned contract: ${JSON.stringify(validate('network.me-actions-result@1', doc).errors)}`);
    assert.deepStrictEqual(doc.sources, { network: 'ok', actor: 'ok', codes: 'not_connected', ai: 'timeout', domains: 'ok' });
    assert.strictEqual(doc.partial, true, 'a timeout makes the answer partial');
    assert.deepStrictEqual(doc.counts, { running: 1, waiting: 5, scheduled: 1, done: 0, failed: 1 });
    assert.deepStrictEqual(doc.buckets.waiting.map((x) => x.id), ['cnf_01JAB2C3D4E5F6G7H8J9K0MNPQ', 'apr_publish', 'apr_send', 'apr_1', 'dpr_1'], 'newest first');
    // The new kinds reach the hub as they are (plan HO1): the kind in plain words, the agent by its name, and
    // the approval's own page. The person reviews it there; the hub never approves with one tap.
    const published = doc.buckets.waiting.find((x) => x.id === 'apr_publish');
    assert.deepStrictEqual([published.kind, published.bucket, published.state, published.agent], ['approval', 'waiting', 'pending', 'Vibe']);
    assert.match(published.summary, /publishing for others to see/, 'the kind in plain words');
    assert.match(published.summary, /Weekly digest/, 'the thread it came from');
    assert.strictEqual(published.href, 'https://openvibe.actor/me/approvals/apr_publish');
    assert.deepStrictEqual(published.actions, ['approve', 'decline', 'open']);
    const cnf = doc.buckets.waiting[0];
    assert.deepStrictEqual([cnf.service, cnf.kind, cnf.title, cnf.summary, cnf.href, cnf.actions], ['network', 'approval', 'Send one email to the venue', 'Trip planner asks to use mail.send', 'https://openvibe.network/my#approvals', ['approve', 'decline', 'open']]);
    const all = Object.values(doc.buckets).flat().map((x) => x.id);
    assert.ok(!all.includes('tsk_bad'), 'an item that is not common.action-item@1 is dropped');
    assert.ok(!all.includes('tsk_spoof'), 'an item claiming another service is dropped');
    const ask = calls.find((c) => c.path === '/actor/api/v1/actions');
    assert.deepStrictEqual([ask.auth, ask.subject && ask.subject.startsWith('usr_')], ['Bearer tok:openvibe.actor:actor.actions.read', true], 'Network\'s own token, the person\'s subject');
    assert.strictEqual(calls.find((c) => c.path === '/ai/api/v1/actions').auth, 'Bearer tok:openvibe.ai:ai.actions.read');

    // Cached for ten seconds: no second round of calls.
    const n = calls.length;
    await call('GET');
    assert.strictEqual(calls.length, n, 'cached');
    clock += actionsMod.CACHE_MS + 1;
    aiDelay = 0;
    r = await call('GET');
    assert.ok(calls.length > n, 'read again after the cache');
    assert.deepStrictEqual([r.body.sources.ai, r.body.partial, r.body.counts.done], ['ok', false, 1]);

    // Acting: a Network confirmation through confirmations.decide, an Actor approval through Actor, others refused.
    r = await call('POST', '/network/cnf_01JAB2C3D4E5F6G7H8J9K0MNPQ/approve');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([r.body.item.state, r.body.item.bucket], ['approved', 'done']);
    assert.strictEqual(decided[0][2], 'approve');
    const before = calls.length;
    await call('GET');
    assert.ok(calls.length > before, 'acting drops the cached answer');
    r = await call('POST', '/actor/apr_1/decline');
    assert.strictEqual(r.status, 200);
    const d = calls.find((c) => c.path === '/actor/api/v1/approvals/apr_1/decide');
    assert.deepStrictEqual([d.method, d.auth, d.body.decision, d.subject.startsWith('usr_')], ['POST', 'Bearer tok:openvibe.actor:actor.approval.decide', 'decline', true]);
    assert.strictEqual((await call('POST', '/actor/apr_404/approve')).status, 404);
    // A Domains proposal is approved through Domains' decide route, with domains.proposal.decide, for this person.
    r = await call('POST', '/domains/dpr_1/approve');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const dd = calls.find((c) => c.path === '/domains/api/v1/proposals/dpr_1/decide');
    assert.deepStrictEqual([dd.method, dd.auth, dd.body.decision, dd.subject.startsWith('usr_')], ['POST', 'Bearer tok:openvibe.domains:domains.proposal.decide', 'approve', true]);
    assert.strictEqual((await call('POST', '/domains/dpr_2/approve')).status, 409, 'decided already, in words');
    // The Dock's Cancel (the item offered it and the rail refused it): it now goes through the same rail as
    // approve and decline, to Actor's own cancel route, with Actor's own capability and this person.
    r = await call('POST', '/actor/tsk_1/cancel');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const dc = calls.find((c) => c.path === '/actor/api/v1/tasks/tsk_1/cancel');
    assert.deepStrictEqual([dc.method, dc.auth, dc.subject.startsWith('usr_')], ['POST', 'Bearer tok:openvibe.actor:actor.task.create', true]);
    assert.deepStrictEqual([r.body.item.state, r.body.item.bucket], ['cancelled', 'failed'], 'the item comes back as it is now');
    r = await call('POST', '/actor/tsk_old/retry');
    assert.strictEqual(r.body.item.run.id, 'tsk_retry');
    const retried = calls.find((c) => c.path === '/actor/api/v1/tasks/tsk_old/retry');
    assert.deepStrictEqual([retried.auth, retried.subject.startsWith('usr_')], ['Bearer tok:openvibe.actor:actor.task.create', true]);
    await Promise.all([call('POST', '/actor/tsk_old/retry'), call('POST', '/actor/tsk_old/retry')]);
    assert.equal(calls.filter((c) => c.path === '/actor/api/v1/tasks/tsk_old/retry').length, 1, 'repeated taps retry the group once');
    assert.equal((await call('POST', '/clear', false)).status, 401);
    r = await call('POST', '/clear');
    assert.equal(r.body.counts.failed, 0, 'Clear immediately clears list and count');
    const restarted = actionsMod.createActions({ db, urls: { actor: `${base}/actor` }, timeoutMs: 500, now: () => clock, selfToken: () => 'token', confirmationsImpl: fakeConfirmations, log: { warn() {} } });
    assert.equal((await restarted.forPerson({ subject: retried.subject })).counts.failed, 0, 'Clear survives a new service instance');
    assert.equal((await restarted.forPerson({ subject: 'usr_another' })).counts.failed, 1, 'another person keeps their failures');
    await restarted.act({ subject: retried.subject }, 'actor', 'tsk_old', 'retry');
    assert.equal(calls.filter((c) => c.path === '/actor/api/v1/tasks/tsk_old/retry').length, 1, 'retry receipt survives restart');
    // A retry that fails gives its place back; one another process is asking for is said, not started twice; one whose process went away frees itself.
    const receipts = async (id) => (await db.prepare('SELECT result FROM action_retry_results WHERE item_id = ?').all(id)).map((x) => x.result);
    await assert.rejects(restarted.act({ subject: retried.subject }, 'actor', 'tsk_404', 'retry'), (e) => e.status === 404);
    assert.deepStrictEqual(await receipts('tsk_404'), [], 'a failed retry can be tapped again');
    await db.prepare('INSERT INTO action_retry_results (subject, service, item_id, result, created_at) VALUES (?, ?, ?, NULL, ?)').run(retried.subject, 'actor', 'tsk_404', clock);
    await assert.rejects(restarted.act({ subject: retried.subject }, 'actor', 'tsk_404', 'retry'), (e) => e.status === 409 && e.code === 'actions.retry_running');
    clock += 61_000;
    await assert.rejects(restarted.act({ subject: retried.subject }, 'actor', 'tsk_404', 'retry'), (e) => e.status === 404);
    r = await call('POST', '/skills/skl_example/run', true, { input: {}, choice: { mode: 'balanced' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    const started = calls.find((c) => c.path === '/actor/api/v1/runs');
    assert.deepStrictEqual([started.auth, started.subject.startsWith('usr_'), started.body.skill], ['Bearer tok:openvibe.actor:actor.skill.run', true, 'skl_example']);
    // The Dock's one-tap skills come through Network (every site's connect-src refuses openvibe.actor): passed, active,
    // plain ids, the fields the Dock draws only (never a skill's instructions), kept five minutes.
    r = await call('GET', '/skills');
    assert.deepStrictEqual(r.body.listings.map((x) => x.id), ['skl_ok']);
    assert.ok(!JSON.stringify(r.body).includes('secret prompt'), 'a skill\'s instructions never leave Actor here');
    await call('GET', '/skills');
    assert.strictEqual(skillReads, 1, 'the catalogue is kept');
    assert.strictEqual((await call('POST', '/actor/tsk_404/cancel')).status, 404, 'no such task');
    // Codes has no cancel route, and Codes is not connected for it either.
    assert.strictEqual((await call('POST', '/codes/tsk_1/approve')).body.code, 'actions.unsupported');
    assert.strictEqual((await call('POST', '/actor/..%2Fx/approve')).status, 404, 'ids are plain');
} finally {
    server.close(); svc.close();
    console.log = log;
}
console.log('me-actions: ok');
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
