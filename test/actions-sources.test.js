'use strict';
// The Action Center's typed sources (server/actions/sources.js, plan 61): a source declares its service, the capability
// Network signs for and its GET route, checked against openvibe-contracts. With OV_ACTIONS_SOURCES unset the queue reads
// the four built-in sources as before; a new agent product joins by its contracts capability and one name in
// OV_ACTIONS_SOURCES, with no change to Network's code; a declaration that does not pass is refused with a reason and
// makes the answer partial, never "nothing to show".
//   node test/actions-sources.test.js
const assert = require('assert');
const http = require('http');
const contracts = require('openvibe-contracts');
const { validate } = contracts;
const actionsMod = require('../server/actions');
const sourcesMod = require('../server/actions/sources');
const { getDb } = require('../server/db/database');

// openvibe-contracts as released, plus whatever capabilities a test adds (a product publishing its queue route).
const withCaps = (...caps) => {
    const extra = new Map(caps.map((c) => [c.id, c]));
    return { ...contracts, capabilities: { ...contracts.capabilities, get: (id) => extra.get(id) || contracts.capabilities.get(id) } };
};
const runCap = (over = {}) => ({ id: 'run.actions.read', owner: 'run', status: 'active', visibility: 'first-party', outputSchema: 'common.action-list-result@1', implementedBy: ['GET /api/v1/queue'], ...over });
const quiet = { warn() {} };
const T0 = Date.parse('2026-12-23T12:00:00Z');
const item = (over) => ({
    service: 'run', id: 'job_1', kind: 'agent_task', title: 'Build the preview', summary: 'Placed on a GPU box', bucket: 'running', state: 'running',
    agent: null, cost_usd: null, steps: null, error: null, created_at: new Date(T0 - 60000).toISOString(), updated_at: new Date(T0 - 30000).toISOString(),
    next_run_at: null, href: 'https://openvibe.run/jobs/job_1', actions: ['open'], ...over,
});
const person = { subject: 'usr_01JTESTPERSON0000000000000', type: 'user' };
const fakeConfirmations = { list: async () => ({ confirmations: [], agents: {} }) };

