'use strict';
// Creator analytics (roadmap WS-E task 6; Contracts 0.68.0): live.stream.ended events become per-stream rows
// (counts only; a redelivery replaces), the public sees streams, minutes and peak viewers, the creator and
// services with network.analytics.creator.read see the rest, and nothing stored names a viewer, chatter or IP.
//   node test/creator-analytics.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { ids, validate } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer } = require('../server/notifications/events-consumer');
const creators = require('../server/analytics/creators');

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-creator-analytics-'));
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await require('../server/identity/principals').ensureSchema(db);
for (const c of ['live', 'tools']) await db.prepare('UPDATE oauth_clients SET client_secret = ? WHERE client_id = ?').run(`${c}-secret`, c);
const CAROL = ids.newId('user'), DAVE = ids.newId('user');
await db.prepare('INSERT INTO users (id, username, password_hash, subject_id, role) VALUES (20, ?, ?, ?, ?), (21, ?, ?, ?, ?)').run('carol', 'x', CAROL, 'streamer', 'dave', 'x', DAVE, 'user');

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const { signToken } = require('../server/auth/routes');
const SECRET = 's'.repeat(40);
const consumer = await createEventsConsumer({ db, notifications: new NotificationService(db), secrets: SECRET, log: { log() {}, warn() {}, error() {} } });
const app = express();
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use(require('cookie-parser')());
app.use(express.urlencoded({ extended: true }));
app.use('/oauth', require('../server/auth/oauth-routes'));
app.use('/internal/events', consumer.router);
app.use('/api/v1/creators', creators.router({ fullGuard: require('../server/identity/principals').guard('network.analytics.creator.read', { legacy: false }) }));
const server = http.createServer(app);

