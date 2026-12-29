'use strict';

const assert = require('node:assert/strict');
const { randomUUID, generateKeyPairSync } = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const { newUserSubjectId } = require('../server/identity/subjects');
const { guard } = require('../server/identity/principals');
const store = require('../server/analytics/p1-store');
const analytics = require('../server/analytics/p1-routes');

const NOW = Date.parse('2026-12-19T12:30:00.000Z');
const ISSUER = 'https://openvibe.network';
const LIVE = 'openvibe.live';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const hash = (n) => n.toString(16).padStart(64, '0');
const event = (extra = {}) => ({
    id: randomUUID(), time: '2026-12-19T12:00:00.000Z', site: LIVE, route: '/live-{id}/:channel', method: 'GET',
    status: 200, duration_ms: 20, bytes: 500, kind: 'page', client_class: 'browser', device_class: 'mobile',
    referrer_host: 'openvibe.network', utm: { source: 'test_fixture' }, country: 'US',
    visitor: hash(819), session: randomUUID(), account: null, anonymous: false, ...extra,
});
const token = (service, cap, audience = 'openvibe.network') => {
    const now = Math.floor(Date.now() / 1000);
    return serviceAuth.signServiceToken({ iss: ISSUER, sub: `svc:${service}`, actor_type: 'service', aud: [audience],
        cap: [cap], iat: now, exp: now + 300, jti: `tok_${randomUUID().replaceAll('-', '')}` }, keys.privateKey);
};