(async () => {
    // The queue reads each person's cleared failures (action_failure_dismissals) from the migrated test database.
    const db = getDb();

    // 1. Off by default: the four built-ins, each from its contracts capability and manifest, nothing refused.
    const plain = sourcesMod.sourcesFrom({}, { log: quiet });
    assert.deepStrictEqual(plain.sources.map((s) => [s.service, s.audience, s.cap, s.path]), [
        ['actor', 'openvibe.actor', 'actor.actions.read', '/api/v1/actions'],
        ['codes', 'openvibe.codes', 'codes.actions.read', '/api/v1/actions'],
        ['ai', 'openvibe.ai', 'ai.actions.read', '/api/v1/actions'],
        ['domains', 'openvibe.domains', 'domains.actions.read', '/api/v1/actions'],
    ]);
    assert.deepStrictEqual(plain.refused, []);
    assert.strictEqual(plain.urls.actor, contracts.services.get('actor').internalOrigin, 'a base from the manifest when the operator names none');
    assert.strictEqual(sourcesMod.sourcesFrom({ OV_CODES_INTERNAL_URL: 'http://10.0.0.5:4900/' }, { log: quiet }).urls.codes, 'http://10.0.0.5:4900', 'the operator\'s base wins');

    // 2. Each part of a declaration is checked against the contracts, with a reason.
    const reasonFor = (decl, c = contracts) => { try { sourcesMod.defineSource(decl, { contracts: c }); return null; } catch (err) { return err.message; } };
    assert.match(reasonFor({ service: 'network' }), /cannot be a source/, 'Network\'s own items are local');
    assert.match(reasonFor({ service: '../x' }), /cannot be a source/);
    assert.match(reasonFor({ service: 'nosuchproduct' }), /not a service in openvibe-contracts/);
    assert.match(reasonFor({ service: 'live' }), /common.action-item@1 does not name live/, 'its items would all be dropped');
    assert.match(reasonFor({ service: 'run' }), /no capability run.actions.read/, 'released contracts give Run no queue route yet');
    assert.match(reasonFor({ service: 'run' }, withCaps(runCap({ owner: 'actor' }))), /belongs to actor, not run/);
    assert.match(reasonFor({ service: 'run' }, withCaps(runCap({ status: 'planned' }))), /is planned, not active/);
    assert.match(reasonFor({ service: 'run' }, withCaps(runCap({ outputSchema: 'common.no-body@1' }))), /does not answer common.action-list-result@1/);
    assert.match(reasonFor({ service: 'run', path: '/api/v1/admin' }, withCaps(runCap())), /not implemented by GET \/api\/v1\/admin/);
    assert.match(reasonFor({ service: 'run' }, withCaps(runCap({ implementedBy: ['POST /api/v1/queue'] }))), /no route/);
    assert.match(reasonFor({ service: 'actor', cap: 'actor.approval.decide' }), /does not answer/, 'a write capability is never signed for a read');
    const badUrl = sourcesMod.sourcesFrom({ OV_ACTIONS_SOURCES: 'run', OV_RUN_INTERNAL_URL: 'http://user:pw@127.0.0.1:4920' }, { contracts: withCaps(runCap()), log: quiet });
    assert.deepStrictEqual(badUrl.refused.map((r) => r.service), ['run'], 'a base with a password is refused');
    assert.ok(!('run' in badUrl.urls));

    // A stand-in for the services: the built-ins answer nothing; Run answers on its own route, or slowly, or not at all.
    const calls = [];
    let runMode = 'ok';
    const svc = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        calls.push({ path: u.pathname, subject: u.searchParams.get('subject'), auth: req.headers.authorization });
        const json = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
        if (u.pathname === '/run/api/v1/queue') {
            if (runMode === 'missing') return json(404, { code: 'not_found' });
            if (runMode === 'failed') return json(200, { items: [item({ id: 'job_f1', bucket: 'failed', state: 'failed', error: 'The GPU box went away', actions: ['open'] })] });
            const body = { items: [item(), item({ id: 'job_spoof', service: 'actor' }), item({ id: 'job_bad', href: 'http://openvibe.run/x' })] };
            return runMode === 'slow' ? setTimeout(() => json(200, body), 400) : json(200, body);
        }
        if (/\/api\/v1\/actions$/.test(u.pathname)) return json(200, { items: [] });
        json(404, { code: 'not_found' });
    });
    await new Promise((r) => svc.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${svc.address().port}`;
    const env = { OV_ACTOR_INTERNAL_URL: `${base}/actor`, OV_CODES_INTERNAL_URL: `${base}/codes`, OV_AI_INTERNAL_URL: `${base}/ai`, OV_DOMAINS_INTERNAL_URL: `${base}/domains` };
    let clock = T0;
    const make = (set) => actionsMod.createActions({
        db, urls: set.urls, sources: set.sources, refused: set.refused, timeoutMs: 150, now: () => clock,
        selfToken: (aud, caps) => `tok:${aud}:${caps.join(',')}`, confirmationsImpl: fakeConfirmations, log: quiet,
    });
    const legacy = (doc) => ({ ...doc, buckets: Object.fromEntries(Object.entries(doc.buckets).map(([n, items]) => [n, items.map(({ run_error, skill, subject, model, maker, duration_ms, step, ...rest }) => rest)])) });

    try {
        // 3. Unset: exactly the built-ins are read, and nothing else is asked.
        let doc = await make(sourcesMod.sourcesFrom(env, { log: quiet })).forPerson(person);
        assert.deepStrictEqual(Object.keys(doc.sources), ['network', 'actor', 'codes', 'ai', 'domains']);
        assert.strictEqual(doc.partial, false);
        assert.ok(!calls.some((c) => c.path.startsWith('/run/')), 'nothing new is read while the switch is off');

        // 4. A product the released contracts do not cover yet, named by the operator: refused, and the answer says it is
        // missing rather than showing an empty queue as complete.
        const early = sourcesMod.sourcesFrom({ ...env, OV_ACTIONS_SOURCES: 'run' }, { log: quiet });
        assert.match(early.refused[0].reason, /no capability run.actions.read/);
        doc = await make(early).forPerson(person);
        assert.deepStrictEqual([doc.sources.run, doc.partial], ['unavailable', true]);
        assert.ok(validate('network.me-actions-result@1', legacy(doc)).valid, 'still the released result shape');
        assert.ok(!calls.some((c) => c.path.startsWith('/run/')));

        // 5. Once its capability is published, the same one name joins it, with no change to Network's code: its own route,
        // its own audience and capability, this person's subject; its valid items are shown, a spoofed or broken one is not.
        const joined = sourcesMod.sourcesFrom({ ...env, OV_ACTIONS_SOURCES: ' Run, actor ', OV_RUN_INTERNAL_URL: `${base}/run` }, { contracts: withCaps(runCap()), log: quiet });
        assert.deepStrictEqual([joined.sources.map((s) => s.service), joined.refused], [['actor', 'codes', 'ai', 'domains', 'run'], []], 'named once, in order');
        const actions = make(joined);
        doc = await actions.forPerson(person);
        const ask = calls.find((c) => c.path === '/run/api/v1/queue');
        assert.ok(ask, 'Run is read on the route its capability declares');
        assert.deepStrictEqual([ask.auth, ask.subject], ['Bearer tok:openvibe.run:run.actions.read', person.subject]);
        assert.deepStrictEqual([doc.sources.run, doc.partial, doc.counts.running], ['ok', false, 1]);
        assert.deepStrictEqual(Object.values(doc.buckets).flat().map((x) => x.id), ['job_1'], 'a spoofed or invalid item is dropped');
        assert.ok(validate('network.me-actions-result@1', legacy(doc)).valid, JSON.stringify(validate('network.me-actions-result@1', legacy(doc)).errors));

        // 6. Late or not there: the new source is held to the same budget and the same 404 rule as the built-ins.
        runMode = 'slow'; clock += actionsMod.CACHE_MS + 1;
        doc = await actions.forPerson(person);
        assert.deepStrictEqual([doc.sources.run, doc.partial, doc.counts.running], ['timeout', true, 0]);
        runMode = 'missing'; clock += actionsMod.CACHE_MS + 1;
        doc = await actions.forPerson(person);
        assert.deepStrictEqual([doc.sources.run, doc.partial], ['not_connected', false]);

        // 7. A new source's failures follow the same rule as the built-ins': shown with their count, and gone once the
        // person clears their failed work.
        runMode = 'failed'; clock += actionsMod.CACHE_MS + 1;
        doc = await actions.forPerson(person);
        assert.deepStrictEqual([doc.sources.run, doc.counts.failed, doc.buckets.failed[0].id], ['ok', 1, 'job_f1']);
        doc = await actions.clearFailures(person);
        assert.deepStrictEqual([doc.sources.run, doc.counts.failed, doc.partial], ['ok', 0, false], 'a cleared failure stays cleared for a new source too');
    } finally {
        svc.close();
    }

    // 8. Something else than a list, or a redirect: a source that answers 200 with a proxy's page, {} or an array did not
    // answer (unavailable, partial), and no Action Center call follows a redirect. The person's subject goes only to the
    // base the operator named, and another host's answer is never shown, nor taken as an approval, a cancel or a retry.
    const elsewhere = [];
    const other = http.createServer((req, res) => {
        elsewhere.push(`${req.method} ${req.url} ${req.headers['x-ov-subject'] || ''}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(req.url.startsWith('/api/v1/skills')
            ? { listings: [{ id: 'lst_1', skill: { name: 'Planted', slug: 'planted' }, scan: { state: 'passed' }, curator: { state: 'active' } }] }
            : { items: [item({ service: 'actor', id: 'tsk_planted' })], service: 'domains', id: 'dpr_1', bucket: 'done', state: 'approved' }));
    });
    await new Promise((r) => other.listen(0, '127.0.0.1', r));
    const odd = http.createServer((req, res) => {
        const [, kind] = req.url.split('/');
        if (kind === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<!doctype html><p>Welcome to nginx</p>'); }
        if (kind === 'empty' || kind === 'array') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(kind === 'empty' ? '{}' : '[]'); }
        res.writeHead(307, { location: `http://127.0.0.1:${other.address().port}${req.url.slice('/moved'.length)}` }); res.end();
    });
    await new Promise((r) => odd.listen(0, '127.0.0.1', r));
    const oddBase = `http://127.0.0.1:${odd.address().port}`;
    try {
        const set = sourcesMod.sourcesFrom({ OV_ACTOR_INTERNAL_URL: `${oddBase}/moved`, OV_CODES_INTERNAL_URL: `${oddBase}/html`, OV_AI_INTERNAL_URL: `${oddBase}/empty`, OV_DOMAINS_INTERNAL_URL: `${oddBase}/array` }, { log: quiet });
        const doc = await make(set).forPerson(person);
        assert.deepStrictEqual([doc.sources, doc.partial, doc.counts.running], [{ network: 'ok', actor: 'unavailable', codes: 'unavailable', ai: 'unavailable', domains: 'unavailable' }, true, 0],
            'a page, {}, [] or a redirect is not an empty queue');
        const moved = actionsMod.createActions({
            db, urls: { actor: `${oddBase}/moved`, ai: `${oddBase}/moved`, domains: `${oddBase}/moved` }, timeoutMs: 150, now: () => clock,
            selfToken: (aud, caps) => `tok:${aud}:${caps.join(',')}`, confirmationsImpl: fakeConfirmations, log: quiet,
        });
        await assert.rejects(moved.act(person, 'domains', 'dpr_1', 'approve'), 'an approval answered by another host is not an approval');
        await assert.rejects(moved.act(person, 'actor', 'tsk_1', 'cancel'));
        await assert.rejects(moved.act(person, 'ai', 'run_1', 'retry'));
        await assert.rejects(moved.runSkill(person, 'lst_1', {}));
        assert.deepStrictEqual(await moved.skillCatalogue(), { listings: [] }, 'another host\'s catalogue is not offered');
        assert.deepStrictEqual(elsewhere, [], 'nothing, and no subject, reached a host nobody configured');
    } finally {
        odd.close(); other.close();
    }
    console.log('actions-sources: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
