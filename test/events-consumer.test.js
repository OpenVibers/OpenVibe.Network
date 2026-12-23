'use strict';
// Events → notifications (server/notifications/events-consumer.js): POST /internal/events turns
// deals.watch.matched and trade.alert.triggered into inbox notifications for the subscribed person,
// and live.stream.started into one go-live notification per follower (Network's own user_follows; Live is
// never asked), exactly once, v2 signatures only, respecting their preferences.
//   node test/events-consumer.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer, TOPICS } = require('../server/notifications/events-consumer');
const streamLive = require('../server/notifications/stream-live');
const { topicsFrom } = require('../scripts/subscribe-events');

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-events-consumer-'));
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;

const ALICE = ids.newId('user'), BOB = ids.newId('user'), NOBODY = ids.newId('user');
await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, email, email_verified) VALUES (7, 'alice', 'x', ?, 'alice@example.test', 1), (8, 'bob', 'x', ?, NULL, 0)").run(ALICE, BOB);
const notifications = new NotificationService(db);
const SECRET = 'a'.repeat(40), NEXT = 'b'.repeat(40);

const dealsEvent = (over = {}) => ({
    event_id: ids.newId('event'), event_type: 'deals.watch.matched', version: 1, source: 'deals',
    actor: { type: 'service', id: 'deals' }, subject: { type: 'watch', id: 'dwt_1' }, visibility: 'internal',
    occurred_at: new Date().toISOString(),
    payload: {
        watch_id: 'dwt_1', recipient: ALICE, kind: 'price_below', query: null, product_id: 'prd_1', max_price: '250.00', currency: 'USD',
        offer_id: 'dof_1', offer_url: 'https://openvibe.deals/d/dof_1-cheap-headphones', title: 'Cheap <b>headphones</b>',
        observation: { id: 'dob_1', observed_at: new Date().toISOString(), price: '199.00', currency: 'USD', availability: 'in_stock' },
    },
    ...over,
});
const couponsEvent = (over = {}) => ({
    event_id: ids.newId('event'), event_type: 'coupons.watch.matched', version: 1, source: 'coupons',
    actor: { type: 'service', id: 'coupons' }, subject: { type: 'coupon', id: 'cpn_01JAB2C3D4E5F6G7H8J9K0MNPT' }, visibility: 'internal',
    occurred_at: new Date().toISOString(),
    payload: {
        recipient: ALICE, merchant_id: 'mer_01JAB2C3D4E5F6G7H8J9K0MNPS', merchant_name: 'Trail <i>Supply</i>',
        merchant_url: 'https://openvibe.coupons/m/trail-supply', coupon_id: 'cpn_01JAB2C3D4E5F6G7H8J9K0MNPT',
        coupon_url: 'https://openvibe.coupons/c/cpn_01JAB2C3D4E5F6G7H8J9K0MNPT', title: '20% off tents', expires_at: '2026-11-30',
    },
    ...over,
});
const tradeEvent = (over = {}) => ({
    event_id: ids.newId('event'), event_type: 'trade.alert.triggered', version: 1, source: 'trade',
    actor: { type: 'service', id: 'trade' }, subject: { type: 'user', id: BOB }, visibility: 'subject', priority: 'important',
    occurred_at: new Date().toISOString(),
    payload: {
        delivery_id: 'ald_1',
        rule: { id: 'alr_1', kind: 'threshold', metric: 'close', operator: 'above', threshold: '200', unit: 'USD' },
        instrument: { id: 'ins_1', symbol: 'AAPL', name: 'Apple Inc.', url: 'https://openvibe.trade/i/AAPL' },
        trigger: { kind: 'observation', id: 'obs_1', metric: 'close', value: '201.50', unit: 'USD' },
        disclaimer: 'Information only — not investment advice; no trading here.',
    },
    ...over,
});
const rows = async (userId) => await db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at, seq').all(userId);

