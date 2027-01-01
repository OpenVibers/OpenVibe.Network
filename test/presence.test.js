'use strict';
// Presence (plan 2026-10-22 track X item 9; Contracts 0.318.0): Network owns a person's chosen online status.
//   - who may see: themselves, and the people the seen person follows or is mutual friends with; never a
//     stranger: following someone does not let you see them, nor does a DM conversation (anyone can open
//     one with anyone, so Chat is never asked);
//   - invisible and the "Show my status" switch are never disclosed to anyone else;
//   - online under 2 minutes after a heartbeat, away after 10 minutes without input, offline after 3
//     minutes without a heartbeat (a fake clock, and an idle heartbeat leaves last_active_at alone);
//   - a Live stream makes live true (Live's public list over loopback, cached 30 s, also after an error, one
//     read shared by callers at the same moment);
//   - a block between two people, whoever made it, hides each from the other;
//   - network.presence.changed is a real change, debounced 30 s, public view only;
//   - PUT validates state, status line, one emoji and show_status; GET /internal/presence needs
//     network.presence.read and answers for one person.
//   node test/presence.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { validate, serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

const T0 = Date.parse('2026-11-07T09:00:00.000Z');
const MIN = 60 * 1000;
const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
const CAT = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPC';
const DAN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPD';

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await require('../server/identity/principals').ensureSchema(db);
await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role) VALUES
    (1, 'ann', 'Ann', 'x', ?, 'user'), (2, 'bob', 'Bob', 'x', ?, 'streamer'), (3, 'cat', 'Cat', 'x', ?, 'user'), (4, 'dan', 'Dan', 'x', ?, 'user')`).run(ANN, BOB, CAT, DAN);
// Bob follows Ann, so Ann may see Bob (the follow rule is Network's own graph; Chat supplies the DM rule below).
// Dan follows Bob, and Bob does not follow him back: a stranger who follows sees nothing.
const follow = (from, to) => db.prepare(`INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES (?, 'channel', ?, 1)`).run(from, to);
await follow(BOB, ANN);
await follow(DAN, BOB);
// Live user 2 is Bob (identity_legacy_map is what Network uses to map Live's stream rows to subjects).
await db.prepare(`INSERT INTO identity_legacy_map (source_system, source_type, source_id, subject_id, verified_at)
    VALUES ('live', 'user', '2', ?, ov_now_iso())`).run(BOB);

// A fake first-party edge for Live's public list, and a Chat that would answer its DM peer read: Ann and Cat
// share an old conversation, and Dan opened an empty DM with Bob (Chat lets anyone start one with anyone).
let liveRows = [{ user_id: 2, is_live: 1, username: 'bob' }];
const edge = express();
edge.use(express.json());
const dmCalls = [];
edge.get('/api/streams', (req, res) => res.json({ streams: liveRows }));
edge.post('/internal/chat/dm/peers', (req, res) => {
    const b = req.body || {};
    dmCalls.push(b);
    const pairs = [[ANN, CAT], [DAN, BOB]];
    const mine = pairs.filter((pair) => pair.includes(b.subject)).map((pair) => pair.find((s) => s !== b.subject));
    const peers = (Array.isArray(b.candidates) ? b.candidates : []).filter((s) => mine.includes(s));
    res.json({ subject: b.subject, peers });
});
const edgeServer = http.createServer(edge);

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' }, services: { live: { internalUrl: '' }, chat: { internalUrl: '' } } };
const { signToken } = require('../server/auth/routes');
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const principals = require('../server/identity/principals');
const { createPresence } = require('../server/presence');
let NOW = T0;
const presence = createPresence({
    db, requireAuth, guard: principals.guard, config, now: () => NOW,
});
const app = express();
app.use(express.json());
Object.assign(app.locals, { db, config, publicKey: keys.publicKey, privateKey: keys.privateKey });
app.use('/api/v1/me/presence', requireAuth, presence.me);
app.use('/api/v1/presence', requireAuth, presence.pub);
app.use('/internal/presence', principals.guard('network.presence.read'), presence.internal);
const server = http.createServer(app);

const events = async (subject) => (await db.prepare('SELECT envelope FROM network_event_outbox ORDER BY id').all())
    .map((r) => r.envelope).filter((e) => e.event_type === 'network.presence.changed' && (!subject || e.payload.subject === subject));
const serviceToken = (cap = 'network.presence.read') => {
    // The guard verifies against the real clock, not the fake presence clock.
    const t = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({
        iss: config.jwt.issuer, sub: 'svc:chat', actor_type: 'service', aud: ['openvibe.network'], cap: [cap],
        iat: t, exp: t + 300, jti: `tok_${crypto.randomBytes(12).toString('hex')}`,
    }, keys.privateKey);
};

(async () => {
    await new Promise((r) => edgeServer.listen(0, '127.0.0.1', r));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const edgeBase = `http://127.0.0.1:${edgeServer.address().port}`;
    config.services.live.internalUrl = edgeBase;
    config.services.chat.internalUrl = edgeBase;
    const base = `http://127.0.0.1:${server.address().port}`;
    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const call = (method, p, { body, headers = {} } = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, cache: r.headers.get('cache-control'), body: await r.json().catch(() => null) }));
    const heartbeat = async (id, body = {}) => call('POST', '/api/v1/me/presence/heartbeat', { body, headers: await as(id) });
    const get = async (id, subjects) => call('GET', `/api/v1/presence?subjects=${subjects.map(encodeURIComponent).join(',')}`, { headers: await as(id) });
    const bySubject = (body) => Object.fromEntries((body.presence || []).map((p) => [p.subject, p]));
    const validEvent = (e) => {
        const ev = validate('events.event-envelope@1', e);
        if (!ev.valid) console.error('envelope:', JSON.stringify(e), JSON.stringify(ev.errors));
        assert.ok(ev.valid, JSON.stringify(ev.errors));
        const pv = validate('network.presence.changed@1', e.payload);
        if (!pv.valid) console.error('payload:', JSON.stringify(e.payload), JSON.stringify(pv.errors));
        assert.ok(pv.valid, JSON.stringify(pv.errors));
        assert.deepStrictEqual([e.source, e.visibility, e.subject], ['network', 'internal', { type: 'user', id: e.payload.subject }]);
        assert.ok(!('invisible' === e.payload.state));
        return true;
    };

    // ── The network's "who is online" strip is filled from this same heartbeat ──
    // The person and the site their tab runs on (the request's Origin); a bot is left out. Kept in memory only.
    {
        const seenStore = require('../server/frame/seen');
        seenStore.reset();
        const beatWith = (headers) => call('POST', '/api/v1/me/presence/heartbeat', { body: {}, headers });
        const UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130';
        const beatAnn = await beatWith({ ...(await as(1)), origin: 'https://openvibe.live', 'user-agent': UA });
        assert.strictEqual(beatAnn.status, 200);
        const first = seenStore.snapshot(NOW);
        assert.strictEqual(first.members.get(ANN).site, 'live', 'the site comes from the Origin');
        await beatWith({ ...(await as(2)), origin: 'https://openvibe.games', 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' });
        assert.ok(!seenStore.snapshot(NOW).members.has(BOB), 'a bot heartbeat is not a person online');
        const noOrigin = await beatWith({ ...(await as(3)), 'user-agent': UA });
        assert.strictEqual(noOrigin.status, 200);
        assert.strictEqual(seenStore.snapshot(NOW).members.get(CAT).site, null, 'no Origin: counted, with no site named');
        seenStore.reset();
    }

    // ── The people who may see: self and the people who follow you; a stranger never ──
    for (const id of [1, 2, 3, 4]) { const hb = await heartbeat(id); assert.strictEqual(hb.status, 200, `heartbeat ${id}: ${JSON.stringify(hb.body)}`); }
    let r = await get(1, [ANN, BOB, CAT, DAN]);
    assert.strictEqual(r.status, 200);
    let seen = bySubject(r.body);
    assert.deepStrictEqual(Object.keys(seen).sort(), [ANN, BOB].sort(), 'self and Bob, who follows Ann; never the stranger');
    assert.strictEqual(seen[BOB].state, 'online');
    assert.strictEqual(seen[BOB].live, true, 'Live makes live true');
    assert.ok(!seen[CAT], 'a shared DM conversation alone is not Cat choosing Ann');
    assert.ok(r.cache.includes('private'), 'private cache');
    assert.ok((await events()).every(validEvent), 'every event validates');
    r = await get(4, [ANN, BOB, CAT]);
    assert.deepStrictEqual(r.body.presence, [], 'Dan follows Bob and opened an empty DM with him; Bob chose neither: no status');
    r = await call('GET', `/internal/presence?for=${DAN}&subjects=${BOB}`, { headers: { authorization: `Bearer ${serviceToken()}` } });
    assert.deepStrictEqual(r.body.presence, [], 'Chat gets nothing for him either');
    assert.strictEqual(dmCalls.length, 0, 'Chat is never asked: a conversation anyone can open grants nothing');
    seen = bySubject((await get(2, [ANN])).body);
    assert.deepStrictEqual(Object.keys(seen), [], 'Bob follows Ann; that does not show Bob her status');
    seen = bySubject((await get(2, [DAN])).body);
    assert.strictEqual(seen[DAN].state, 'online', 'Dan follows Bob, so Dan shares his status with Bob');

    // ── Mutual friends see each other; a friend request one way does not ──
    const friend = (a, b, active = 1) => db.prepare(`INSERT INTO user_friends (user_subject, friend_subject, active) VALUES (?, ?, ?)
        ON CONFLICT (user_subject, friend_subject) DO UPDATE SET active = excluded.active`).run(a, b, active);
    await friend(DAN, CAT);
    assert.deepStrictEqual((await get(4, [CAT])).body.presence, [], 'Dan asked Cat; a request is not a friendship');
    assert.deepStrictEqual((await get(3, [DAN])).body.presence, [], 'nor the other way');
    await friend(CAT, DAN);
    assert.strictEqual(bySubject((await get(4, [CAT])).body)[CAT].state, 'online', 'mutual friends see each other');
    assert.strictEqual(bySubject((await get(3, [DAN])).body)[DAN].state, 'online');
    await friend(CAT, DAN, 0);
    assert.deepStrictEqual((await get(4, [CAT])).body.presence, [], 'unfriending ends it');

    // ── A block hides you from the person you blocked, whatever else connects you ──
    // A block ends the follows and the friendship (identity/blocks.js), and each path here checks the block itself.
    const blocks = require('../server/identity/blocks');
    const followsMod = require('../server/identity/follows');
    const followActive = async (from, to) => !!(await db.prepare(`SELECT active FROM user_follows WHERE follower_subject = ? AND target_type = 'channel' AND target_id = ?`).get(from, to) || {}).active;
    await blocks.setBlock(db, BOB, ANN, true);
    assert.strictEqual(await followActive(BOB, ANN), false, 'the block ended Bob\'s follow of Ann');
    assert.deepStrictEqual((await get(1, [BOB])).body.presence, [], 'Bob follows Ann, then blocks her: she no longer sees him');
    r = await call('GET', `/internal/presence?for=${ANN}&subjects=${BOB}`, { headers: { authorization: `Bearer ${serviceToken()}` } });
    assert.deepStrictEqual(r.body.presence, [], 'nor does Chat on her behalf');
    await db.prepare(`UPDATE user_follows SET active = 1 WHERE follower_subject = ? AND target_type = 'channel' AND target_id = ?`).run(BOB, ANN);
    assert.deepStrictEqual((await get(1, [BOB])).body.presence, [], 'a follow row left beside a block shows nothing');
    await db.prepare(`UPDATE user_follows SET active = 0 WHERE follower_subject = ? AND target_type = 'channel' AND target_id = ?`).run(BOB, ANN);
    await follow(CAT, ANN);
    assert.strictEqual(bySubject((await get(1, [CAT])).body)[CAT].state, 'online', 'Cat follows Ann: Ann sees her');
    await blocks.setBlock(db, CAT, ANN, true);
    seen = bySubject((await get(1, [ANN, BOB, CAT])).body);
    assert.deepStrictEqual(Object.keys(seen), [ANN], 'Cat follows Ann and blocked her: only Ann herself');
    await friend(CAT, DAN); await friend(DAN, CAT);
    await db.prepare(`INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)`).run(CAT, DAN);
    assert.deepStrictEqual((await get(4, [CAT])).body.presence, [], 'a friendship row left beside a block shows nothing');
    assert.deepStrictEqual((await get(3, [DAN])).body.presence, [], 'Cat blocked Dan: she does not see him either, friendship row or not');
    r = await call('GET', `/internal/presence?for=${CAT}&subjects=${DAN}`, { headers: { authorization: `Bearer ${serviceToken()}` } });
    assert.deepStrictEqual(r.body.presence, [], 'nor does Chat on her behalf');
    await follow(DAN, CAT);
    assert.deepStrictEqual((await get(3, [DAN])).body.presence, [], 'Dan follows the person who blocked him: she still does not see him');
    await db.prepare(`UPDATE user_follows SET active = 0 WHERE follower_subject = ? AND target_type = 'channel' AND target_id = ?`).run(DAN, CAT);
    await db.prepare(`DELETE FROM user_blocks WHERE blocker_subject = ? AND blocked_subject = ?`).run(CAT, DAN);
    await friend(CAT, DAN, 0); await friend(DAN, CAT, 0);
    await blocks.setBlock(db, BOB, ANN, false);
    await blocks.setBlock(db, CAT, ANN, false);
    seen = bySubject((await get(1, [ANN, BOB, CAT])).body);
    assert.deepStrictEqual(Object.keys(seen), [ANN], 'unblocking does not bring the ended follows back');
    await followsMod.setFollow(db, BOB, 'channel', ANN, true, { emit: false });
    await followsMod.setFollow(db, CAT, 'channel', ANN, true, { emit: false });
    seen = bySubject((await get(1, [ANN, BOB, CAT])).body);
    assert.deepStrictEqual(Object.keys(seen).sort(), [ANN, BOB, CAT].sort(), 'once they follow Ann again, she sees them');

    // ── Away after 10 minutes without input, offline after 3 minutes without a heartbeat ──
    NOW = T0 + 10 * MIN + 1000;
    assert.strictEqual((await heartbeat(2, { idle: true })).status, 200);
    const bobRow = await db.prepare('SELECT last_active_at FROM person_presence WHERE subject_id = ?').get(BOB);
    assert.strictEqual(bobRow.last_active_at, new Date(T0).toISOString(), 'an idle heartbeat leaves last_active_at alone');
    seen = bySubject((await get(1, [BOB])).body);
    assert.strictEqual(seen[BOB].state, 'away');
    NOW = T0 + 12 * MIN + 2000;
    seen = bySubject((await get(1, [BOB])).body);
    assert.strictEqual(seen[BOB].state, 'away', 'two minutes without a heartbeat is fading, not gone');
    NOW = T0 + 13 * MIN + 2000;
    seen = bySubject((await get(1, [BOB])).body);
    assert.strictEqual(seen[BOB].state, 'offline', 'three minutes without a heartbeat');
    NOW = T0 + 14 * MIN;
    await heartbeat(2);
    seen = bySubject((await get(1, [BOB])).body);
    assert.strictEqual(seen[BOB].state, 'online', 'a fresh heartbeat comes back');

    // ── Invisible: absent for everyone else, visible as invisible to itself, event says offline ──
    NOW = T0 + 15 * MIN;
    await heartbeat(3);
    r = await call('PUT', '/api/v1/me/presence', { body: { state: 'invisible', status_text: 'Hidden', emoji: '🫥' }, headers: await as(3) });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.state, 'invisible', 'the owner still sees the chosen state');
    assert.strictEqual(r.body.status_text, 'Hidden');
    seen = bySubject((await get(1, [CAT])).body);
    assert.deepStrictEqual(seen, {}, 'invisible is not disclosed to a person Cat follows');
    seen = bySubject((await get(3, [CAT])).body);
    assert.strictEqual(seen[CAT].state, 'invisible');
    const catEvents = await events(CAT);
    const invisible = catEvents[catEvents.length - 1];
    assert.strictEqual(invisible.payload.state, 'offline');
    assert.strictEqual(invisible.payload.status_text, null);
    assert.strictEqual(invisible.payload.emoji, null);
    validEvent(invisible);
    // A service asking for Cat herself is not Cat: it reads offline with no status line, never Invisible.
    const asService = async (viewer, subjects) => bySubject((await call('GET', `/internal/presence?for=${viewer}&subjects=${subjects.join(',')}`, { headers: { authorization: `Bearer ${serviceToken()}` } })).body);
    for (const subjects of [[CAT], [CAT, DAN]]) {
        const own = (await asService(CAT, subjects))[CAT];
        assert.deepStrictEqual([own.state, own.status_text, own.emoji, own.live], ['offline', null, null, false], `Chat reads Cat (${subjects.length} asked) as everyone does`);
    }

    // ── show_status off reads as offline too, but invisible already hides the row ──
    await call('PUT', '/api/v1/me/presence', { body: { state: 'auto', show_status: false, status_text: 'Off' }, headers: await as(2) });
    seen = bySubject((await get(1, [BOB])).body);
    assert.deepStrictEqual(seen, {}, 'show_status off is not disclosed');
    seen = await asService(BOB, [BOB]);
    assert.deepStrictEqual([seen[BOB].state, seen[BOB].status_text, seen[BOB].live], ['offline', null, false], 'nor to a service asking for Bob himself');
    await call('PUT', '/api/v1/me/presence', { body: { show_status: true }, headers: await as(2) });

    // ── The event is debounced: a change inside 30 s waits, the flusher sends the standing view ──
    NOW = T0 + 15 * MIN;
    await heartbeat(1);
    const before = (await events(ANN)).length;
    r = await call('PUT', '/api/v1/me/presence', { body: { state: 'dnd', status_text: 'Heads down', emoji: '🔕' }, headers: await as(1) });
    assert.strictEqual(r.body.state, 'dnd');
    assert.strictEqual((await asService(ANN, [ANN]))[ANN].state, 'dnd', 'Chat reads Ann\'s DND to mute her pings');
    {
        const at = NOW;
        NOW = at + 4 * MIN;
        const own = (await asService(ANN, [ANN]))[ANN];
        assert.deepStrictEqual([own.state, own.status_text], ['dnd', null], 'her chosen DND outlasts the heartbeat for Chat; the status line does not');
        NOW = at;
    }
    assert.strictEqual((await events(ANN)).length, before + 1, 'the first change outside the window is announced at once');
    const changedAt = NOW + 1000;
    NOW = changedAt;
    r = await call('PUT', '/api/v1/me/presence', { body: { status_text: 'Back to it' }, headers: await as(1) });
    assert.strictEqual(r.body.status_text, 'Back to it');
    assert.strictEqual((await events(ANN)).length, before + 1, 'inside the debounce window: no event yet');
    await presence.flushDue(changedAt + 29 * 1000);
    assert.strictEqual((await events(ANN)).length, before + 1, 'the window has not opened for this change yet');
    NOW = changedAt + 31 * 1000;
    await presence.flushDue(NOW);
    const annEvents = await events(ANN);
    assert.strictEqual(annEvents.length, before + 2, 'the flusher announces the change');
    assert.deepStrictEqual([annEvents.at(-1).payload.state, annEvents.at(-1).payload.status_text, annEvents.at(-1).payload.emoji], ['dnd', 'Back to it', '🔕']);
    validEvent(annEvents.at(-1));
    const afterFlush = (await events(ANN)).length;
    await presence.flushDue(NOW + 60 * 1000);
    assert.strictEqual((await events(ANN)).length, afterFlush, 'nothing pending is sent twice');

    // ── Validation: the chosen state, one emoji, 80 characters, known fields ──
    const bad = [
        [{}, 'presence.empty'], [{ state: 'online' }, 'presence.bad_state'], [{ status_text: 'x'.repeat(81) }, 'presence.status_too_long'],
        [{ emoji: '😀😀' }, 'presence.one_emoji'], [{ show_status: 'yes' }, 'presence.bad_show_status'], [{ last_seen: 'x' }, 'presence.unknown_field'],
    ];
    for (const [body, code] of bad) {
        r = await call('PUT', '/api/v1/me/presence', { body, headers: await as(1) });
        assert.strictEqual(r.status, 400, JSON.stringify(body));
        assert.strictEqual(r.body.error, code);
    }
    r = await call('PUT', '/api/v1/me/presence', { body: { state: 'auto' } });
    assert.strictEqual(r.status, 401, 'signed in only');

    // ── The internal read needs network.presence.read and answers for one person ──
    r = await call('GET', `/internal/presence?for=${ANN}&subjects=${BOB},${CAT},${DAN}`, { headers: { authorization: `Bearer ${serviceToken()}` } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(bySubject(r.body)).sort(), [BOB].sort(), 'Chat gets only what Ann may see (Cat is invisible)');
    r = await call('GET', `/internal/presence?for=${ANN}&subjects=${BOB}`, { headers: { authorization: `Bearer ${serviceToken('network.blocks.read')}` } });
    assert.strictEqual(r.status, 403, 'another capability is refused');
    r = await call('GET', `/internal/presence?for=ann&subjects=${BOB}`, { headers: { authorization: `Bearer ${serviceToken()}` } });
    assert.strictEqual(r.status, 400);

    // ── A malformed or oversized subject list is refused ──
    r = await get(1, ['ann']);
    assert.strictEqual(r.status, 400);
    r = await call('GET', `/api/v1/presence?subjects=${Array.from({ length: 101 }, (_, i) => BOB.replace(/.$/, String.fromCharCode(65 + (i % 26)))).join(',')}`, { headers: await as(1) });
    assert.strictEqual(r.status, 400);

    // ── While Live is down, its list is asked at most once in 30 s, and callers at the same moment share one read ──
    {
        let liveCalls = 0;
        let answer = 'ok';
        let release = null;
        const stubFetch = async () => {
            liveCalls++;
            if (release) await new Promise((r) => { const go = release; release = null; go(r); });
            if (answer === 'throw') throw new Error('connect ECONNREFUSED');
            if (answer === 'error') return { ok: false, status: 502, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => ({ streams: answer === 'ok' ? [{ user_id: 2, is_live: 1 }] : [] }) };
        };
        let clock = T0;
        const source = createPresence({ db, requireAuth, guard: principals.guard, config, fetchImpl: stubFetch, now: () => clock }).streamingSubjects;
        assert.ok((await source()).has(BOB), 'Live answers: Bob is live');
        assert.strictEqual(liveCalls, 1);
        assert.ok((await source()).has(BOB));
        assert.strictEqual(liveCalls, 1, 'inside 30 s the cached list answers');

        clock += 31 * 1000; answer = 'error';
        assert.ok((await source()).has(BOB), 'Live answers an error: the last list stays');
        assert.strictEqual(liveCalls, 2);
        clock += 1000;
        assert.ok((await source()).has(BOB));
        assert.strictEqual(liveCalls, 2, 'after an error Live is not asked again within 30 s');

        clock += 31 * 1000; answer = 'throw';
        const many = await Promise.all([source(), source(), source()]);
        assert.ok(many.every((set) => set.has(BOB)), 'Live does not answer: the last list stays');
        assert.strictEqual(liveCalls, 3, 'three callers at once share one read');
        clock += 1000;
        await source();
        assert.strictEqual(liveCalls, 3, 'after no answer Live is not asked again within 30 s');

        // A read that waits: callers who come while it is under way get its answer, not one of their own.
        clock += 31 * 1000; answer = 'none';
        let opened;
        const gate = new Promise((r) => { opened = r; });
        release = (r) => gate.then(r);
        const first = source();
        const second = source();
        await new Promise((r) => setImmediate(r));
        assert.strictEqual(liveCalls, 4, 'one read under way');
        opened();
        const [a, b] = await Promise.all([first, second]);
        assert.strictEqual(liveCalls, 4, 'the second caller waited for the same read');
        assert.ok(!a.has(BOB) && !b.has(BOB), 'Live answers again: the new list is used');
        clock += 31 * 1000; answer = 'ok';
        assert.ok((await source()).has(BOB), 'after 30 s Live is asked again');
        assert.strictEqual(liveCalls, 5);
    }

    console.log('presence: all checks passed');
})().finally(async () => {
    await new Promise((r) => server.close(r));
    await new Promise((r) => edgeServer.close(r));
}).catch((err) => { console.error(err); process.exit(1); });
})().catch((err) => { console.error(err); process.exit(1); });
