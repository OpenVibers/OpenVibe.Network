'use strict';
// Setup done by your agent (plan §AB.44): a one-time grant saves the key(s) of exactly one Setup row, once, within 30
// minutes, only for OpenVibe.Actor, only with the owner's fresh sign-in to make it; the id is shown once and only its hash
// kept; a value is never returned, logged or stored here.
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createSetupGrants, TTL_MS, hashOf } = require('../server/admin/setup-grants');

(async () => {
    const db = getDb();
    const subject = 'usr_01JZ0000000000000000000SGA';
    await db.prepare("INSERT INTO users(username,password_hash,subject_id) VALUES ('GrantOwner','x',?)").run(subject);
    const owner = await db.prepare("SELECT id FROM users WHERE username = 'GrantOwner'").get();
    let clock = Date.parse('2026-11-14T16:40:00Z');
    let fresh = true;
    const saved = [];
    const logs = [];
    const log = { info: (m) => logs.push(m), warn: (m) => logs.push(m) };
    // A save can be held open (gate) or made to fail (failSave), to see what Stop says meanwhile (the 11-15 review).
    let gate = null;
    let failSave = false;
    const proxy = { saveSecretAsOwner: async (req, row) => {
        if (gate) await gate;
        if (failSave) throw Object.assign(new Error('the owning service refused'), { code: 'settings.unavailable' });
        saved.push({ owner: req.user.subject_id, ...row }); return row;
    } };
    const grants = createSetupGrants({ db, proxy, isFresh: () => fresh, now: () => clock, log });

    const app = express();
    app.use('/api/admin/setup/grants', (req, res, next) => { req.user = { id: owner.id, subject_id: subject }; next(); }, grants.ownerRouter());
    let caller = 'svc:actor';
    app.post('/internal/setup/grants/:id/save', (req, res, next) => { req.principal = { sub: caller }; next(); }, ...grants.internalHandler());
    const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, body) => { const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, body: await r.json().catch(() => null), text: '' }; };
    const VALUE = 'canary-provider-key-7f3a';
    try {
        // Making a grant: the owner's fresh sign-in, one row of one service, one to four keys.
        fresh = false;
        assert.strictEqual((await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['deepseek.api_key'] })).status, 403, 'a stale sign-in makes no grant');
        fresh = true;
        assert.strictEqual((await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'billing.stripe', keys: ['x'] })).status, 400, 'the namespace must be the service\'s');
        assert.strictEqual((await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: [] })).status, 400, 'at least one key');
        let r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['deepseek.api_key'], provider: 'DeepSeek', get_it_at: 'https://platform.deepseek.com/api_keys' });
        assert.strictEqual(r.status, 201, JSON.stringify(r.body));
        const g = r.body.grant;
        assert.ok(/^sgr_[A-Za-z0-9_-]{32}$/.test(g.id) && g.ref === hashOf(g.id).slice(0, 12), 'an id shown once, and its ref');
        assert.strictEqual(Date.parse(g.expires_at) - clock, TTL_MS, 'thirty minutes');
        const row = await db.prepare('SELECT * FROM setup_grants WHERE id_hash = ?').get(hashOf(g.id));
        assert.ok(row && !JSON.stringify(row).includes(g.id), 'only the hash is kept');
        r = await call('GET', '/api/admin/setup/grants');
        assert.deepStrictEqual(r.body.grants.map((x) => [x.ref, x.namespace]), [[g.ref, 'ai.providers']]);
        assert.ok(!JSON.stringify(r.body).includes(g.id), 'the list never shows an id');

        // Saving: Actor only, the grant's own key only, once.
        caller = 'svc:chat';
        assert.strictEqual((await call('POST', `/internal/setup/grants/${g.id}/save`, { values: { 'deepseek.api_key': VALUE } })).status, 403, 'only Actor saves');
        caller = 'svc:actor';
        r = await call('POST', `/internal/setup/grants/${g.id}/save`, { values: { 'openai.api_key': VALUE } });
        assert.strictEqual(r.status, 403, 'another key is refused');
        assert.strictEqual(saved.length, 0, 'and nothing was saved');
        r = await call('POST', `/internal/setup/grants/${g.id}/save`, { values: { 'deepseek.api_key': VALUE }, run: 'run_setup_1' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.body, { saved: true, service: 'ai', namespace: 'ai.providers', keys: [{ key: 'deepseek.api_key', hint: '…7f3a' }] }, 'the row and a hint, never the value');
        assert.deepStrictEqual(saved, [{ owner: subject, service: 'ai', namespace: 'ai.providers', key: 'deepseek.api_key', value: VALUE }], 'saved as the owner, through the proxy');
        assert.strictEqual((await call('POST', `/internal/setup/grants/${g.id}/save`, { values: { 'deepseek.api_key': VALUE } })).status, 410, 'a second save finds nothing');
        assert.strictEqual((await call('GET', '/api/admin/setup/grants')).body.grants.length, 0, 'a spent grant is no longer live');

        // Two saves at once: one wins.
        r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['kimi.api_key'] });
        const race = await Promise.all([1, 2].map(() => call('POST', `/internal/setup/grants/${r.body.grant.id}/save`, { values: { 'kimi.api_key': VALUE } })));
        assert.deepStrictEqual(race.map((x) => x.status).sort(), [200, 410], 'one of two racing saves');

        // Expired and revoked grants save nothing.
        r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['groq.api_key'] });
        const late = r.body.grant;
        clock += TTL_MS + 1;
        assert.strictEqual((await call('POST', `/internal/setup/grants/${late.id}/save`, { values: { 'groq.api_key': VALUE } })).status, 410, 'an expired grant');
        r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['groq.api_key'] });
        const gone = r.body.grant;
        const took = await call('DELETE', `/api/admin/setup/grants/${gone.ref}`);
        assert.deepStrictEqual([took.status, took.body.state, took.body.task_stopped], [200, 'revoked', null], 'revoked');
        assert.strictEqual((await call('DELETE', `/api/admin/setup/grants/${g.ref}`)).body.state, 'spent', 'a grant the agent spent says so (11-14 review)');
        // Plan 332: the receipt Setup's row waits for, read only. A key being replaced is set already, so only this says saved.
        const receipt = async (ref) => (await call('GET', `/api/admin/setup/grants/${ref}`)).body.state;
        assert.strictEqual(await receipt(g.ref), 'spent', 'the receipt of a written save');
        assert.strictEqual(await receipt(gone.ref), 'revoked');
        assert.strictEqual(await receipt(late.ref), 'expired', 'an unused grant past its half hour');
        assert.strictEqual((await call('GET', '/api/admin/setup/grants/000000000000')).status, 404, 'no such grant');

        // 11-15: "spent" only once the key is written. While the write runs Stop says "saving"; a failed write says
        // "save_failed", is recorded, and is never called saved.
        r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['openai.api_key'] });
        const slow = r.body.grant;
        assert.strictEqual(await receipt(slow.ref), 'live', 'nothing saved yet');
        assert.strictEqual(await receipt(slow.ref), 'live', 'and reading it takes nothing back');
        let release;
        gate = new Promise((ok) => { release = ok; });
        const pending = call('POST', `/internal/setup/grants/${slow.id}/save`, { values: { 'openai.api_key': VALUE } });
        await new Promise((ok) => setTimeout(ok, 50));
        assert.strictEqual(await receipt(slow.ref), 'saving', 'a save still being written has no receipt yet');
        assert.strictEqual((await call('DELETE', `/api/admin/setup/grants/${slow.ref}`)).body.state, 'saving', 'a save still being written is not "saved"');
        release(); gate = null;
        assert.strictEqual((await pending).status, 200);
        assert.strictEqual((await call('DELETE', `/api/admin/setup/grants/${slow.ref}`)).body.state, 'spent', 'and once written, it is');
        r = await call('POST', '/api/admin/setup/grants', { service: 'ai', namespace: 'ai.providers', keys: ['openai.api_key'] });
        const broken = r.body.grant;
        failSave = true;
        const failedSave = await call('POST', `/internal/setup/grants/${broken.id}/save`, { values: { 'openai.api_key': VALUE } });
        failSave = false;
        assert.ok(failedSave.status >= 400, `a failed write is an error (${failedSave.status})`);
        assert.strictEqual(await receipt(broken.ref), 'save_failed', 'a failed save is no receipt');
        assert.strictEqual((await call('DELETE', `/api/admin/setup/grants/${broken.ref}`)).body.state, 'save_failed', 'a failed save says so');
        const rec = await db.prepare('SELECT saved_at, save_failed_at, save_error FROM setup_grants WHERE id_hash = ?').get(hashOf(broken.id));
        assert.ok(!rec.saved_at && rec.save_failed_at && rec.save_error === 'settings.unavailable', JSON.stringify(rec));
        assert.ok(!JSON.stringify(rec).includes(VALUE), 'no value recorded');
        assert.strictEqual((await call('DELETE', '/api/admin/setup/grants/000000000000')).status, 404, 'no such grant');
        assert.strictEqual((await call('POST', `/internal/setup/grants/${gone.id}/save`, { values: { 'groq.api_key': VALUE } })).status, 410, 'a revoked grant');
        assert.strictEqual((await call('POST', '/internal/setup/grants/sgr_nope/save', { values: { a: 'b' } })).status, 404, 'a made-up id');

        // "Let my agent do it": the grant starts Actor's task here, with the owner's Bearer; the answer carries the task,
        // never the grant id; a start that fails revokes the grant; a provider Actor cannot read is refused.
        const toActor = [];
        let actorUp = true;
        const startApp = express();
        // Actor's cancel answers 200 with the ended task, or 202 while the task winds down (then GET reads it again).
        let cancelAnswer = { status: 200, body: { id: 'tsk_01JABCDEFGHJKMNPQRSTVWXYZ0', state: 'cancelled', finished_at: '2026-11-15T00:00:00Z' } };
        let taskAnswer = { state: 'running' };
        const starting = createSetupGrants({ db, proxy, isFresh: () => true, now: () => clock, log, actorUrl: 'http://actor.test', stopPollMs: 5,
            fetchImpl: async (url, init) => {
                toActor.push({ url, init });
                if (!actorUp) return new Response(JSON.stringify({ detail: 'no' }), { status: 503 });
                if (url.endsWith('/cancel')) return new Response(JSON.stringify(cancelAnswer.body), { status: cancelAnswer.status });
                if (init && init.method === 'GET') return new Response(JSON.stringify(taskAnswer), { status: 200 });
                return new Response(JSON.stringify({ id: 'tsk_01JABCDEFGHJKMNPQRSTVWXYZ0' }), { status: 201 });
            } });
        startApp.use('/g', (req, res, next) => { req.user = { id: owner.id, subject_id: subject }; next(); }, starting.ownerRouter());
        const s2 = await new Promise((ok) => { const x = startApp.listen(0, '127.0.0.1', () => ok(x)); });
        const b2 = `http://127.0.0.1:${s2.address().port}`;
        const start = async (body, auth = 'Bearer owner-token') => { const x = await fetch(b2 + '/g', { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) }); return { status: x.status, body: await x.json() }; };
        try {
            const row = { service: 'ai', namespace: 'ai.providers', keys: ['deepseek.api_key'], provider: 'deepseek', get_it_at: 'https://platform.deepseek.com/api_keys', start: true };
            let st = await start(row);
            assert.strictEqual(st.status, 201, JSON.stringify(st.body));
            assert.deepStrictEqual(st.body.grant.task, { id: 'tsk_01JABCDEFGHJKMNPQRSTVWXYZ0', url: 'https://openvibe.actor/chat/tsk_01JABCDEFGHJKMNPQRSTVWXYZ0' }, 'the agent\'s task');
            assert.ok(!('id' in st.body.grant) && !JSON.stringify(st.body).includes('sgr_'), 'the browser never holds the grant id');
            const sent = JSON.parse(toActor[0].init.body).setup;
            assert.ok(/^sgr_/.test(sent.grant) && toActor[0].url === 'http://actor.test/api/v1/tasks' && toActor[0].init.headers.Authorization === 'Bearer owner-token', 'Actor gets the id, with the owner\'s Bearer');
            assert.strictEqual((await start({ ...row, provider: 'mistral' })).status, 422, 'a provider Actor cannot read');
            assert.strictEqual((await start(row, null)).status, 409, 'no Bearer: no agent');
            actorUp = false;
            st = await start(row);
            assert.strictEqual(st.status, 502, 'Actor down');
            const last = JSON.parse(toActor[toActor.length - 1].init.body).setup.grant;
            assert.ok((await db.prepare('SELECT revoked_at FROM setup_grants WHERE id_hash = ?').get(hashOf(last))).revoked_at, 'a failed start revokes its grant');
            // Stop takes the grant back and stops the agent's task with the owner's Bearer (11-14 review).
            actorUp = true;
            st = await start(row);
            const del = async (path) => { const x = await fetch(b2 + '/g' + path, { method: 'DELETE', headers: { authorization: 'Bearer owner-token' } }); return { status: x.status, body: await x.json() }; };
            const stopped = await del(`/${st.body.grant.ref}?task=${st.body.grant.task.id}`);
            assert.deepStrictEqual([stopped.status, stopped.body.state, stopped.body.task_stopped, stopped.body.task_state], [200, 'revoked', true, 'stopped'], JSON.stringify(stopped.body));
            const cancel = toActor[toActor.length - 1];
            assert.deepStrictEqual([cancel.url, cancel.init.method, cancel.init.headers.Authorization], [`http://actor.test/api/v1/tasks/${st.body.grant.task.id}/cancel`, 'POST', 'Bearer owner-token']);
            // 11-15: a cancel Actor took (202) while the task still runs is "stopping", never "stopped"; read again
            // until it ended, it is.
            const cancelUrl = cancel.url;
            cancelAnswer = { status: 202, body: { id: 'tsk_01JABCDEFGHJKMNPQRSTVWXYZ0', state: 'running' } };
            st = await start(row);
            let pendingStop = await del(`/${st.body.grant.ref}?task=${st.body.grant.task.id}`);
            assert.deepStrictEqual([pendingStop.body.task_stopped, pendingStop.body.task_state], [false, 'stopping'], JSON.stringify(pendingStop.body));
            assert.ok(toActor.filter((x) => x.init && x.init.method === 'GET' && x.url === cancelUrl.replace(/\/cancel$/, '')).length >= 3, 'read again before answering');
            taskAnswer = { state: 'cancelled', finished_at: '2026-11-15T00:00:01Z' };
            st = await start(row);
            pendingStop = await del(`/${st.body.grant.ref}?task=${st.body.grant.task.id}`);
            assert.deepStrictEqual([pendingStop.body.task_stopped, pendingStop.body.task_state], [true, 'stopped'], 'ended while read again');
            cancelAnswer = { status: 409, body: { code: 'actor.task.ended' } };
            st = await start(row);
            assert.strictEqual((await del(`/${st.body.grant.ref}?task=${st.body.grant.task.id}`)).body.task_state, 'stopped', 'a task that had ended');
            st = await start(row);
            actorUp = false;
            const failed = await del(`/${st.body.grant.ref}?task=${st.body.grant.task.id}`);
            assert.deepStrictEqual([failed.body.state, failed.body.task_stopped, failed.body.task_state], ['revoked', false, 'not_stopped'], 'a task Actor did not stop is said so');
            const before = toActor.length;
            assert.strictEqual((await del(`/${st.body.grant.ref}?task=not-a-task`)).body.task_stopped, false, 'a bad task id never reaches Actor');
            assert.strictEqual(toActor.length, before);
        } finally { s2.close(); }

        // The agent's screen beside the step (AB.44): its task and desk picture, read from Actor with the owner's
        // Bearer, on paths built here; a bad id never reaches Actor and Actor's own picture address is not followed.
        const TASK = 'tsk_01JABCDEFGHJKMNPQRSTVWXYZ0';
        const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
        const seen = [];
        const watching = createSetupGrants({ db, proxy, isFresh: () => true, now: () => clock, log, actorUrl: 'http://actor.test',
            fetchImpl: async (url, init) => {
                seen.push({ url, auth: init.headers.Authorization });
                if (url.endsWith('/desks')) return new Response(JSON.stringify({ desks: [{ where: 'run', desk: 'd1', kind: 'desktop', driving: true, still: 'https://evil.example/x.png' }] }), { status: 200 });
                if (url.endsWith('/still')) return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
                if (url === `http://actor.test/api/v1/tasks/${TASK}`) return new Response(JSON.stringify({ id: TASK, state: 'running', finished_at: null, needs_you: { what: 'Sign in to DeepSeek', url: 'https://platform.deepseek.com' } }), { status: 200 });
                return new Response('{}', { status: 404 });
            } });
        const watchApp = express();
        watchApp.use('/g', (req, res, next) => { req.user = { id: owner.id, subject_id: subject }; next(); }, watching.ownerRouter());
        const s3 = await new Promise((ok) => { const x = watchApp.listen(0, '127.0.0.1', () => ok(x)); });
        const b3 = `http://127.0.0.1:${s3.address().port}`;
        const look = (path, auth = 'Bearer owner-token') => fetch(b3 + path, { headers: auth ? { authorization: auth } : {} });
        try {
            let r = await look(`/g/agent/${TASK}`);
            const view = (await r.json()).agent;
            assert.strictEqual(r.status, 200);
            assert.deepStrictEqual(view, { state: 'running', ended: false, error: null, needs_you: { what: 'Sign in to DeepSeek' },
                desk: { where: 'run', kind: 'desktop', driving: true }, page: `https://openvibe.actor/chat/${TASK}` }, 'what the overlay shows, and nothing more');
            r = await look(`/g/agent/${TASK}/still`);
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.headers.get('content-type'), 'image/png');
            assert.strictEqual(r.headers.get('cache-control'), 'private, no-store');
            assert.ok(Buffer.from(await r.arrayBuffer()).equals(PNG), 'the desk picture');
            assert.ok(seen.every((x) => x.url.startsWith('http://actor.test/api/v1/tasks/') && x.auth === 'Bearer owner-token'), 'only Actor, with the owner\'s Bearer');
            assert.ok(seen.some((x) => x.url === `http://actor.test/api/v1/tasks/${TASK}/still`) && !seen.some((x) => x.url.includes('evil')), 'the picture path is built here, never taken from the answer');
            const before = seen.length;
            assert.strictEqual((await look('/g/agent/tsk_..%2F..%2Fadmin')).status, 404, 'a bad task id');
            assert.strictEqual((await look('/g/agent/not-a-task/still')).status, 404);
            assert.strictEqual(seen.length, before, 'and Actor is never asked');
            assert.strictEqual((await look(`/g/agent/${TASK}`, null)).status, 409, 'no Bearer: nothing to watch');
            assert.strictEqual((await look(`/g/agent/tsk_01JABCDEFGHJKMNPQRSTVWXYZ1`)).status, 404, 'a task Actor does not know (or not theirs)');
        } finally { s3.close(); }

        assert.ok(!logs.some((m) => m.includes(VALUE)), 'a value is never logged');
        assert.ok(!JSON.stringify(await db.prepare('SELECT * FROM setup_grants').all()).includes(VALUE), 'nor stored here');
        console.log('setup grants: fresh-made, one row, Actor only, once, expiring, revocable, values never back');
    } finally { server.close(); }
})().catch((err) => { console.error(err); process.exit(1); });
