'use strict';
const assert = require('node:assert/strict');
const { local } = require('./read-only');

// Sign in through the services' own test issuers. Keep the same local account IDs
// and switch only the properties from the Network projection.
function pair(issuer, { before, after }) {
    const add = row => Object.assign(issuer.addUser(row.username), row);
    const a = add(before.a), b = add(before.b);
    return { a, b, reuse() {
        Object.assign(a, after.a);
        Object.assign(b, after.b);
        const byName = issuer.state?.byUsername;
        if (byName) {
            byName.delete(before.b.username);
            for (const user of [a, b]) byName.set(user.username, user);
        }
    } };
}

async function Cam(load, trace) {
    const t = await load('./test/helpers/boot').boot();
    try {
        const { a, b, reuse } = pair(t.network, trace);
        const owner = t.network.addUser('alice');
        const camera = await t.get('/api/v1/cameras', { as: owner, json: { name: 'Proof', slot: 'whip' } });
        assert.equal(camera.status, 201);
        const path = '/api/v1/cameras/' + camera.json().id;
        const grant = viewer_username => t.get(path + '/grants', { as: owner, json: { viewer_username } });
        const wall = as => t.get(path + '/wall', { as });
        const issued = await grant(a.username);
        assert.equal(issued.status, 201);
        assert.equal(issued.json().viewer_subject, a.subject);
        assert.equal((await wall(a)).status, 200);
        reuse();
        assert.equal((await wall(a)).json().grant.id, issued.json().id);
        assert.equal((await wall(b)).status, 404);
        t.network.setResolveDown(true);
        assert.ok([404, 503].includes((await grant(b.username)).status));
        assert.equal((await wall(b)).status, 404);
        await local('Cam', t.ctx.s.db, trace, { cameraGrant: issued.json().id });
    } finally { await t.close(); }
}

async function Connect(load, trace) {
    const t = await load('./test/helpers/boot').boot();
    try {
        const { a, b, reuse } = pair(t.network, trace);
        const owner = t.network.addUser('proofpeer');
        const policy = { label: 'desk', port: 1234, mode: 'named', named: [a.username] };
        const { share } = await t.makeShare(owner, policy);
        assert.equal((await t.enter(a, share)).status, 303);
        assert.equal((await t.enter(b, share)).status, 403);
        reuse();
        const patch = { as: owner, method: 'PATCH', json: { named: policy.named, note: 'metadata only' } };
        assert.equal((await t.get('/api/v1/shares/' + share.id, patch)).status, 200);
        t.ctx.proxy.forget(share.host);
        assert.equal((await t.enter(b, share)).status, 403);
        assert.equal((await t.enter(a, share)).status, 303);
        t.network.setDown(true);
        const attempt = await t.get('/api/v1/shares', { as: owner, json: { ...policy, label: 'cold', named: [a.username] } });
        assert.ok([422, 503].includes(attempt.status));
        assert.equal(Number(await t.ctx.s.db.value('SELECT COUNT(*) FROM shares')), 1);
        await local('Connect', t.ctx.s.db, trace, { share: share.id });
    } finally { await t.close(); }
}

async function Git(load, { before, after }) {
    const t = await load('./test/helpers/boot').boot();
    try {
        const a = t.asUser(before.a.username, before.a), b = t.asUser(before.b.username, before.b);
        const bearer = t.network.gitToken({ subject: 'svc:codes', caps: ['git.repo.read', 'git.repo.write'], type: null });
        const as = user => ({ bearer, headers: { 'x-ov-subject': user.subject } });
        const make = (user, name) => t.get('/api/v1/repos', { ...as(user), json: { name, visibility: 'private' } });
        const repo = await make(a, 'proof');
        assert.equal(repo.status, 201);
        const full = repo.json().full_name;
        assert.equal(full, before.a.username + '/proof');
        assert.equal(repo.json().owner.subject, a.subject);
        const mint = await t.get('/api/v1/tokens', { ...as(a), json: { scopes: ['git.repo.read'], hours: 2 } });
        assert.equal(mint.status, 201);
        for (const user of Object.values(after)) t.identities.set(user.subject, user);
        const second = await make(b, 'proof');
        assert.equal(second.status, 201);
        assert.equal(second.json().full_name, 'u-' + b.subject.slice(4).toLowerCase() + '/proof');
        const url = '/api/v1/repos/' + full;
        assert.equal((await t.get(url, as(b))).status, 404);
        const read = await t.get(url, as(a));
        assert.equal(read.status, 200);
        assert.equal(read.json().owner.subject, a.subject);
        const remote = t.cloneUrl(before.a.username, 'proof', mint.json().token);
        assert.equal(new URL(remote).hostname, '127.0.0.1');
        assert.match(await t.git(['ls-remote', '--heads', remote]), /refs\/heads\/main/);
        t.identities.clear();
        assert.equal((await make(a, 'unverified')).status, 403);
        const { createRepoOwner } = load('./server/auth/repo-owner');
        const config = { oauth: { clientId: 'git', clientSecret: 'fixture' }, networkInternalUrl: 'https://network.invalid' };
        const resolve = createRepoOwner(config, async () => new Response(null, { status: 503 }));
        await assert.rejects(resolve(a.subject), { status: 503 });
        await local('Git', t.store.db, { before, after }, { repo: repo.json().id });
    } finally { await t.close(); }
}