(async () => {
    // The subscriptions this consumer is meant for, and nothing else.
    assert.deepStrictEqual(TOPICS, ['deals.watch.matched', 'coupons.watch.matched', 'trade.alert.triggered', 'live.stream.started', 'live.stream.ended', 'today.event.scheduled', 'today.event.cancelled', 'views.milestone',
        'share.granted', 'share.revoked', 'share.transfer.requested', 'share.transfer.accepted', 'share.transfer.declined', 'share.access.requested',
        'chat.moderation.action', 'live.moderation.action', 'community.moderation.action', 'space.moderation.action', 'tips.interaction.moderated', 'billing.staff.action',
        ...['media', 'tools', 'games', 'wiki', 'blog', 'news', 'reviews', 'deals', 'coupons', 'trade', 'services'].map((svc) => `${svc}.moderation.action`),
        'tools.usage.recorded', 'events.usage.recorded', 'media.usage.recorded']);
    assert.deepStrictEqual(topicsFrom([]), TOPICS, 'scripts/subscribe-events.js subscribes every topic');
    assert.deepStrictEqual(topicsFrom(['--topic', 'live.stream.started']), ['live.stream.started']);
    assert.throws(() => topicsFrom(['--topic', 'live.*']));

    let consumer = await createEventsConsumer({ db, notifications, secrets: '' });
    const app = express();
    app.use('/internal/events', (req, res, next) => consumer.router(req, res, next));
    app.use(express.json());   // as in server/index.js: the consumer runs before the JSON parser
    const srv = http.createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${srv.address().port}/internal/events`;
    const post = async (event, { secret = SECRET, headers = null, strip = [], now } = {}) => {
        const raw = JSON.stringify({ event, seq: 1 });
        const h = { 'content-type': 'application/json', ...(headers || signDeliveryHeaders(raw, secret, now ? { now } : {})) };
        for (const k of strip) delete h[k];
        const r = await fetch(url, { method: 'POST', headers: h, body: raw });
        return { status: r.status, body: await r.json() };
    };

    // Inert until the secret is set: nothing is accepted.
    let r = await post(dealsEvent());
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.code, 'network.webhook_disabled');
    assert.strictEqual((await rows(7)).length, 0);

    consumer = await createEventsConsumer({ db, notifications, secrets: `${SECRET},${NEXT}` });
    assert.strictEqual(consumer.enabled, true);

    // A signed v2 Deals watch match becomes one notification for the watcher.
    const e1 = dealsEvent();
    r = await post(e1);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { event_id: e1.event_id, duplicate: false, outcome: 'notified' });
    let mine = await rows(7);
    assert.strictEqual(mine.length, 1);
    assert.strictEqual(mine[0].type, 'DEAL_WATCH_MATCH');
    assert.strictEqual(mine[0].category, 'service');
    assert.strictEqual(mine[0].service, 'deals');
    assert.strictEqual(mine[0].title, 'Deal watch matched');
    assert.strictEqual(mine[0].message, 'Cheap b headphones /b at 199.00 USD (below your 250.00 USD)', 'no markup reaches the inbox');
    assert.strictEqual(mine[0].url, 'https://openvibe.deals/d/dof_1-cheap-headphones', 'openvibe.deals is live (contracts 0.118.0): the notification opens the deal');
    assert.strictEqual(JSON.parse(mine[0].rich_content).context.planned_url, 'https://openvibe.deals/d/dof_1-cheap-headphones');

    // The same event again (Events retries, or replays): a duplicate, nothing new.
    r = await post(e1);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.duplicate, true);
    assert.strictEqual(r.body.outcome, null);
    assert.strictEqual((await rows(7)).length, 1);

    // v1-only (the v2 headers stripped), stale v2, wrong secret, unsigned: refused, nothing stored.
    for (const [label, opts] of [
        ['v1 only', { strip: ['X-OpenVibe-Signature-V2', 'X-OpenVibe-Timestamp'] }],
        ['stale v2', { now: Date.now() - 10 * 60 * 1000 }],
        ['wrong secret', { secret: 'c'.repeat(40) }],
        ['unsigned', { headers: {} }],
    ]) {
        const e = dealsEvent();
        r = await post(e, opts);
        assert.strictEqual(r.status, 401, label);
        assert.strictEqual(r.body.code, 'network.bad_signature', label);
        assert.ok(!await db.prepare('SELECT 1 FROM network_event_inbox WHERE event_id = ?').get(e.event_id), `${label}: not even recorded`);
    }
    assert.strictEqual((await rows(7)).length, 1);

    // The rotated-in secret verifies too.
    r = await post(dealsEvent({ payload: { ...dealsEvent().payload, kind: 'keyword', query: 'headphones', offer_id: 'dof_2' } }), { secret: NEXT });
    assert.strictEqual(r.body.outcome, 'notified');
    assert.match((await rows(7))[1].message, /\(matches "headphones"\)$/);

    // Unknown types are acknowledged and ignored (and recorded, so a redelivery is a duplicate).
    const other = dealsEvent({ event_type: 'deals.offer.created' });
    r = await post(other);
    assert.deepStrictEqual([r.status, r.body.outcome], [200, 'ignored:type']);
    r = await post(other);
    assert.strictEqual(r.body.duplicate, true);
    r = await post(dealsEvent({ event_type: 'constructor' }));
    assert.strictEqual(r.body.outcome, 'ignored:type', 'no prototype lookups');
    assert.strictEqual((await rows(7)).length, 2);

    // A publisher may not speak for another service; an unknown person gets nothing.
    r = await post(dealsEvent({ source: 'trade' }));
    assert.strictEqual(r.body.outcome, 'ignored:source');
    r = await post(dealsEvent({ payload: { ...dealsEvent().payload, recipient: NOBODY } }));
    assert.strictEqual(r.body.outcome, 'ignored:recipient');
    r = await post(dealsEvent({ payload: { ...dealsEvent().payload, recipient: '7' } }));
    assert.strictEqual(r.body.outcome, 'ignored:recipient', 'recipients are usr_ subjects, never raw ids');

    // A Trade alert reaches the rule's owner.
    r = await post(tradeEvent());
    assert.strictEqual(r.body.outcome, 'notified');
    let bobs = await rows(8);
    assert.strictEqual(bobs.length, 1);
    assert.strictEqual(bobs[0].type, 'TRADE_ALERT');
    assert.strictEqual(bobs[0].title, 'Trade alert: AAPL');
    assert.strictEqual(bobs[0].priority, 'high');
    assert.strictEqual(bobs[0].message, 'Apple Inc. — close is 201.50 USD (above 200). Information only — not investment advice; no trading here.');
    assert.strictEqual(bobs[0].url, 'https://openvibe.trade/i/AAPL', 'Trade serves openvibe.trade since contracts 0.125.0, so the alert links the instrument');
    r = await post(tradeEvent({ payload: { ...tradeEvent().payload, trigger: { kind: 'document', id: 'doc_1', form_type: '8-K', title: 'Current report' } } }));
    assert.strictEqual(r.body.outcome, 'notified');
    assert.match((await rows(8))[1].message, /New 8-K: Current report\./);
    r = await post(tradeEvent({ subject: { type: 'watch', id: 'x' } }));
    assert.strictEqual(r.body.outcome, 'ignored:payload');

    // A link to a site whose domain serves the service is kept; a foreign host never is.
    r = await post(tradeEvent({ payload: { ...tradeEvent().payload, instrument: { symbol: 'X', url: 'https://openvibe.live/x' } } }));
    assert.strictEqual((await rows(8)).pop().url, 'https://openvibe.live/x');
    r = await post(tradeEvent({ payload: { ...tradeEvent().payload, instrument: { symbol: 'Y', url: 'https://evil.example/y' } } }));
    const last = (await rows(8)).pop();
    assert.strictEqual(last.url, null);
    assert.strictEqual(JSON.parse(last.rich_content).context.planned_url, null);

    // Preferences: with the 'service' category turned off, nothing is created (and it stays handled).
    const before = (await rows(8)).length;
    await notifications.setPreference(8, 'service', { enabled: false });
    const muted = tradeEvent();
    r = await post(muted);
    assert.strictEqual(r.body.outcome, 'suppressed:preference');
    assert.strictEqual((await rows(8)).length, before);
    assert.strictEqual((await post(muted)).body.duplicate, true);
    // Email follows the same per-category choice: none by default, yes once opted in (verified address).
    const n = { ...(await rows(7))[0], email_verified: 1, email_bounced_at: null };
    assert.strictEqual(await notifications.shouldEmail(n), false);
    await notifications.setPreference(7, 'service', { email: true });
    assert.strictEqual(await notifications.shouldEmail(n), true);

    // Malformed envelopes are refused.
    r = await post({ event_id: 'nope', event_type: 'deals.watch.matched' });
    assert.strictEqual(r.status, 400);

    // ── live.stream.started: every follower of the channel, once ──────────────────────────────
    const CAROL = ids.newId('user'), DAVE = ids.newId('user'), ERIN = ids.newId('user'), FRANK = ids.newId('user'), GINA = ids.newId('user'), HANK = ids.newId('user'), STRANGER = ids.newId('user');
    await db.prepare(`INSERT INTO users (id, username, password_hash, subject_id, avatar_url) VALUES
        (20, 'carol', 'x', ?, 'https://openvibe.media/avatar/carol'), (21, 'dave', 'x', ?, NULL), (22, 'erin', 'x', ?, NULL),
        (23, 'frank', 'x', ?, NULL), (24, 'gina', 'x', ?, NULL), (25, 'hank', 'x', ?, NULL)`).run(CAROL, DAVE, ERIN, FRANK, GINA, HANK);
    await notifications.setPreference(23, 'stream', { enabled: false });          // Frank muted go-lives
    await notifications.setPreference(24, 'stream_live_all', { enabled: true });  // Gina wants every go-live
    // Network's follow graph: Dave, Erin, Frank and a subject with no account follow Carol; Hank unfollowed her;
    // Dave follows Hank.
    const follow = (follower, target, active = 1) => db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES (?, 'channel', ?, ?)").run(follower, target, active);
    for (const f of [DAVE, ERIN, FRANK, STRANGER]) await follow(f, CAROL);
    await follow(HANK, CAROL, 0);
    await follow(DAVE, HANK);
    const discordCalls = [];
    const liveRows = new Map();
    const endedRows = new Map();
    let clock = Date.now();
    consumer = await createEventsConsumer({
        db, notifications, secrets: SECRET, now: () => clock,
        liveUrl: 'http://live.test',
        liveFetch: async (url) => {
            const m = /\/api\/streams\/(\d+)$/.exec(String(url));
            if (m) {
                const row = endedRows.get(Number(m[1]));
                return row
                    ? { ok: true, status: 200, json: async () => ({ stream: { ...row } }) }
                    : { ok: false, status: 404, json: async () => ({}) };
            }
            return { ok: true, status: 200, json: async () => ({ streams: [...liveRows.values()] }) };
        },
        discord: () => ({ sendLiveAlert: async (streamer, stream) => { discordCalls.push([streamer, stream]); return { sent: true }; } }),
    });
    const liveEvent = (over = {}, payload = {}) => {
        const p = { stream_id: 501, ...payload };
        return {
            event_id: ids.newId('event'), event_type: 'live.stream.started', version: 1, source: 'live',
            actor: { type: 'user', id: CAROL }, subject: { type: 'stream', id: String(p.stream_id), revision: 1 }, visibility: 'public', priority: 'important',
            occurred_at: new Date(clock).toISOString(),
            payload: {
                stream_id: 501, channel: { username: 'carol', display_name: 'Carol <3', url: 'https://openvibe.live/carol', subject: { type: 'user', id: CAROL } },
                title: 'Building a <b>robot</b>', category: null, protocol: 'rtmp', is_nsfw: false, started_at: new Date(clock).toISOString(), ...p,
            },
            ...over,
        };
    };
    const goLives = async (uid) => await db.prepare("SELECT * FROM notifications WHERE user_id = ? AND type = 'STREAM_LIVE' ORDER BY seq").all(uid);


    // One delivery: Dave, Erin and Gina (all go-lives) are notified once each; Frank muted the category, Carol
    // is the streamer, the stranger has no account, Hank unfollowed.
    const s1 = liveEvent();
    r = await post(s1);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.outcome, 'notified');
    assert.deepStrictEqual(r.body.detail, { followers: 4, unresolved: 1, targets: 4, notified: 3 });
    for (const uid of [21, 22, 24]) assert.strictEqual((await goLives(uid)).length, 1, `user ${uid} is told once`);
    assert.strictEqual((await goLives(23)).length, 0, 'the stream category is muted: preferences apply');
    assert.strictEqual((await goLives(20)).length, 0, 'the streamer is not told about themself');
    assert.strictEqual((await goLives(25)).length, 0, 'an unfollow is not a follower');
    const n1 = (await goLives(21))[0];
    assert.strictEqual(n1.title, 'Carol 3 is live!');
    assert.strictEqual(n1.message, 'Building a b robot /b', 'no markup reaches the inbox');
    assert.strictEqual(n1.category, 'stream');
    assert.strictEqual(n1.url, 'https://openvibe.live/@carol', 'an old-style channel link is rewritten to the channel page');
    {
        const { channelUrl, canonicalChannelUrl } = require('../server/notifications/stream-live');
        assert.strictEqual(channelUrl('carol'), 'https://openvibe.live/@carol');
        assert.strictEqual(channelUrl('@carol'), 'https://openvibe.live/@carol');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/@carol', 'carol'), 'https://openvibe.live/@carol', 'a channel link is kept');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/carol/', 'carol'), 'https://openvibe.live/@carol');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/@carol#about', 'carol'), 'https://openvibe.live/@carol', 'a section is not part of a channel link');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/@carol?section=videos', 'carol'), 'https://openvibe.live/@carol', 'a section query is not either');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/carol/#clips', 'carol'), 'https://openvibe.live/@carol', 'nor on the old channel shape');
        assert.strictEqual(canonicalChannelUrl('https://openvibe.live/vod/5#t=10', 'carol'), 'https://openvibe.live/vod/5#t=10', 'other Live pages keep their own address');
        assert.strictEqual(canonicalChannelUrl(null, 'carol'), 'https://openvibe.live/@carol', 'no link: the channel page');
    }
    assert.strictEqual(n1.sender_id, 20, 'sender is the streamer\'s Network account (dedupe key)');
    assert.strictEqual(n1.sender_avatar, 'https://openvibe.media/avatar/carol');
    assert.strictEqual(JSON.parse(n1.rich_content).context.event_id, s1.event_id);
    await new Promise(r2 => setImmediate(r2));
    assert.strictEqual(discordCalls.length, 1, 'the Discord live alert, after the commit');
    assert.deepStrictEqual(discordCalls[0][1], { id: 501, title: 'Building a b robot /b', protocol: 'rtmp' });

    // The same delivery again: a duplicate. Nobody is told twice, no second Discord post.
    r = await post(s1);
    assert.deepStrictEqual([r.status, r.body.duplicate, r.body.outcome], [200, true, null]);
    for (const uid of [21, 22, 24]) assert.strictEqual((await goLives(uid)).length, 1);
    assert.strictEqual(discordCalls.length, 1);

    // A new stream row from the same channel within the hour (a reconnect): the announcement window holds.
    r = await post(liveEvent({}, { stream_id: 501 }));
    assert.strictEqual(r.body.outcome, 'skipped:cooldown');
    assert.strictEqual((await goLives(21)).length, 1);
    // ...and the window is the per-streamer claim itself (keyed by the Network id).
    assert.strictEqual((await streamLive.claimAnnouncement(db, { streamerKey: 20, streamId: 501 })).reason, 'cooldown');

    // v1-only (and any unverifiable) live delivery: refused, not recorded.
    const v1 = liveEvent({ subject: { type: 'stream', id: '502', revision: 1 }, actor: { type: 'user', id: HANK } }, { stream_id: 502, channel: { username: 'hank', subject: { type: 'user', id: HANK } } });
    r = await post(v1, { strip: ['X-OpenVibe-Signature-V2', 'X-OpenVibe-Timestamp'] });
    assert.deepStrictEqual([r.status, r.body.code], [401, 'network.bad_signature']);
    assert.ok(!await db.prepare('SELECT 1 FROM network_event_inbox WHERE event_id = ?').get(v1.event_id));
    assert.strictEqual((await goLives(21)).length, 1);
    r = await post(v1);
    assert.strictEqual(r.body.outcome, 'notified');
    assert.strictEqual((await goLives(21)).length, 2, 'Dave follows Hank too');
    assert.strictEqual((await goLives(24)).length, 2, 'Gina gets every go-live');

    // Refused or ignored without notifying anyone.
    const count = async () => (await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE type = 'STREAM_LIVE'").get()).c;
    const total = await count();
    r = await post(liveEvent({ source: 'tips' }));
    assert.strictEqual(r.body.outcome, 'ignored:source', 'only Live speaks for Live channels');
    // The signatures are made at the consumer's clock (it moves forward below).
    clock += 45 * 60 * 1000;
    r = await post(liveEvent({ occurred_at: new Date(clock - 45 * 60 * 1000).toISOString() }, { started_at: new Date(clock - 45 * 60 * 1000).toISOString() }), { now: clock });
    assert.strictEqual(r.body.outcome, 'ignored:stale', 'a late or replayed start announces nothing');
    r = await post(liveEvent({}, { channel: { username: 'carol', subject: { type: 'user', id: '20' } } }), { now: clock });
    assert.strictEqual(r.body.outcome, 'ignored:channel');
    r = await post(liveEvent({}, { channel: { username: 'ghost', subject: { type: 'user', id: STRANGER } } }), { now: clock });
    assert.strictEqual(r.body.outcome, 'ignored:channel', 'a channel with no Network account');
    assert.strictEqual(await count(), total);
    assert.strictEqual(discordCalls.length, 2);

    // A Coupons watch match becomes one notification for the watcher, linking the coupon page; a wrong source is ignored.
    {
        const before = (await rows(7)).length;
        const c1 = couponsEvent();
        const cr = await post(c1, { now: clock });
        assert.deepStrictEqual(cr.body, { event_id: c1.event_id, duplicate: false, outcome: 'notified' });
        const theirs = (await rows(7)).slice(before);
        assert.strictEqual(theirs.length, 1);
        assert.strictEqual(theirs[0].type, 'COUPON_WATCH_MATCH');
        assert.strictEqual(theirs[0].service, 'coupons');
        assert.match(theirs[0].title, /^New code for Trail/);
        assert.ok(!/[<>]/.test(theirs[0].title), 'markup is stripped');
        assert.strictEqual(theirs[0].message, '20% off tents · until 2026-11-30');
        assert.strictEqual((await post(c1, { now: clock })).body.duplicate, true, 'a redelivery notifies nobody again');
        const spoof = await post(couponsEvent({ source: 'deals' }), { now: clock });
        assert.strictEqual(spoof.body.outcome, 'ignored:source');
        assert.strictEqual((await rows(7)).length, before + 1);
    }

    // ── today.event.scheduled: the streamer's followers, once, three schedules a day; cancelled clears them ──
    {
        let n = 0;
        const tev = () => `tev_01JTODAYTEST${String(++n).padStart(8, '0')}`;
        const todayEvent = (type, payload = {}, over = {}) => ({
            event_id: ids.newId('event'), event_type: type, version: 1, source: 'today',
            actor: { type: 'user', id: CAROL }, subject: { type: 'user', id: CAROL }, visibility: 'public', priority: 'normal',
            occurred_at: new Date(clock).toISOString(),
            payload: { event_id: tev(), kind: 'stream', channel: 'carol', title: 'Robot <b>build</b> part 2', starts_at: new Date(clock + 2 * 86400000).toISOString(),
                ends_at: null, tz: 'America/Los_Angeles', status: 'scheduled', visibility: 'public', url: null, seq: 0, ...payload },
            ...over,
        });
        const sched = async (uid) => await db.prepare("SELECT * FROM notifications WHERE user_id = ? AND type = 'STREAM_SCHEDULED' AND is_dismissed = 0 ORDER BY seq").all(uid);
        const e1 = todayEvent('today.event.scheduled');
        r = await post(e1, { now: clock });
        assert.strictEqual(r.body.outcome, 'notified', JSON.stringify(r.body));
        assert.deepStrictEqual(r.body.detail, { followers: 4, unresolved: 1, targets: 3, notified: 2 }, 'Dave and Erin; Frank muted streams; the stranger has no account');
        const [d1] = await sched(21);
        assert.strictEqual(d1.title, 'carol scheduled a stream');
        assert.match(d1.message, /^Robot .*build.* part 2 · \w{3}, \w{3} \d{1,2}, \d{1,2}:\d{2} [AP]M P[DS]T$/, 'the time in the stream\'s own zone');
        assert.ok(!/[<>]/.test(d1.message), 'no markup');
        assert.deepStrictEqual([d1.priority, d1.category, d1.service, d1.sender_id], ['low', 'stream', 'today', 20], 'the bell, no toast');
        assert.ok(d1.url === null || d1.url === `https://openvibe.today/e/${e1.payload.event_id}`, 'a link only once openvibe.today is open');
        assert.strictEqual(JSON.parse(d1.rich_content).context.today_event_id, e1.payload.event_id);
        assert.strictEqual((await sched(23)).length, 0, 'preferences apply');
        assert.strictEqual((await post(e1, { now: clock })).body.duplicate, true, 'a redelivery tells nobody again');

        // Ignored: another source, a plain event, a stream too soon or too far, a cancelled status, a private one.
        assert.strictEqual((await post(todayEvent('today.event.scheduled', {}, { source: 'live' }), { now: clock })).body.outcome, 'ignored:source');
        assert.strictEqual((await post(todayEvent('today.event.scheduled', { kind: 'event' }), { now: clock })).body.outcome, 'ignored:kind');
        assert.strictEqual((await post(todayEvent('today.event.scheduled', { starts_at: new Date(clock + 5 * 60000).toISOString() }), { now: clock })).body.outcome, 'ignored:too_soon');
        assert.strictEqual((await post(todayEvent('today.event.scheduled', { starts_at: new Date(clock + 30 * 86400000).toISOString() }), { now: clock })).body.outcome, 'ignored:too_far');
        assert.strictEqual((await post(todayEvent('today.event.scheduled', { visibility: 'private' }), { now: clock })).body.outcome, 'ignored:visibility');
        assert.strictEqual((await post(todayEvent('today.event.scheduled', { event_id: 'evt_x' }), { now: clock })).body.outcome, 'ignored:payload');

        // Three announced schedules a day per streamer; the fourth tells nobody.
        assert.strictEqual((await post(todayEvent('today.event.scheduled'), { now: clock })).body.outcome, 'notified');
        assert.strictEqual((await post(todayEvent('today.event.scheduled'), { now: clock })).body.outcome, 'notified');
        const fourth = await post(todayEvent('today.event.scheduled'), { now: clock });
        assert.deepStrictEqual([fourth.body.outcome, fourth.body.detail], ['skipped:daily_limit', { announced_today: 3 }]);
        assert.strictEqual((await sched(21)).length, 3);

        // Cancelled: the stream's notices leave every bell; the others stay.
        const c = await post(todayEvent('today.event.cancelled', { event_id: e1.payload.event_id, status: 'cancelled' }), { now: clock });
        assert.deepStrictEqual([c.body.outcome, c.body.detail], ['cleared', { notices: 2 }]);
        assert.ok(!(await sched(21)).some((x) => JSON.parse(x.rich_content).context.today_event_id === e1.payload.event_id));
        assert.strictEqual((await sched(21)).length, 2);
        assert.strictEqual((await post(todayEvent('today.event.cancelled', { event_id: e1.payload.event_id }, { source: 'tips' }), { now: clock })).body.outcome, 'ignored:source');
    }

    // live.stream.ended (the owner's register #331, 2026-11-20): the stream's go-live notices say "was live" and open
    // Live's /replay/<id> with the stream's length; read state and message are kept; another stream's notice stays;
    // the creator analytics row is still written; a duplicate changes nothing.
    {
        await db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = 22 AND type = 'STREAM_LIVE'").run();
        const endedEvent = (payload = {}, over = {}) => ({
            event_id: ids.newId('event'), event_type: 'live.stream.ended', version: 1, source: 'live',
            actor: { type: 'user', id: CAROL }, subject: { type: 'stream', id: '501', revision: 2 }, visibility: 'public', priority: 'normal',
            occurred_at: new Date(clock).toISOString(),
            payload: {
                stream_id: 501, channel: { username: 'carol', display_name: 'Carol <3', subject: { type: 'user', id: CAROL } }, title: 'Building a robot',
                started_at: new Date(clock - 7800e3).toISOString(), ended_at: new Date(clock).toISOString(), duration_seconds: 7800, stats: { peak_viewers: 3 }, ...payload,
            },
            ...over,
        });
        const e = endedEvent();
        r = await post(e, { now: clock });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.outcome, r.body.detail], ['analytics:recorded', { notices: 3 }]);
        for (const uid of [21, 22, 24]) {
            const n = (await goLives(uid)).find((x) => JSON.parse(x.rich_content).context.stream_id === 501);
            assert.strictEqual(n.title, 'Carol 3 was live', `user ${uid}: was live`);
            assert.strictEqual(n.url, 'https://openvibe.live/replay/501', 'opens the replay');
            assert.strictEqual(n.message, 'Building a b robot /b', 'the stream title is kept');
            const rich = JSON.parse(n.rich_content);
            assert.deepStrictEqual(rich.chips, ['2 h 10 min']);
            assert.deepStrictEqual([rich.context.replay, rich.context.duration_seconds, rich.context.event_id], [true, 7800, s1.event_id]);
        }
        assert.strictEqual((await goLives(22)).filter((x) => Number(x.is_read) === 1).length, (await goLives(22)).length, 'read stays read');
        const hank = (await goLives(21)).find((x) => JSON.parse(x.rich_content).context.stream_id === 502);
        assert.ok(/is live!$/.test(hank.title) && /@hank$/.test(hank.url), 'another stream\'s notice is not touched');
        assert.ok(await db.prepare('SELECT 1 FROM creator_streams WHERE stream_id = 501').get(), 'the analytics row is written as before');
        r = await post(e, { now: clock });
        assert.deepStrictEqual([r.body.duplicate, r.body.outcome], [true, null]);
        // Without a length: no chip. Another source: not Live's notice to change.
        const { durationText, replayUrl } = require('../server/notifications/stream-live');
        assert.deepStrictEqual([durationText(30), durationText(2700), durationText(7200), durationText(7800)], ['under a minute', '45 min', '2 h', '2 h 10 min']);
        assert.strictEqual(replayUrl('77'), 'https://openvibe.live/replay/77');
        r = await post(endedEvent({ stream_id: 502, channel: { username: 'hank', subject: { type: 'user', id: HANK } }, duration_seconds: 0, started_at: new Date(clock).toISOString() }, { actor: { type: 'user', id: HANK }, subject: { type: 'stream', id: '502', revision: 2 } }), { now: clock });
        assert.strictEqual(r.body.detail.notices, 2);
        const h2 = (await goLives(21)).find((x) => JSON.parse(x.rich_content).context.stream_id === 502);
        assert.deepStrictEqual([h2.title, JSON.parse(h2.rich_content).chips], ['hank was live', undefined]);
    }

    // live.stream.started for the resumed part of a broadcast inside the announcement window (continuity): the
    // ended stream's replay notices are refreshed back to live in place for the new stream row, with no new rows,
    // no repeat Discord alert, read state kept, and the announcement window now points at the resumed stream.
    {
        const beforeLens = {};
        for (const uid of [21, 22, 24]) beforeLens[uid] = (await goLives(uid)).length;
        const discordBefore = discordCalls.length;
        liveRows.set(503, { id: 503, broadcast_id: 501, title: 'Back again', protocol: 'rtmp' });
        const resumed = liveEvent(
            { subject: { type: 'stream', id: '503', revision: 1 } },
            { stream_id: 503, title: 'Back again' },
        );
        r = await post(resumed, { now: clock });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.outcome, r.body.detail], ['refreshed', { stream_id: 503, notices: 3 }]);
        for (const uid of [21, 22, 24]) {
            const rows = await goLives(uid);
            assert.strictEqual(rows.length, beforeLens[uid], `user ${uid}: no new notification row`);
            const n = rows.find((x) => JSON.parse(x.rich_content).context.stream_id === 503);
            assert.ok(n, `user ${uid}: notice points at the resumed stream`);
            assert.strictEqual(n.title, 'Carol 3 is live!');
            assert.strictEqual(n.message, 'Back again');
            assert.strictEqual(n.url, 'https://openvibe.live/@carol');
            const rich = JSON.parse(n.rich_content);
            assert.deepStrictEqual([rich.chips, rich.context.replay, rich.context.ended_at, rich.context.duration_seconds],
                [undefined, undefined, undefined, undefined], 'ended state and length chip are cleared');
            assert.deepStrictEqual([rich.context.stream_id, rich.context.title, rich.context.protocol, rich.context.event_id],
                [503, 'Back again', 'rtmp', resumed.event_id]);
            assert.ok(!rows.some((x) => JSON.parse(x.rich_content).context.stream_id === 501), `user ${uid}: no stale replay notice for the ended part`);
        }
        assert.strictEqual(Number((await goLives(22))[0].is_read), 1, 'read stays read');
        assert.strictEqual(discordCalls.length, discordBefore, 'no repeat Discord alert');
        const ann = await db.prepare("SELECT stream_id FROM stream_live_announcements WHERE streamer_key = '20' ORDER BY sent_at DESC, id DESC LIMIT 1").get();
        assert.strictEqual(ann.stream_id, '503', 'the announcement window now names the resumed stream row');
    }

    // Continuation is verified against Live's public channel broadcast chain; unverified starts, delayed older
    // starts, private/unlisted titles and out-of-order first starts never relabel or alert; the daily cap blocks only
    // new alerts, while a verified resume at the cap still refreshes the replay notice.
    {
        const endedEventFor = (streamId, { title = 'Building a robot', duration = 30, at = clock } = {}) => ({
            event_id: ids.newId('event'), event_type: 'live.stream.ended', version: 1, source: 'live',
            actor: { type: 'user', id: CAROL }, subject: { type: 'stream', id: String(streamId), revision: 2 }, visibility: 'public', priority: 'normal',
            occurred_at: new Date(at).toISOString(),
            payload: {
                stream_id: streamId, channel: { username: 'carol', display_name: 'Carol <3', subject: { type: 'user', id: CAROL } }, title,
                started_at: new Date(at - duration * 1000).toISOString(), ended_at: new Date(at).toISOString(), duration_seconds: duration, stats: { peak_viewers: 1 },
            },
        });
        const latestNotices = async (uid) => await goLives(uid);
        const discordAt = discordCalls.length;

        // Resumed Start arrives before its predecessor's End: Live's public channel row proves stream 505 belongs to
        // broadcast 501 and is live; the notice follows it and the delayed predecessor End (503) changes nothing.
        liveRows.set(505, { id: 505, broadcast_id: 501, title: 'Part two', protocol: 'rtmp' });
        const part2 = liveEvent({ subject: { type: 'stream', id: '505', revision: 1 } }, { stream_id: 505, title: 'Part two' });
        let rr = await post(part2, { now: clock });
        assert.strictEqual(rr.body.outcome, 'refreshed', JSON.stringify(rr.body));
        assert.deepStrictEqual(rr.body.detail, { stream_id: 505, notices: 3 });
        rr = await post(endedEventFor(503), { now: clock });
        assert.strictEqual(rr.status, 200, JSON.stringify(rr.body));
        for (const uid of [21, 22, 24]) {
            const n = (await latestNotices(uid)).find((x) => JSON.parse(x.rich_content).context.stream_id === 505);
            assert.ok(n && /is live!$/.test(n.title) && JSON.parse(n.rich_content).context.replay === undefined, `user ${uid}: resumed notice stays live after predecessor End`);
        }

        // A new show after an explicit End has no matching broadcast chain: keep the old replay.
        rr = await post(endedEventFor(505, { duration: 42 }), { now: clock });
        assert.strictEqual(rr.status, 200, JSON.stringify(rr.body));
        const replay505 = (await latestNotices(21)).find((x) => JSON.parse(x.rich_content).context.stream_id === 505);
        assert.ok(replay505 && JSON.parse(replay505.rich_content).context.replay === true, '505 ended to replay');
        liveRows.set(506, { id: 506, broadcast_id: 506, title: 'Brand new show', protocol: 'rtmp' });
        const newShow = liveEvent({ subject: { type: 'stream', id: '506', revision: 1 } }, { stream_id: 506, title: 'Brand new show' });
        rr = await post(newShow, { now: clock });
        assert.strictEqual(rr.body.outcome, 'skipped:cooldown', 'a new show after End is not a continuation');
        for (const uid of [21, 22, 24]) {
            const rows = await latestNotices(uid);
            const stale = rows.find((x) => JSON.parse(x.rich_content).context.stream_id === 505);
            assert.ok(stale && JSON.parse(stale.rich_content).context.replay === true, 'the old replay is not replaced by a new show');
            assert.ok(!rows.some((x) => JSON.parse(x.rich_content).context.stream_id === 506), 'no notice for the unannounced new show');
        }

        // A private/unlisted stream (absent from Live's public channel state) with a fresh title cannot relabel the
        // replay notice.
        const privateTitle = liveEvent({ subject: { type: 'stream', id: '510', revision: 1 } }, { stream_id: 510, title: 'Private agent secret' });
        rr = await post(privateTitle, { now: clock });
        assert.strictEqual(rr.body.outcome, 'skipped:cooldown');
        for (const uid of [21, 22, 24]) {
            const rows = await latestNotices(uid);
            assert.ok(rows.every((x) => !x.title.includes('Private agent secret') && !x.message.includes('Private agent secret')), `user ${uid}: private title never copied`);
            const stale = rows.find((x) => JSON.parse(x.rich_content).context.stream_id === 505);
            assert.ok(stale && JSON.parse(stale.rich_content).context.replay === true, 'old replay preserved');
        }

        // Out-of-order End of a verified resumed stream before its Start: Live's live feed excludes the ended row,
        // so the durable public single-stream proof (GET /api/streams/:id -> { stream }) verifies its chain and the
        // existing notice becomes the ended replay for stream 507 and is never revived live.
        await db.prepare("UPDATE notifications SET is_read = 1 WHERE user_id = 22 AND type = 'STREAM_LIVE'").run();
        rr = await post(endedEventFor(507, { duration: 9 }), { now: clock });
        assert.strictEqual(rr.body.detail.notices, 0, 'no notice yet for the out-of-order ended stream');
        endedRows.set(507, { id: 507, broadcast_id: 501, title: 'Part three', protocol: 'rtmp', username: 'carol', is_live: false, ended_at: new Date(clock).toISOString() });
        assert.ok(!liveRows.has(507), 'the ended part is absent from the live feed, like real Live');
        const part3 = liveEvent({ subject: { type: 'stream', id: '507', revision: 1 } }, { stream_id: 507, title: 'Part three' });
        rr = await post(part3, { now: clock });
        assert.strictEqual(rr.body.outcome, 'refreshed', JSON.stringify(rr.body));
        assert.deepStrictEqual(rr.body.detail, { stream_id: 507, notices: 3 });
        for (const uid of [21, 22, 24]) {
            const n = (await latestNotices(uid)).find((x) => JSON.parse(x.rich_content).context.stream_id === 507);
            assert.ok(n, `user ${uid}: notice names the ended resumed stream`);
            assert.strictEqual(n.title, 'Carol 3 was live');
            assert.strictEqual(n.url, 'https://openvibe.live/replay/507');
            const rich = JSON.parse(n.rich_content);
            assert.deepStrictEqual([rich.context.replay, rich.context.duration_seconds, rich.chips], [true, 9, ['under a minute']]);
        }
        assert.strictEqual(Number((await latestNotices(22))[0].is_read), 1, 'read state stays read');

        // A delayed older Start never rewinds the latest notice.
        liveRows.set(503, { id: 503, broadcast_id: 501, title: 'Back again', protocol: 'rtmp' });
        rr = await post(liveEvent({ subject: { type: 'stream', id: '503', revision: 1 } }, { stream_id: 503, title: 'Back again' }), { now: clock });
        assert.strictEqual(rr.body.outcome, 'skipped:older');
        for (const uid of [21, 22, 24]) {
            const rows = await latestNotices(uid);
            assert.ok(rows.some((x) => JSON.parse(x.rich_content).context.stream_id === 507), `user ${uid}: latest notice kept`);
            assert.ok(!rows.some((x) => JSON.parse(x.rich_content).context.stream_id === 503), `user ${uid}: no rewind to older stream`);
        }

        // At the daily cap, a new show is skipped but a verified genuine resume still refreshes replay to live (no new alert).
        await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('stream_live_daily_cap', '1', 'number') ON CONFLICT(key) DO UPDATE SET value = '1'").run();
        const capNew = liveEvent({ subject: { type: 'stream', id: '509', revision: 1 } }, { stream_id: 509, title: 'Cap show' });
        rr = await post(capNew, { now: clock });
        assert.strictEqual(rr.body.outcome, 'skipped:daily-cap', JSON.stringify(rr.body));
        const beforeResumeCounts = {};
        for (const uid of [21, 22, 24]) beforeResumeCounts[uid] = (await latestNotices(uid)).length;
        liveRows.set(508, { id: 508, broadcast_id: 501, title: 'Back after cap', protocol: 'rtmp' });
        const capResume = liveEvent({ subject: { type: 'stream', id: '508', revision: 1 } }, { stream_id: 508, title: 'Back after cap' });
        rr = await post(capResume, { now: clock });
        assert.strictEqual(rr.body.outcome, 'refreshed', 'a genuine resume at the daily cap refreshes without a new alert');
        assert.deepStrictEqual(rr.body.detail, { stream_id: 508, notices: 3 });
        for (const uid of [21, 22, 24]) {
            const rows = await latestNotices(uid);
            assert.strictEqual(rows.length, beforeResumeCounts[uid], `user ${uid}: resume at cap creates no new row`);
            const n = rows.find((x) => JSON.parse(x.rich_content).context.stream_id === 508);
            assert.ok(n && /is live!$/.test(n.title), `user ${uid}: replay refreshed to live at cap`);
            const rich = JSON.parse(n.rich_content);
            assert.deepStrictEqual([rich.context.replay, rich.chips, rich.context.ended_at], [undefined, undefined, undefined], 'ended state cleared');
        }
        await db.prepare("DELETE FROM site_settings WHERE key = 'stream_live_daily_cap'").run();

        // A first Start arriving after its own End sends no go-live notification and no Discord alert.
        const rowCountsBefore = {};
        for (const uid of [21, 23, 24]) rowCountsBefore[uid] = (await goLives(uid)).length;
        rr = await post(endedEventFor(511), { now: clock });
        assert.strictEqual(rr.status, 200, JSON.stringify(rr.body));
        rr = await post(liveEvent({ subject: { type: 'stream', id: '511', revision: 1 } }, { stream_id: 511, title: 'Already over' }), { now: clock });
        assert.strictEqual(rr.body.outcome, 'skipped:ended', JSON.stringify(rr.body));
        for (const uid of [21, 23, 24]) assert.strictEqual((await goLives(uid)).length, rowCountsBefore[uid], `user ${uid}: no false go-live notice after its End`);
        assert.strictEqual(discordCalls.length, discordAt, 'no Discord alert for already-ended or refreshed streams');

        // Resumed title/protocol come exclusively from the verified Live row; a blank public value never falls
        // back to the event payload or the old notice context.
        liveRows.set(512, { id: 512, broadcast_id: 501, title: '   ', protocol: '', username: 'carol', is_live: true });
        const blankResume = liveEvent({ subject: { type: 'stream', id: '512', revision: 1 } }, { stream_id: 512, title: 'Private title must not leak', protocol: 'hls' });
        rr = await post(blankResume, { now: clock });
        assert.strictEqual(rr.body.outcome, 'refreshed', JSON.stringify(rr.body));
        for (const uid of [21, 22, 24]) {
            const n = (await latestNotices(uid)).find((x) => JSON.parse(x.rich_content).context.stream_id === 512);
            assert.ok(n, `user ${uid}: blank verified resume notice`);
            assert.strictEqual(n.message, 'Started streaming');
            assert.ok(!n.title.includes('Private') && !n.message.includes('Private') && !n.rich_content.includes('Private'), 'event title never leaks');
            const rich = JSON.parse(n.rich_content);
            assert.strictEqual(rich.context.title, 'Started streaming');
            assert.strictEqual(rich.context.protocol, null, 'blank verified protocol clears the old notice protocol');
        }

    }

    // If Network first announces a middle part, it records the durable broadcast root from Live's public proof,
    // so the next verified continuation (same root) still refreshes notices instead of being skipped as unrelated.
    {
        await db.prepare("DELETE FROM stream_live_announcements WHERE streamer_key = '20'").run();
        await db.prepare("DELETE FROM notifications WHERE type = 'STREAM_LIVE' AND sender_id = 20").run();
        liveRows.set(520, { id: 520, broadcast_id: 501, title: 'Middle start', protocol: 'rtmp', username: 'carol', is_live: true });
        let rr = await post(liveEvent({ subject: { type: 'stream', id: '520', revision: 1 } }, { stream_id: 520, title: 'Middle start' }), { now: clock });
        assert.strictEqual(rr.body.outcome, 'notified', JSON.stringify(rr.body));
        const first = await db.prepare("SELECT stream_id, broadcast_id FROM stream_live_announcements WHERE streamer_key = '20' ORDER BY sent_at DESC, id DESC LIMIT 1").get();
        assert.deepStrictEqual([first.stream_id, first.broadcast_id], ['520', '501'], 'the first announcement stores the durable broadcast root');
        liveRows.set(521, { id: 521, broadcast_id: 501, title: 'Root continuation', protocol: 'rtmp', username: 'carol', is_live: true });
        rr = await post(liveEvent({ subject: { type: 'stream', id: '521', revision: 1 } }, { stream_id: 521, title: 'Root continuation' }), { now: clock });
        assert.strictEqual(rr.body.outcome, 'refreshed', JSON.stringify(rr.body));
        assert.deepStrictEqual(rr.body.detail, { stream_id: 521, notices: 3 });
        for (const uid of [21, 22, 24]) {
            const n = (await db.prepare("SELECT * FROM notifications WHERE user_id = ? AND type = 'STREAM_LIVE' ORDER BY seq DESC LIMIT 1").get(uid));
            assert.strictEqual(JSON.parse(n.rich_content).context.stream_id, 521);
            assert.ok(/is live!$/.test(n.title));
        }
        const ann = await db.prepare("SELECT stream_id, broadcast_id FROM stream_live_announcements WHERE streamer_key = '20' ORDER BY sent_at DESC, id DESC LIMIT 1").get();
        assert.deepStrictEqual([ann.stream_id, ann.broadcast_id], ['521', '501']);
    }

    // Old out-of-order proof rows are pruned when a new End is recorded; recent proofs remain.
    {
        await db.prepare("INSERT INTO stream_live_ends (stream_id, streamer_key, created_at) VALUES ('old-proof', '20', datetime('now','-8 days'))").run();
        await streamLive.noteStreamEnded(db, { streamId: 999, streamerKey: 20, name: 'Proof', endedAt: new Date(clock).toISOString(), durationSeconds: 12 });
        assert.ok(!(await db.prepare("SELECT 1 FROM stream_live_ends WHERE stream_id = 'old-proof'").get()), 'proofs outside the 7-day delivery window are pruned');
        assert.ok(await db.prepare("SELECT 1 FROM stream_live_ends WHERE stream_id = '999'").get(), 'the recent proof is kept');
    }

    srv.close();
    console.log('events consumer: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