(async () => {
    const db = getDb();
    const owner = globalThis.__ovNetworkAsOwner;
    await owner((ob) => store.rotate(ob, NOW));
    assert.equal(await db.prepare("SELECT count(*) FROM pg_inherits WHERE inhparent = 'analytics_p1_events'::regclass").pluck().get(), 31);
    const authCap = 'network.account.export.contribute'; // fixture only; P1's new production capability is deliberately absent on this pin.
    const live = token('live', authCap);
    const other = token('chat', authCap);
    const wrongScope = token('live', 'network.account.deletion.confirm');
    const sources = analytics.parseSourceSites(JSON.stringify({ 'svc:live': [LIVE], 'svc:network': ['openvibe.network'] }));
    assert.throws(() => analytics.parseSourceSites(JSON.stringify({ 'svc:live': [LIVE], 'svc:chat': [LIVE] })));
    assert.equal(analytics.configure({}, { db: {} }, { makeGuard() { throw new Error('must not initialize'); } }), null);
    assert.equal(analytics.configure({ NETWORK_ANALYTICS_P1: '1' }, { db: {} }, { makeGuard() { throw new Error('must not initialize'); } }), null);

    const app = express();
    Object.assign(app.locals, { db, config: { jwt: { issuer: ISSUER } }, publicKey: keys.publicKey });
    let ready = false;
    app.use(analytics.MOUNT, analytics.routes({ guard: guard(authCap), sources, clock: () => NOW,
        publicSummary: true, accountEnabled: true, ready: () => ready }));
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
        const base = `http://127.0.0.1:${server.address().port}${analytics.MOUNT}`;
        const send = (events, bearer = live, contentType = 'application/json') => fetch(base + '/ingest', {
            method: 'POST', headers: { 'Content-Type': contentType, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
            body: JSON.stringify({ events }),
        });
        assert.equal((await send([event()])).status, 503);
        ready = true;
        assert.equal((await send([event()], null)).status, 401);
        assert.equal((await send([event()], wrongScope)).status, 403);
        const personBearer = jwt.sign({ sub: '10000', subject_id: newUserSubjectId(), role: 'user' }, keys.privateKey,
            { algorithm: 'RS256', issuer: ISSUER, audience: 'openvibe.network', expiresIn: '5m' });
        assert.ok([401, 403].includes((await send([event()], personBearer)).status), 'a signed person bearer is not a service grant');
        assert.equal((await send([event()], other)).status, 403);
        assert.equal((await send([event({ site: 'openvibe.network' })])).status, 403);
        assert.equal((await send([event()], live, 'text/plain')).status, 415);
        assert.equal((await send([event({ route: 'a'.repeat(store.MAX_BODY) })])).status, 413);
        assert.equal((await send(Array.from({ length: 101 }, () => event()))).status, 400);
        for (const invalid of [
            { time: '2026-12-20T12:00:00.000Z' }, { time: '2026-11-19T23:59:59.999Z' },
            { utm: { source: 'two words not sent by SDK' } }, { country: 'XX' },
            { referrer_host: '127.0.0.1' }, { extra: 'unrecognized' }, { visitor: 'no digest' }, { anonymous: true },
        ]) assert.equal((await send([event(), event(invalid)])).status, 400, 'invalid batches do not partially commit');
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_events').pluck().get(), 0);

        const person = await db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES ('analyticsfixture', 'x', ?) RETURNING *").get(newUserSubjectId());
        const views = [1, 2, 3, 4, 5].map((n) => event({ visitor: hash(n), account: n === 1 ? person.subject_id : null }));
        const sameVisitorOtherHour = event({ time: '2026-12-19T11:23:00.000Z', visitor: hash(1) });
        const oldDay = event({ time: '2026-12-18T23:59:59.999Z' });
        const botViews = [15, 16, 17, 18].map((n) => event({ client_class: 'bot', visitor: hash(n) }));
        const others = [event({ kind: 'asset' }), event({ status: 404 }), event({ method: 'HEAD' })];
        const anon = (extra) => event({ anonymous: true, visitor: null, session: null, account: null, referrer_host: null, utm: {}, ...extra });
        const anonViews = Array.from({ length: 5 }, () => anon());
        const anonAsset = anon({ kind: 'asset' });
        const input = [...views, sameVisitorOtherHour, oldDay, ...botViews, ...others, ...anonViews, anonAsset, views[0]];
        // Fail after the receipt and raw insert have been attempted. The same IDs must remain retryable.
        const ddl = globalThis.__ovNetworkDdl;
        await ddl('ALTER TABLE analytics_p1_rollups ADD CONSTRAINT analytics_p1_test_failure CHECK (requests = 0)');
        try {
            assert.equal((await send(input)).status, 503);
            assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_events').pluck().get(), 0);
            assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_receipts').pluck().get(), 0);
        } finally {
            await ddl('ALTER TABLE analytics_p1_rollups DROP CONSTRAINT analytics_p1_test_failure');
        }
        const results = await Promise.all([send(input), send(input)]);
        assert.deepEqual(results.map((r) => r.status), [202, 202]);
        const bodies = await Promise.all(results.map((r) => r.json()));
        assert.deepEqual(bodies.sort((a, b) => a.accepted - b.accepted), [
            { accepted: 0, duplicates: input.length, dropped: 0 },
            { accepted: input.length - 1, duplicates: 1, dropped: 0 },
        ]);
        const acrossDay = await send([{ ...views[1], time: oldDay.time }]);
        assert.deepEqual(await acrossDay.json(), { accepted: 0, duplicates: 1, dropped: 0 }, 'receipt ignores retry UTC-day changes');
        const anonReplay = await send([anonViews[0]]);
        assert.deepEqual(await anonReplay.json(), { accepted: 0, duplicates: 1, dropped: 0 }, 'a re-sent anonymous opt-out event counts once');
        const anonOptOut = await db.prepare('SELECT anonymous, account, visitor, session, referrer_host, utm FROM analytics_p1_events WHERE id = ?').get(anonViews[0].id);
        assert.deepEqual(anonOptOut, { anonymous: true, account: null, visitor: null, session: null, referrer_host: null, utm: {} }, 'an opt-out is kept anonymous with no stored user id');

        const agg = await fetch(base + '/summary?days=2');
        assert.equal(agg.status, 200);
        assert.equal(agg.headers.get('Access-Control-Allow-Origin'), '*');
        const aggregate = await agg.json();
        const [yesterday, today] = aggregate.buckets;
        assert.equal(yesterday.complete, true);
        assert.equal(today.complete, false);
        assert.equal(today.elapsed_seconds, 45000);
        assert.equal(today.period_seconds, 86400);
        assert.equal(today.start, '2026-12-19T00:00:00.000Z');
        const fromLive = (bucket) => bucket.sites.find((s) => s.site === LIVE);
        assert.deepEqual(fromLive(today), { site: LIVE, non_bot: { requests: 15, page_views: 11, visitors: 5, anonymous_requests: 6 }, bot: { requests: null, page_views: null, visitors: null, anonymous_requests: null } });
        assert.deepEqual(fromLive(yesterday).non_bot, { requests: null, page_views: null, visitors: null, anonymous_requests: null });
        assert.equal(JSON.stringify(aggregate).includes(person.subject_id), false);
        assert.equal(JSON.stringify(aggregate).includes(hash(1)), false);
        const hourly = await (await fetch(base + '/summary?days=1&granularity=hour')).json();
        assert.equal(hourly.buckets.length, 13);
        assert.deepEqual(fromLive(hourly.buckets[12]).non_bot, { requests: 14, page_views: 10, visitors: 5, anonymous_requests: 6 });
        assert.equal(hourly.buckets[12].complete, false);
        assert.equal(hourly.buckets[12].elapsed_seconds, 1800);
        for (const query of ['?days=31', '?granularity=hour&days=3', '?account=fixture', '?days=1&days=2']) {
            assert.equal((await fetch(base + '/summary' + query)).status, 400);
        }
        const anonStored = await db.prepare('SELECT visitor, session, account, referrer_host, utm FROM analytics_p1_events WHERE id = ?').get(anonAsset.id);
        assert.deepEqual(anonStored, { visitor: null, session: null, account: null, referrer_host: null, utm: {} });
        const privateExport = await accounts.networkPart(db, person.id);
        const own = privateExport.files.find((f) => f.name === 'analytics-requests.json').content;
        assert.equal(own.length, 1);
        assert.equal(own[0].site, LIVE);
        assert.equal(own[0].visitor, undefined);
        assert.equal(own[0].session, undefined);
        // Run existing erasure entry point including tombstone; delayed service events still name the old subject.
        const request = await accounts.scheduleDeletion(db, person, { auth_time: NOW / 1000 }, person.username, { now: NOW });
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(request.body.deletion_id);
        assert.equal((await accounts.erase(db, work, { now: Date.parse(work.delete_after) })).analytics_p1_events, 1);
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_events WHERE account = ?').pluck().get(person.subject_id), 0);
        const replayed = await send(input);
        assert.deepEqual(await replayed.json(), { accepted: 0, duplicates: input.length, dropped: 0 }, 'a re-sent batch counts once even after the person is deleted');
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_events WHERE account = ?').pluck().get(person.subject_id), 0, 'the retry never recreates erased history');
        assert.deepEqual(await (await send([event({ account: person.subject_id })])).json(), { accepted: 0, duplicates: 0, dropped: 1 });
        assert.deepEqual(fromLive((await (await fetch(base + '/summary?days=1')).json()).buckets[0]).non_bot,
            { requests: 15, page_views: 11, visitors: 5, anonymous_requests: 6 }, 'historical de-identified rollups have no person link');
        // Rows collected before a fold stay with the folded subject; the export holds them for direct and nested
        // folds alike (erasure deletes the same set).
        const mkUser = (name) => db.prepare("INSERT INTO users (username, password_hash, subject_id) VALUES (?, 'x', ?) RETURNING *").get(name, newUserSubjectId());
        const foldRoot = await mkUser('p1foldroot'), fold1 = await mkUser('p1fold1'), fold2 = await mkUser('p1fold2');
        const folded = [foldRoot, fold1, fold2].map((u) => event({ time: '2026-12-18T10:00:00.000Z', kind: 'api', account: u.subject_id }));
        assert.deepEqual(await (await send(folded)).json(), { accepted: 3, duplicates: 0, dropped: 0 });
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(foldRoot.id, fold1.id);
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(fold1.id, fold2.id);
        const foldExport = (await accounts.networkPart(db, foldRoot.id)).files.find((f) => f.name === 'analytics-requests.json');
        assert.equal(foldExport.content.length, 3, 'nested folded accounts\' analytics rows are in the export');
        const rotated = NOW + 31 * store.DAY;
        await owner((ob) => store.rotate(ob, rotated, { create: false }));
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_events').pluck().get(), 0);
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_visitors').pluck().get(), 0);
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_receipts').pluck().get(), 0);
        assert.equal(await db.prepare('SELECT count(*) FROM analytics_p1_rollups').pluck().get() > 0, true);
    } finally {
        await new Promise((resolve) => server.close(resolve));
        await globalThis.__ovNetworkTestDbClose?.();
    }
    console.log('analytics P1: service gate, caps, durable retries, UTC site/bot counts, suppression, export/erasure and retention pass');
})().catch((err) => { console.error(err); process.exit(1); });
