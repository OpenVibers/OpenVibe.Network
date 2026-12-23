'use strict';
// Plan 372: the opt-in AI analysis of recent history. Off without the server switch; with it, only for a person who
// turned it on and has not paused; only kinds and titles go to OpenVibe.AI (a stub here) on the person's own token with
// AI's cache off; a pause or a turn-off that lands while AI answers drops the answer; nothing but when/how many is kept.
//   node test/history-ai-analysis.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createHistoryRoutes } = require('../server/history/routes');

(async () => {
    const db = getDb();
    await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'alex', 'x'), (2, 'other', 'x')").run();
    const TOKEN = 'person.token.' + 'a'.repeat(30);
    const users = { a: { id: 1, username: 'alex' }, b: { id: 2, username: 'other' } };
    const requireAuth = (req, res, next) => { const u = users[req.headers['x-user']]; if (!u) return res.status(401).json({ error: 'no' }); req.user = u; req.token = TOKEN; next(); };

    // The AI stub: records each call; `during` runs while AI "thinks" (the person changing their mind meanwhile).
    const calls = [];
    let during = null, reply = { status: 201, body: { run: { status: 'succeeded', output: { text: 'You mostly formatted JSON and watched one stream.' } } } };
    const fetchImpl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        if (during) { const f = during; during = null; await f(); }
        return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
    };

    const app = express();
    app.use(express.json());
    app.use('/off', await createHistoryRoutes(db, requireAuth));
    app.use('/api/v1/history', await createHistoryRoutes(db, requireAuth, { ai: { enabled: true, aiUrl: 'http://ai.test/', fetchImpl } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, path, user, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-user': user } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => ({})) }));
    const mark = async () => db.prepare('SELECT history_ai_read_at, history_ai_read_items FROM users WHERE id = 1').get();

    try {
        await call('POST', '/api/v1/history', 'a', { type: 'tool', title: 'JSON Formatter', url: 'https://json.openvibe.tools/?q=secret', meta: { note: 'meta-stays-home' } });
        await call('POST', '/api/v1/history', 'a', { type: 'stream', title: 'goosely\nlive', url: 'https://openvibe.live/@goosely' });
        await call('POST', '/api/v1/history', 'a', { type: 'search', title: 'my private search', url: 'https://search.openvibe.network/?q=x' });
        await call('POST', '/api/v1/history', 'b', { type: 'tool', title: 'someone else', url: 'https://other.openvibe.tools/' });

        // The switch is off by default: the route answers 404 and the page is told there is nothing to show.
        let r = await call('POST', '/off/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 404); assert.strictEqual(r.body.error, 'not_enabled');
        r = await call('GET', '/off', 'a');
        assert.strictEqual(r.body.ai_analysis, false, 'the page hides the control when the switch is off');
        assert.strictEqual(r.body.ai_allowed, false, 'and the choice is off by default');

        // Switch on, choice off: refused, AI never called, no mark.
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed');
        // The agents opt-in is a different choice: it does not open AI analysis.
        await call('PUT', '/api/v1/history/settings', 'a', { agents_allowed: true });
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 403, 'letting agents read is not letting AI analyze');
        // Only the exact true turns it on.
        r = await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: 'yes' });
        assert.strictEqual(r.body.ai_allowed, false);
        // Paused history is refused even with the choice on.
        r = await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true, keep_history: false });
        assert.strictEqual(r.body.ai_allowed, true); assert.strictEqual(r.body.paused, true);
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'paused');
        assert.strictEqual(calls.length, 0, 'no refused call reaches AI');
        assert.strictEqual((await mark()).history_ai_read_at, null, 'and none leaves a mark');

        // Allowed: only kinds and titles go, on the person's token, with AI's cache off.
        await call('PUT', '/api/v1/history/settings', 'a', { keep_history: true });
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.match(r.cache, /no-store/);
        assert.strictEqual(r.body.text, 'You mostly formatted JSON and watched one stream.');
        assert.deepStrictEqual(r.body.items, [{ kind: 'stream', title: 'goosely live' }, { kind: 'tool', title: 'JSON Formatter' }], 'the person sees exactly what was sent');
        assert.strictEqual(calls.length, 1);
        const sent = calls[0];
        assert.strictEqual(sent.url, 'http://ai.test/api/v1/runs?wait=13000');
        assert.strictEqual(sent.init.headers.Authorization, `Bearer ${TOKEN}`, 'the person\'s own token pays');
        assert.strictEqual(sent.body.workflow, 'ai.chat');
        assert.deepStrictEqual(sent.body.options, { cache: false }, 'AI keeps no cached copy');
        assert.ok(!('idempotency_key' in sent.body), 'no replay key either');
        const wire = JSON.stringify(sent.body);
        for (const bad of ['openvibe', 'secret', 'meta-stays-home', 'my private search', 'someone else', 'http']) assert.ok(!wire.includes(bad), `"${bad}" never leaves Network`);
        assert.ok(wire.includes('- stream: goosely live') && wire.includes('- tool: JSON Formatter'), 'kinds and titles do');
        let m = await mark();
        assert.ok(m.history_ai_read_at); assert.strictEqual(Number(m.history_ai_read_items), 2);
        r = await call('GET', '/api/v1/history', 'a');
        assert.strictEqual(r.body.ai_analysis, true); assert.strictEqual(r.body.ai_allowed, true);
        assert.strictEqual(r.body.ai_last_read.items, 2, 'the person can review when and how much');
        assert.match(r.body.ai_last_read.at, /Z$/);
        const userRow = JSON.stringify(await db.prepare('SELECT * FROM users WHERE id = 1').get());
        assert.ok(!userRow.includes('formatted JSON'), 'the answer is not kept');

        // A pause that lands while AI answers drops the answer and leaves the mark as it was.
        const before = (await mark()).history_ai_read_at;
        await db.prepare("UPDATE users SET history_ai_read_at = '2000-01-01 00:00:00' WHERE id = 1").run();
        during = () => db.prepare('UPDATE users SET history_paused = 1 WHERE id = 1').run();
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'paused');
        assert.ok(!r.body.text && !r.body.items, 'no answer and no titles come back');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00', 'and it is not recorded');
        assert.ok(before);
        await call('PUT', '/api/v1/history/settings', 'a', { keep_history: true });
        // A turn-off that lands while AI answers does the same.
        during = () => db.prepare('UPDATE users SET history_ai_allowed = 0 WHERE id = 1').run();
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed');
        assert.ok(!r.body.text);
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');

        // AI failing is a plain error and no mark.
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });
        reply = { status: 429, body: { error: 'quota.exceeded' } };
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 502);
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');

        // Another account with nothing eligible: AI is not called.
        await db.prepare('UPDATE users SET history_ai_allowed = 1 WHERE id = 2').run();
        await db.prepare('DELETE FROM user_history WHERE user_id = 2').run();
        const n = calls.length;
        r = await call('POST', '/api/v1/history/analysis', 'b', { period: 'day' });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.text, null);
        assert.strictEqual(calls.length, n, 'nothing to look at, nothing sent');

        console.log('history AI analysis: all checks passed');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