const ended = (streamId, startedAt, minutes, stats, who = CAROL) => ({
    event_id: ids.newId('event'), event_type: 'live.stream.ended', version: 1, source: 'live',
    actor: { type: 'user', id: who }, subject: { type: 'stream', id: String(streamId), revision: 2 }, visibility: 'public', priority: 'important',
    occurred_at: new Date().toISOString(),
    payload: { stream_id: streamId, channel: { username: 'carol', display_name: 'Carol', url: 'https://openvibe.live/@carol', subject: { type: 'user', id: who } }, title: `Stream ${streamId}`, category: null, protocol: 'rtmp', is_nsfw: false,
        started_at: startedAt, ended_at: new Date(Date.parse(startedAt) + minutes * 60000).toISOString(), duration_seconds: minutes * 60, ...(stats ? { stats } : {}) },
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const deliver = async (event) => { const raw = JSON.stringify({ event, seq: 1 }); const res = await fetch(`${base}/internal/events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signDeliveryHeaders(raw, SECRET) }, body: raw }); return res.json(); };
    const call = (p, headers = {}) => fetch(base + p, { headers }).then(async (r) => ({ status: r.status, cache: r.headers.get('cache-control'), body: await r.json() }));
    const svc = async (client) => (await (await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: client, client_secret: `${client}-secret`, audience: 'openvibe.network' }) })).json()).access_token;
    try {
        const day = (h) => new Date(Date.now() - h * 3600000).toISOString();
        const e1 = ended(501, day(30), 60, { peak_viewers: 12, avg_viewers: 6.5, unique_chatters: 4, messages: 120, watch_minutes: 300 });
        assert.strictEqual((await deliver(e1)).outcome, 'analytics:recorded');
        assert.strictEqual((await deliver(ended(502, day(2), 30, { peak_viewers: 20, avg_viewers: 10, unique_chatters: 9, messages: 200, watch_minutes: 250 }))).outcome, 'analytics:recorded');
        assert.strictEqual((await deliver(ended(503, day(1), 15))).outcome, 'analytics:recorded', 'an ended stream without stats still counts');
        assert.strictEqual((await deliver({ ...ended(501, day(30), 60, { peak_viewers: 12, avg_viewers: 6.5, unique_chatters: 4, messages: 120, watch_minutes: 300 }) })).outcome, 'analytics:recorded', 'a new event for the same stream replaces it');
        assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM creator_streams').get()).n, 3);
        assert.strictEqual((await deliver({ ...ended(504, day(1), 5), source: 'media' })).outcome, 'ignored:source');

        // Public: streams, minutes, peak. No audience figures.
        let r = await call('/api/v1/creators/carol/analytics?days=30');
        assert.strictEqual(r.status, 200);
        assert.ok(validate('network.creator-analytics-result@1', r.body).valid, JSON.stringify(validate('network.creator-analytics-result@1', r.body).errors));
        assert.deepStrictEqual([r.body.full, r.body.totals], [false, { streams: 3, stream_seconds: 6300, peak_viewers: 20 }]);
        assert.ok(!r.body.streams.some((s) => 'messages' in s || 'unique_chatters' in s));
        assert.match(r.cache, /private/, 'mutable handles cannot retain analytics after reassignment');
        assert.match((await call(`/api/v1/creators/${CAROL}/analytics?days=30`)).cache, /public/, 'immutable public aggregates remain cacheable');
        assert.strictEqual(r.body.daily.reduce((n, d) => n + d.streams, 0), 3);

        // The creator, and Live's service token: full figures. Another person: public only. A service without the grant: refused.
        const creatorTok = { authorization: `Bearer ${signToken(await db.prepare('SELECT * FROM users WHERE id = 20').get(), keys.privateKey, config)}` };
        r = await call(`/api/v1/creators/${CAROL}/analytics`, creatorTok);
        assert.deepStrictEqual([r.body.full, r.body.totals.messages, r.body.totals.unique_chatters, r.body.totals.watch_minutes], [true, 320, 13, 550]);
        assert.strictEqual(r.body.totals.avg_viewers, Math.round(((6.5 * 3600 + 10 * 1800) / 6300) * 10) / 10, 'duration-weighted average');
        assert.match(r.cache, /private/);
        r = await call('/api/v1/creators/carol/analytics', { authorization: `Bearer ${signToken(await db.prepare('SELECT * FROM users WHERE id = 21').get(), keys.privateKey, config)}` });
        assert.strictEqual(r.body.full, false);
        r = await call('/api/v1/creators/carol/analytics', { authorization: `Bearer ${await svc('live')}` });
        assert.strictEqual(r.body.full, true);
        assert.strictEqual((await call('/api/v1/creators/carol/analytics', { authorization: `Bearer ${await svc('tools')}` })).status, 403);
        assert.strictEqual((await call('/api/v1/creators/nobody/analytics')).status, 404);

        // Privacy (ADR-021): the table holds counts and the creator's subject only.
        const cols = (await db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?").all('creator_streams')).map((c) => c.name);
        assert.deepStrictEqual(cols, creators.COLUMNS);
        assert.ok(!cols.some((c) => /ip|viewer_id|chatter_id|user_id|follower/.test(c)), 'no viewer, chatter or IP column');

        // A merged account's analytics are not public under its old subject.
        const ERIN = ids.newId('user');
        await db.prepare('INSERT INTO users (id, username, password_hash, subject_id, role, merged_into) VALUES (22, ?, ?, ?, ?, 21)').run('erin', 'x', ERIN, 'user');
        assert.strictEqual((await deliver(ended(601, day(3), 10, { peak_viewers: 3 }, ERIN))).outcome, 'analytics:recorded');
        assert.strictEqual((await call(`/api/v1/creators/${ERIN}/analytics`)).status, 404, 'a merged subject answers 404');

        // Erasure: the streamer's rows go in the erasure transaction, the old subject answers 404 (also to a service),
        // and an ended stream that arrives late keeps nothing.
        const accounts = require('../server/identity/account-data');
        const carol = await db.prepare('SELECT * FROM users WHERE id = 20').get();
        const request = await accounts.scheduleDeletion(db, carol, { auth_time: Date.now() / 1000 }, 'carol');
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(request.body.deletion_id);
        const erased = await accounts.erase(db, work, { now: Date.parse(work.delete_after) });
        assert.strictEqual(erased.creator_streams, 3, 'the three streams are erased with the account');
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM creator_streams WHERE creator_subject = ?').get(CAROL)).n), 0);
        assert.strictEqual((await call(`/api/v1/creators/${CAROL}/analytics?days=30`)).status, 404, 'the old subject answers 404');
        assert.strictEqual((await call(`/api/v1/creators/${CAROL}/analytics`, { authorization: `Bearer ${await svc('live')}` })).status, 404);
        assert.strictEqual((await deliver(ended(505, day(1), 20, { peak_viewers: 7 }))).outcome, 'ignored:erased', 'a late event keeps nothing');
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM creator_streams WHERE creator_subject = ?').get(CAROL)).n), 0);

        // Rows an older release left for a tombstone (it erased without this table) go: on the next recorded stream,
        // and by migration 0139 for accounts erased before this release.
        const leftover = db.prepare(`INSERT INTO creator_streams (stream_id, creator_subject, title, started_at, ended_at, duration_seconds, peak_viewers, received_at)
            VALUES (?, ?, 'old', ?, ?, 60, 4, ?)`);
        await leftover.run(701, CAROL, day(5), day(4), day(4));
        assert.strictEqual((await deliver(ended(602, day(1), 10, { peak_viewers: 2 }, DAVE))).outcome, 'analytics:recorded');
        assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM creator_streams WHERE creator_subject = ?').get(CAROL)).n), 0, 'the prune takes a tombstone\'s rows');
        await leftover.run(702, CAROL, day(5), day(4), day(4));
        await db.exec(fs.readFileSync(path.join(__dirname, '../migrations/0139_creator_streams_erased.sql'), 'utf8'));
        assert.deepStrictEqual((await db.prepare('SELECT stream_id FROM creator_streams ORDER BY stream_id').all()).map((x) => Number(x.stream_id)), [601, 602],
            'the migration takes only a tombstone\'s rows');

        // The history import from Live's tables used to be exercised here through the one-time
        // scripts/creator-analytics-backfill.js (retired in plan T2); creator_streams is built from
        // live.stream.ended events, which is what the assertions above cover.
    } finally {
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('creator analytics: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