async function Run(load, { before, after }) {
    // Only a local fake desk and a refusal. No credentials, live devices or grants to a real worker.
    let lease;
    const origin = 'https://example.org';
    const desks = {
        enabled: true,
        async hosts() { return [{ machine_id: 'dev_01J8Z4M2Q0R7T9YV3K6N8P1W2C', trust: 'first-party', shared: true,
            online: true, free: 1, max_browser_desks: 4 }]; },
        async lease(machine, subject, body) {
            lease = { ...body, machine_id: machine, owner: 'user:' + subject, shared: true, created_at: new Date().toISOString() };
            return lease;
        },
        async get() { return lease; },
        async act(machine, desk, subject, cmd) { return { machine_id: machine, desk, id: cmd.id, result: 'ack', data: { origin } }; },
        async end() { return { ended: true, stopped: true }; },
    };
    const t = await load('./test/helpers/app').boot({ env: { RUN_CHECKS_ADMIN_SUBJECT: before.a.subject }, appOpts: { desks } });
    try {
        const as = user => ({ token: t.network.signUser(user) });
        const checks = user => fetch(t.base + '/admin/checks', { redirect: 'manual',
            headers: { Authorization: 'Bearer ' + as(user).token } });
        assert.equal((await checks(before.a)).status, 200);
        const dock = user => ({ token: t.network.signDock(user) });
        const start = await t.call('POST', '/api/v1/sessions', { ...as(before.a), body: { kind: 'browser', width: 1024, height: 700 } });
        assert.equal(start.status, 201);
        await t.app.locals.sessions.tick();
        const url = '/api/v1/sessions/' + start.json.id;
        const holder = { kind: 'ai', subject: 'svc:actor' };
        assert.equal((await t.call('POST', url + '/control/grant', { ...as(before.a), body: { holder } })).status, 200);
        const agent = { token: t.network.signService({ sub: holder.subject, cap: ['run.session.control'] }),
            headers: { 'X-OV-Subject': before.a.subject } };
        const pending = await t.call('POST', url + '/fill-requests', { ...agent, body: { origin } });
        assert.equal(pending.status, 201);
        const { a, b } = after;
        assert.equal((await checks(a)).status, 200);
        assert.equal((await checks(b)).status, 403);
        assert.equal((await t.call('GET', url, as(b))).status, 404);
        assert.equal((await t.call('GET', url, as(a))).json.owner.id, a.subject);
        const inbox = '/api/v1/fill-requests';
        const requests = async user => (await t.call('GET', inbox, dock(user))).json.requests.map(row => row.id);
        assert.deepEqual(await requests(b), []);
        const decline = user => t.call('POST', inbox + '/' + pending.json.request_id + '/decline', dock(user));
        assert.equal((await decline(b)).status, 404);
        assert.deepEqual(await requests(a), [pending.json.request_id]);
        assert.equal((await decline(a)).json.reason, 'refused');
        assert.deepEqual(await requests(a), []);
        await local('Run', t.db, { before, after }, { request: pending.json.request_id });
    } finally { await t.close(); }
}

async function Codes(load, trace) {
    const run = {
        enabled: true,
        async submit() { return { id: 'job_01J8Z3Q4R5S6T7V8W9X0Y1Z2M01', state: 'queued' }; },
        async read(id) { return { id, state: 'running' }; },
        async cancel() { return { state: 'cancelled' }; },
    };
    const notify = { enabled: true, async push() { return { sent: true }; } };
    const t = await load('./test/helpers/boot').boot({ run, notify });
    try {
        const { a, b, reuse } = pair(t.network, trace);
        const machine = 'lnk_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2';
        t.network.addNode(a.subject, { principal: machine, node_id: 'node_ada', name: 'proof', status: 'active', last_seen_at: new Date().toISOString() });
        t.bot.addMachine({ id: 'dev_01J8Z3Q4R5S6T7V8W9X0Y1Z2N2', node_id: machine, name: 'proof', online: true });
        const task = await t.get('/api/v1/conductor', { as: a, json: { folder: '/tmp/proof', machine, safety: 'ask' } });
        assert.equal(task.status, 201);
        const pending = await t.get('/api/v1/tasks/' + task.json().task.id + '/approvals', {
            as: a, json: { tool: 'Read', summary: 'Synthetic request', input: {} },
        });
        assert.equal(pending.status, 201);
        const { id } = pending.json();
        assert.ok(id);
        reuse();
        const url = '/api/v1/approvals';
        const inbox = async as => (await t.get(url, { as })).json().approvals.map(x => x.id);
        const deny = as => t.get(url + '/' + id, { as, json: { decision: 'deny' } });
        assert.deepEqual(await inbox(b), []);
        assert.equal((await deny(b)).status, 404);
        assert.deepEqual(await inbox(a), [id]);
        assert.equal((await deny(a)).status, 200);
        assert.deepEqual(await inbox(a), []);
        await local('Codes', t.ctx.store.db, trace, { conductor: id });
    } finally { await t.close(); }
}

async function Actor(load, trace) {
    const t = await load('./test/helpers/boot').boot();
    try {
        const { a, b, reuse } = pair(t.network, trace);
        const approvals = load('./server/agents/approvals');
        const owner = 'user:' + a.subject;
        const request = await approvals.request(t.ctx.s, { owner, kind: 'codes.task', summary: 'Synthetic request', payload: { task: 'proof' } });
        const url = '/me/approvals/' + request.id;
        assert.equal((await t.get(url, { as: a })).status, 200);
        reuse();
        const decline = as => t.get(url, { as, form: { decision: 'decline' }, headers: { 'sec-fetch-site': 'same-origin' } });
        assert.equal((await t.get(url, { as: b })).status, 404);
        assert.equal((await decline(b)).status, 404);
        assert.equal((await t.get(url, { as: a })).status, 200);
        assert.equal((await decline(a)).status, 303);
        assert.equal((await approvals.get(t.ctx.s, owner, request.id)).state, 'declined');
        await local('Actor', t.ctx.s.db, trace, { task: request.id });
    } finally { await t.close(); }
}

module.exports = { Cam, Connect, Git, Run, Codes, Actor };
