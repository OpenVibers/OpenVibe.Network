'use strict';
// Plan 372: the opt-in AI analysis of recent history. Off without the server switch; with it, only for a person who
// turned it on and has not paused; only kinds and titles go to OpenVibe.AI (a stub here) on the person's own token with
// AI's cache off; a pause or a turn-off that lands while AI answers drops the answer; nothing but when/how many is kept.
//   node test/history-ai-analysis.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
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
    let during = null, gate = null, onCall = null, fail = null, reply = { status: 201, body: { run: { status: 'succeeded', output: { text: 'You mostly formatted JSON and watched one stream.' } } } };
    const fetchImpl = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        if (onCall) onCall(calls.length);
        if (gate) await gate;
        if (fail) { const e = fail; fail = null; throw e; }
        if (during) { const f = during; during = null; await f(); }
        return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
    };

    const app = express();
    app.use(express.json());
    app.use('/off', await createHistoryRoutes(db, requireAuth));
    // Like server/index.js: the same routes on two mounts of one database.
    app.use('/api/history', await createHistoryRoutes(db, requireAuth, { ai: { enabled: true, aiUrl: 'http://ai.test/', fetchImpl } }));
    app.use('/api/v1/history', await createHistoryRoutes(db, requireAuth, { ai: { enabled: true, aiUrl: 'http://ai.test/', fetchImpl } }));
    // A database whose rows read for the analysis is followed by the person withdrawing (between the read and the send).
    let afterRead = null;
    const racyDb = { prepare: (sql) => {
        const st = db.prepare(sql);
        if (!/h\.type <> 'search'/.test(sql)) return st;
        return { all: async (...a) => { const rows = await st.all(...a); if (afterRead) { const f = afterRead; afterRead = null; await f(); } return rows; } };
    } };
    app.use('/racy', await createHistoryRoutes(racyDb, requireAuth, { ai: { enabled: true, aiUrl: 'http://ai.test/', fetchImpl } }));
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
        assert.match(String(sent.body.idempotency_key), /^history-ai-[0-9a-f]{32}$/, 'a replay key, so a retry cannot start a second run');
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

        // A pause that lands while AI answers drops the answer; the titles had left, so the mark says so.
        const before = (await mark()).history_ai_read_at;
        await db.prepare("UPDATE users SET history_ai_read_at = '2000-01-01 00:00:00' WHERE id = 1").run();
        during = () => db.prepare('UPDATE users SET history_paused = 1 WHERE id = 1').run();
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'paused');
        assert.ok(!r.body.text && !r.body.items, 'no answer and no titles come back');
        assert.notStrictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00', 'the send is recorded');
        assert.ok(before);
        await call('PUT', '/api/v1/history/settings', 'a', { keep_history: true });
        // A turn-off that lands while AI answers does the same.
        during = () => db.prepare('UPDATE users SET history_ai_allowed = 0 WHERE id = 1').run();
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed');
        assert.ok(!r.body.text);

        // AI failing is a plain error; the titles were sent, so the mark is written.
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });
        await db.prepare("UPDATE users SET history_ai_read_at = '2000-01-01 00:00:00' WHERE id = 1").run();
        reply = { status: 429, body: { error: 'quota.exceeded' } };
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 502);
        assert.notStrictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        reply = { status: 201, body: { run: { status: 'succeeded', output: { text: 'You mostly formatted JSON and watched one stream.' } } } };

        // Two presses at once, on one mount or across both: one run reaches AI, the other is told it is busy. On one
        // mount the first is held inside its rows read until the other has answered or reached AI (the window between
        // a busy check made before the read and the flag set after it).
        for (const [p1, p2] of [['/racy', '/racy'], ['/api/history', '/api/v1/history']]) {
            let open; gate = new Promise((res) => { open = res; });
            let both; const twoCalls = new Promise((res) => { both = res; });
            let one; const oneCall = new Promise((res) => { one = res; });
            const n0 = calls.length;
            onCall = (count) => { if (count - n0 >= 1) one(); if (count - n0 >= 2) both('two runs'); };
            let pa = null, pb = null;
            if (p1 === '/racy') afterRead = () => Promise.race([pa, pb, oneCall]);
            pa = call('POST', `${p1}/analysis`, 'a', { period: 'week' }); pb = call('POST', `${p2}/analysis`, 'a', { period: 'week' });
            const first = await Promise.race([pa, pb, twoCalls]);
            assert.notStrictEqual(first, 'two runs', `${p1} + ${p2}: two analyses at once both reached AI`);
            assert.strictEqual(first.status, 429); assert.strictEqual(first.body.error, 'busy');
            open(); gate = null; onCall = null;
            const [ra, rb] = await Promise.all([pa, pb]);
            assert.deepStrictEqual([ra.status, rb.status].sort(), [200, 429]);
            assert.strictEqual(calls.length - n0, 1);
            afterRead = null;
        }

        // A choice withdrawn between the rows read and the send: nothing is sent, no mark.
        await db.prepare("UPDATE users SET history_ai_read_at = '2000-01-01 00:00:00' WHERE id = 1").run();
        let n1 = calls.length;
        afterRead = () => db.prepare('UPDATE users SET history_ai_allowed = 0 WHERE id = 1').run();
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed');
        assert.strictEqual(calls.length, n1, 'the titles never left after the turn-off');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });

        // AI too slow: 504, but the titles left, so the mark says when and how many. The retry replays that same AI run
        // (its idempotency key) instead of paying for a second one; after a final answer the next ask is a new run.
        n1 = calls.length;
        fail = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 504);
        let m2 = await mark();
        assert.notStrictEqual(m2.history_ai_read_at, '2000-01-01 00:00:00', 'a send that timed out is still recorded');
        assert.strictEqual(Number(m2.history_ai_read_items), 2);
        const slowKey = calls[n1].body.idempotency_key;
        assert.ok(slowKey, 'the timed-out send carried a replay key');
        reply = { status: 202, body: { run: { status: 'running' } } };   // still running when the wait ends
        r = await call('POST', '/api/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 502);
        assert.strictEqual(calls[n1 + 1].body.idempotency_key, slowKey, 'the retry replays the run, on either mount');
        reply = { status: 200, body: { run: { status: 'succeeded', output: { text: 'Late but here.' } }, replayed: true } };
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.text, 'Late but here.');
        assert.strictEqual(calls[n1 + 2].body.idempotency_key, slowKey);
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.notStrictEqual(calls[n1 + 3].body.idempotency_key, slowKey, 'a new ask after an answer is a new run');
        // A different set of titles is never sent under the old key.
        fail = new DOMException('timeout', 'TimeoutError');
        await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        const k5 = calls[n1 + 4].body.idempotency_key;
        await call('POST', '/api/v1/history', 'a', { type: 'game', title: 'Chess', url: 'https://games.openvibe.games/chess' });
        reply = { status: 201, body: { run: { status: 'succeeded', output: { text: 'ok' } } } };
        await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.notStrictEqual(calls[n1 + 5].body.idempotency_key, k5);

        // The page tells the truth about what OpenVibe.AI keeps (ai.chat keeps its input and answer with the run).
        const page = fs.readFileSync(path.join(__dirname, '../public/js/my/security.js'), 'utf8');
        assert.ok(!/Nothing was kept/.test(page), 'the page must not say nothing was kept');
        assert.match(page, /OpenVibe\.AI keeps this request/);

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
