'use strict';
// Plan 372: the opt-in AI analysis of recent history. Off without the server switch; with it, only for a person who
// turned it on and has not paused; only kinds and titles go to OpenVibe.AI on a token Network signs for the person, with
// AI's cache off; private and mature pages stay home; a pause or a turn-off that lands while AI answers drops the answer;
// nothing but when/how many is kept. Sign-in is Network's real session guard; the AI stub takes a token exactly as
// OpenVibe.AI's /api/v1/runs does (server/auth.js personFor through openvibe-sdk/auth verifyUserToken, audience
// openvibe.ai), so a token AI would refuse is refused here (the forwarded Network session was: token.wrong_audience).
//   node test/history-ai-analysis.test.js
const assert = require('assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { verifyUserToken } = require('openvibe-sdk/auth');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createHistoryRoutes } = require('../server/history/routes');

(async () => {
    const db = getDb();
    // Accounts made before canonical subjects were filled in have none: the AI token still names the person by one.
    await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (1, 'alex', 'x'), (2, 'other', 'x')").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const ISSUER = 'https://openvibe.network';
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };
    const { signToken } = require('../server/auth/routes');
    const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
    const userRow = (id) => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    const sessions = { a: signToken(await userRow(1), keys.privateKey, config), b: signToken(await userRow(2), keys.privateKey, config),
        // An app's token for the person (an OAuth client other than the account site): reads history, never spends AI.
        app: signToken(await userRow(1), keys.privateKey, config, { renew: { client_id: 'some-app', jti: 'app-session' } }) };
    // An app's OIDC id_token for the person (auth/oidc.js idToken): the app is its audience and it has no client_id.
    sessions.idt = require('../server/auth/oidc').idToken({ user: await userRow(1), clientId: 'some-app', nonce: 'n', privateKey: keys.privateKey, issuer: ISSUER });

    // OpenVibe.AI's person check (server/auth.js personFor; /api/v1/runs opts in to no site session): the signature,
    // issuer and audience openvibe.ai, a person (no principal), acting for no one else, with a canonical usr_ subject.
    const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
    const aiPerson = async (token) => {
        let c;
        try { c = await verifyUserToken(token, { publicKey: keys.publicKey, issuer: ISSUER, audience: 'openvibe.ai', now: Date.now() }); } catch (e) { return { refused: e.code || 'token.invalid' }; }
        if (/^(svc|app|mod|node|agent):/.test(String(c.sub || '')) || ['service', 'app', 'mod', 'node', 'agent'].includes(c.actor_type)) return { refused: 'not_person' };
        if (c.on_behalf_of != null) return { refused: 'on_behalf_of' };
        const id = SUBJECT_RE.test(String(c.subject_id || '')) ? c.subject_id : (SUBJECT_RE.test(String(c.sub || '')) ? c.sub : null);
        return id ? { id, claims: c } : { refused: 'no_subject' };
    };
    // The cause of the 502: a Network session is not for openvibe.ai.
    assert.strictEqual((await aiPerson(sessions.a)).refused, 'token.wrong_audience', 'AI refuses a Network session');

    // The AI stub: records each call; `during` runs while AI "thinks" (the person changing their mind meanwhile).
    const calls = [];
    let during = null, gate = null, onCall = null, fail = null, reply = { status: 201, body: { run: { status: 'succeeded', output: { text: 'You mostly formatted JSON and watched one stream.' } } } };
    const fetchImpl = async (url, init) => {
        const bearer = String(init.headers.Authorization || '').replace(/^Bearer /, '');
        const who = await aiPerson(bearer);
        calls.push({ url, init, body: JSON.parse(init.body), who });
        if (onCall) onCall(calls.length);
        if (who.refused) return { ok: false, status: 401, json: async () => ({ code: who.refused }) };
        if (gate) await gate;
        if (fail) { const e = fail; fail = null; throw e; }
        if (during) { const f = during; during = null; await f(); }
        return { ok: reply.status < 300, status: reply.status, json: async () => reply.body };
    };

    const app = express();
    app.use(express.json());
    app.use('/off', await createHistoryRoutes(db, requireAuth));
    // A development HS256 key cannot sign a token AI verifies: the analysis stays off there, switch or not.
    app.use('/hs', await createHistoryRoutes(db, requireAuth, { ai: { enabled: true, aiUrl: 'http://ai.test/', fetchImpl, privateKey: crypto.randomBytes(64).toString('hex'), issuer: ISSUER } }));
    // Like server/index.js: the same routes on two mounts of one database.
    const aiOpts = { enabled: true, aiUrl: 'http://ai.test/', fetchImpl, privateKey: keys.privateKey, issuer: ISSUER };
    app.use('/api/history', await createHistoryRoutes(db, requireAuth, { ai: aiOpts }));
    app.use('/api/v1/history', await createHistoryRoutes(db, requireAuth, { ai: aiOpts }));
    // A database whose rows read for the analysis is followed by the person withdrawing (between the read and the send).
    // `beforeMark` runs right before the mark written ahead of the send (after the session check).
    let afterRead = null, beforeMark = null;
    const racyDb = { prepare: (sql) => {
        const st = db.prepare(sql);
        if (/SET history_ai_read_at = ov_now\(\)/.test(sql)) return { run: async (...a) => { if (beforeMark) { const f = beforeMark; beforeMark = null; await f(); } return st.run(...a); } };
        if (!/h\.type <> 'search'/.test(sql)) return st;
        return { all: async (...a) => { const rows = await st.all(...a); if (afterRead) { const f = afterRead; afterRead = null; await f(); } return rows; } };
    } };
    app.use('/racy', await createHistoryRoutes(racyDb, requireAuth, { ai: aiOpts }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, path, user, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { authorization: `Bearer ${sessions[user]}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => ({})) }));
    const mark = async () => db.prepare('SELECT history_ai_read_at, history_ai_read_items FROM users WHERE id = 1').get();

    try {
        await call('POST', '/api/v1/history', 'a', { type: 'tool', title: 'JSON Formatter', url: 'https://json.openvibe.tools/?q=secret', meta: { note: 'meta-stays-home' } });
        await call('POST', '/api/v1/history', 'a', { type: 'stream', title: 'goosely\nlive', url: 'https://openvibe.live/@goosely' });
        await call('POST', '/api/v1/history', 'a', { type: 'search', title: 'my private search', url: 'https://search.openvibe.network/?q=x' });
        await call('POST', '/api/v1/history', 'b', { type: 'tool', title: 'someone else', url: 'https://other.openvibe.tools/' });
        // Titles that are addresses: an untitled visit (stored with its URL as the title), the Frame's fallback (the raw
        // location, which still has the token the stored URL lost) and a page naming itself by host and path.
        await call('POST', '/api/v1/history', 'a', { type: 'tool', url: 'https://untitled.openvibe.tools/p?q=topsecret' });
        await call('POST', '/api/v1/history', 'a', { type: 'document', title: 'https://docs.openvibe.network/d/7?share=leak42&token=t0k', url: 'https://docs.openvibe.network/d/7?share=leak42&token=t0k' });
        await call('POST', '/api/v1/history', 'a', { type: 'post', title: 'blog.openvibe.blog/drafts?id=leak43', url: 'https://blog.openvibe.blog/drafts?id=leak43' });
        assert.ok((await db.prepare("SELECT 1 FROM user_history WHERE user_id = 1 AND title = url AND url LIKE '%topsecret%'").get()), 'an untitled visit keeps its URL as its title on the timeline');
        // Private and mature pages the person chose to keep stay on the timeline, and never go to AI; nor does a row
        // recorded before rows said which they were (not known to be neither).
        await call('PUT', '/api/v1/history/settings', 'a', { keep_private: true, keep_mature: true });
        await call('POST', '/api/v1/history', 'a', { type: 'thread', title: 'my private diagnosis', url: 'https://community.openvibe.network/t/1', private: true });
        await call('POST', '/api/v1/history', 'a', { type: 'video', title: 'mature clip title', url: 'https://media.openvibe.media/v/2', mature: true });
        await db.prepare("INSERT INTO user_history (user_id, service, type, title, url) VALUES (1, 'live', 'stream', 'recorded before the flag', 'https://openvibe.live/@old')").run();
        // A page first kept as private stays marked when it is seen again (a merge never unmarks it).
        await call('POST', '/api/v1/history', 'a', { type: 'thread', title: 'my private diagnosis again', url: 'https://community.openvibe.network/t/1' });
        let tl = await call('GET', '/api/v1/history?limit=50', 'a');
        assert.ok(tl.body.items.some((x) => x.title === 'mature clip title'), 'kept on the timeline by the person\'s choice');

        // The switch is off by default: the route answers 404 and the page is told there is nothing to show.
        let r = await call('POST', '/off/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 404); assert.strictEqual(r.body.error, 'not_enabled');
        r = await call('GET', '/off', 'a');
        assert.strictEqual(r.body.ai_analysis, false, 'the page hides the control when the switch is off');
        assert.strictEqual(r.body.ai_allowed, false, 'and the choice is off by default');
        r = await call('GET', '/hs', 'a');
        assert.strictEqual(r.body.ai_analysis, false, 'no RS256 key: hidden');
        r = await call('POST', '/hs/analysis', 'a', { period: 'day' });
        assert.strictEqual(r.status, 404);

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

        // Allowed, but asked with an app's token for the person: refused, nothing sent, no mark.
        await call('PUT', '/api/v1/history/settings', 'a', { keep_history: true });
        r = await call('POST', '/api/v1/history/analysis', 'app', { period: 'week' });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'session_required');
        assert.strictEqual(calls.length, 0, 'an app\'s token is never turned into an AI token');
        assert.strictEqual((await mark()).history_ai_read_at, null);
        // Nor does an app's token change the choice, either way; the person's own session does.
        const aiChoice = async () => Number((await db.prepare('SELECT history_ai_allowed FROM users WHERE id = 1').get()).history_ai_allowed);
        r = await call('PUT', '/api/v1/history/settings', 'app', { ai_allowed: false });
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'session_required');
        assert.strictEqual(await aiChoice(), 1, 'an app cannot turn the AI choice off');
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: false });
        r = await call('PUT', '/api/history/settings', 'app', { ai_allowed: true, keep_history: true });
        assert.strictEqual(r.status, 403);
        assert.strictEqual(await aiChoice(), 0, 'an app cannot turn the AI choice on');
        r = await call('PUT', '/api/v1/history/settings', 'app', { keep_history: true });
        assert.strictEqual(r.status, 200, 'other history settings are not this guard\'s');
        r = await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });
        assert.strictEqual(r.status, 200); assert.strictEqual(await aiChoice(), 1);
        // Nor does an app's OIDC id_token, which names the app as its audience and has no client_id to refuse: it is no
        // Network session at all, so it neither changes the choice nor starts a paid analysis, nor reads the history.
        r = await call('PUT', '/api/v1/history/settings', 'idt', { ai_allowed: false });
        assert.strictEqual(r.status, 401, `an id_token turned the AI choice off: ${r.status}`);
        assert.strictEqual(await aiChoice(), 1);
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: false });
        r = await call('PUT', '/api/history/settings', 'idt', { ai_allowed: true, keep_history: true });
        assert.strictEqual(r.status, 401, `an id_token turned the AI choice on: ${r.status}`);
        assert.strictEqual(await aiChoice(), 0, 'an app\'s id_token cannot opt the person in');
        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });
        r = await call('POST', '/api/v1/history/analysis', 'idt', { period: 'week' });
        assert.strictEqual(r.status, 401, `an id_token asked for an analysis: ${r.status}`);
        assert.strictEqual(calls.length, 0, 'an id_token never starts a paid run');
        assert.strictEqual((await mark()).history_ai_read_at, null);
        assert.strictEqual((await call('GET', '/api/v1/history', 'idt')).status, 401, 'nor reads the history');

        // Allowed: only kinds and titles go, on a token for the person that OpenVibe.AI takes, with AI's cache off.
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.match(r.cache, /no-store/);
        assert.strictEqual(r.body.text, 'You mostly formatted JSON and watched one stream.');
        assert.deepStrictEqual(r.body.items, [{ kind: 'stream', title: 'goosely live' }, { kind: 'tool', title: 'JSON Formatter' }], 'the person sees exactly what was sent');
        assert.strictEqual(calls.length, 1);
        const sent = calls[0];
        assert.strictEqual(sent.url, 'http://ai.test/api/v1/runs?wait=13000');
        assert.ok(!sent.who.refused, `OpenVibe.AI takes the token (${sent.who.refused})`);
        const subject = (await userRow(1)).subject_id;
        assert.match(String(subject), SUBJECT_RE, 'an account born without a subject gets one');
        assert.strictEqual(sent.who.id, subject, 'the person pays: AI names them by their subject');
        const signed = jwt.decode(String(sent.init.headers.Authorization).slice(7));
        assert.deepStrictEqual(signed.aud, ['openvibe.ai'], 'for AI alone');
        assert.ok(signed.exp - signed.iat <= 60, 'a minute long');
        assert.ok(!signed.role && !signed.client_id && signed.on_behalf_of === undefined, 'never staff, never an app');
        assert.notStrictEqual(String(sent.init.headers.Authorization).slice(7), sessions.a, 'not the session');
        // The AI token is for openvibe.ai alone: the service that receives it cannot use it as a session back at Network
        // (it would be renewed there, past its minute, into a full one), nor to start another paid run.
        sessions.ai = String(sent.init.headers.Authorization).slice(7);
        r = await call('GET', '/api/v1/history', 'ai');
        assert.strictEqual(r.status, 401, `the AI token is a Network session: ${r.status}`);
        r = await call('POST', '/api/v1/history/analysis', 'ai', { period: 'week' });
        assert.strictEqual(r.status, 401); assert.strictEqual(calls.length, 1, 'the AI token starts no run');
        r = await call('PUT', '/api/v1/history/settings', 'ai', { ai_allowed: false });
        assert.strictEqual(r.status, 401); assert.strictEqual(await aiChoice(), 1);
        assert.strictEqual(sent.body.workflow, 'ai.chat');
        assert.deepStrictEqual(sent.body.options, { cache: false }, 'AI keeps no cached copy');
        assert.match(String(sent.body.idempotency_key), /^history-ai-[0-9a-f]{32}$/, 'a replay key, so a retry cannot start a second run');
        const wire = JSON.stringify(sent.body);
        for (const bad of ['openvibe', 'secret', 'meta-stays-home', 'my private search', 'someone else', 'http', 'diagnosis', 'mature clip', 'before the flag', 'topsecret', 'untitled', 'leak42', 't0k', 'leak43', 'drafts']) assert.ok(!wire.includes(bad), `"${bad}" never leaves Network`);
        const { titleIsAddress } = require('../server/history/routes');
        for (const t of ['https://x.openvibe.tools/?q=1', 'HTTP://Example.com', 'openvibe.live', 'see json.openvibe.tools now', 'example.com/path?x=1', 'www.example.org', 'localhost:4000/x', '10.0.0.7', 'ftp://h/f']) assert.ok(titleIsAddress(t), `"${t}" is an address`);
        for (const t of ['JSON Formatter', 'Node.js tips', 'goosely live', 'v1.2.3 release notes', 'Chess', 'Q&A: what is 3.5?']) assert.ok(!titleIsAddress(t), `"${t}" is words`);
        assert.ok(titleIsAddress('Some Title', 'some title'), 'a title equal to the visit\'s URL is the URL');
        assert.ok(wire.includes('- stream: goosely live') && wire.includes('- tool: JSON Formatter'), 'kinds and titles do');
        let m = await mark();
        assert.ok(m.history_ai_read_at); assert.strictEqual(Number(m.history_ai_read_items), 2);
        r = await call('GET', '/api/v1/history', 'a');
        assert.strictEqual(r.body.ai_analysis, true); assert.strictEqual(r.body.ai_allowed, true);
        assert.strictEqual(r.body.ai_last_read.items, 2, 'the person can review when and how much');
        assert.match(r.body.ai_last_read.at, /Z$/);
        assert.ok(!JSON.stringify(await userRow(1)).includes('formatted JSON'), 'the answer is not kept');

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

        await call('PUT', '/api/v1/history/settings', 'a', { ai_allowed: true });
        // A removal, a ban, a merge or a sign-out everywhere that lands while AI answers drops the answer too.
        await db.prepare("INSERT INTO user_history (user_id, service, type, title, url, sensitive) VALUES (1, 'tools', 'tool', 'kept private', 'https://p.openvibe.tools/', 1)").run();
        const privId = (await db.prepare("SELECT id FROM user_history WHERE user_id = 1 AND title = 'kept private'").get()).id;
        during = async () => { assert.strictEqual((await call('DELETE', `/api/v1/history/${privId}`, 'a')).status, 200); };
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 409, JSON.stringify(r.body)); assert.strictEqual(r.body.error, 'changed');
        assert.ok(!r.body.text && !r.body.items, 'a removal while AI answered drops the answer');
        for (const [label, change, undo, status] of [
            ['ban', 'UPDATE users SET is_banned = 1 WHERE id = 1', 'UPDATE users SET is_banned = 0 WHERE id = 1', 403],
            ['merge', 'UPDATE users SET merged_into = 2 WHERE id = 1', 'UPDATE users SET merged_into = NULL WHERE id = 1', 401],
            ['sign-out everywhere', "UPDATE users SET token_valid_after = '2999-01-01 00:00:00' WHERE id = 1", 'UPDATE users SET token_valid_after = NULL WHERE id = 1', 401],
        ]) {
            during = () => db.prepare(change).run();
            r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
            await db.prepare(undo).run();
            assert.strictEqual(r.status, status, `${label} while AI answered: ${r.status} ${JSON.stringify(r.body)}`);
            assert.ok(!r.body.text && !r.body.items, `${label} while AI answered drops the answer`);
        }

        // AI failing is a plain error; the titles were sent, so the mark is written.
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
        // A visit the person removes between the rows read and the send (main's forget count, #1691): its title never
        // leaves, nothing is sent and there is no mark; the answer says the history changed (409 forgotten).
        await db.prepare("INSERT INTO user_history (user_id, service, type, title, url, sensitive) VALUES (1, 'tools', 'tool', 'removed while asking', 'https://removed.openvibe.tools/', 0)").run();
        const removedId = (await db.prepare("SELECT id FROM user_history WHERE user_id = 1 AND title = 'removed while asking'").get()).id;
        afterRead = async () => { assert.strictEqual((await call('DELETE', `/api/v1/history/${removedId}`, 'a')).status, 200); };
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'forgotten');
        assert.strictEqual(calls.length, n1, 'a title removed after the read never left');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        // An account banned between the read and the send gets no AI token: nothing sent, no mark.
        afterRead = () => db.prepare('UPDATE users SET is_banned = 1 WHERE id = 1').run();
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.ok(r.status === 401 || r.status === 403, String(r.status));
        assert.strictEqual(calls.length, n1, 'a banned account sends nothing');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        await db.prepare('UPDATE users SET is_banned = 0 WHERE id = 1').run();
        // "Sign out everywhere" between the read and the send: the session is over, so no AI token is signed from it.
        afterRead = () => db.prepare("UPDATE users SET token_valid_after = '2999-01-01 00:00:00' WHERE id = 1").run();
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 401);
        assert.strictEqual(calls.length, n1, 'an ended session sends nothing');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        await db.prepare('UPDATE users SET token_valid_after = NULL WHERE id = 1').run();
        // ... and one that lands after that check, right before the mark (while the subject and the AI token were made):
        // the mark requires the cutoff the check accepted, so nothing is sent and no one pays.
        beforeMark = () => db.prepare("UPDATE users SET token_valid_after = '2999-01-01 00:00:00' WHERE id = 1").run();
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.strictEqual(beforeMark, null, 'the revocation landed after the session check');
        assert.strictEqual(r.status, 401, JSON.stringify(r.body));
        assert.strictEqual(calls.length, n1, 'a revocation after the session check sends nothing');
        assert.strictEqual((await mark()).history_ai_read_at, '2000-01-01 00:00:00');
        await db.prepare('UPDATE users SET token_valid_after = NULL WHERE id = 1').run();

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
        // The retry lands on a router with no memory of the send (/racy is its own database handle, as after a restart):
        // the key is kept with the account, so it still replays the run instead of paying for a second one.
        r = await call('POST', '/racy/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 502);
        assert.strictEqual(calls[n1 + 1].body.idempotency_key, slowKey, 'the retry replays the run after a restart');
        assert.strictEqual((await db.prepare('SELECT history_ai_pending_key FROM users WHERE id = 1').get()).history_ai_pending_key, slowKey, 'kept until a final answer');
        reply = { status: 200, body: { run: { status: 'succeeded', output: { text: 'Late but here.' } }, replayed: true } };
        r = await call('POST', '/api/v1/history/analysis', 'a', { period: 'week' });
        assert.strictEqual(r.status, 200); assert.strictEqual(r.body.text, 'Late but here.');
        assert.strictEqual(calls[n1 + 2].body.idempotency_key, slowKey, 'on either mount');
        assert.strictEqual((await db.prepare('SELECT history_ai_pending_key FROM users WHERE id = 1').get()).history_ai_pending_key, null, 'a final answer ends the replay');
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
        assert.match(page, /no addresses, searches, private or mature pages/, 'the page says private and mature pages stay home');
        const html = fs.readFileSync(path.join(__dirname, '../public/my.html'), 'utf8');
        assert.match(html, /Let AI look at my recent visits \(not private or mature pages\)/, 'and so does the switch');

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
