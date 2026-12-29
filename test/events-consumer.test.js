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
const contractsLib = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { createEventsConsumer, TOPICS, TODAY_SCHEDULE_MAX_AGE_MS, TODAY_STATE_KEEP_MS, eventIdTime } = require('../server/notifications/events-consumer');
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
    // The subscriptions this consumer is meant for, and nothing else. Achievement cards add quest.completed and
    // community.comment.created only once the pinned Contracts declare Network consumes them (and define
    // quest.completed@1, OpenVibe.Contracts #637); at an older pin neither is subscribed.
    const declared = require('openvibe-contracts/manifests/services/network.json').eventsConsumed || [];
    let questKnown = true;
    try { contractsLib.schema('quest.completed@1'); contractsLib.schema('feed.achievement@1'); } catch { questKnown = false; }
    const achievementTopics = [...(questKnown && declared.includes('quest.completed') ? ['quest.completed'] : []),
        ...(declared.includes('community.comment.created') ? ['community.comment.created'] : [])];
    assert.deepStrictEqual(TOPICS, [...achievementTopics, 'deals.watch.matched', 'coupons.watch.matched', 'trade.alert.triggered', 'live.stream.started', 'live.stream.ended', 'today.event.scheduled', 'today.event.updated', 'today.event.cancelled', 'views.milestone',
        'share.granted', 'share.revoked', 'share.transfer.requested', 'share.transfer.accepted', 'share.transfer.declined', 'share.access.requested',
        'chat.moderation.action', 'live.moderation.action', 'community.moderation.action', 'space.moderation.action', 'tips.interaction.moderated', 'billing.staff.action',
        ...['media', 'tools', 'games', 'wiki', 'blog', 'news', 'reviews', 'deals', 'coupons', 'trade', 'services'].map((svc) => `${svc}.moderation.action`),
        'tools.usage.recorded', 'events.usage.recorded', 'media.usage.recorded', 'ai.activity']);
    // ai.activity is subscribed only once its ingestion is on (NETWORK_AI_ACTIVITY, off by default).
    assert.deepStrictEqual(topicsFrom([]), TOPICS.filter((t) => t !== 'ai.activity'), 'scripts/subscribe-events.js subscribes every topic but ai.activity while it is off');
    assert.throws(() => topicsFrom(['--topic', 'ai.activity']), /not one of/, 'ai.activity cannot be subscribed while it is off');
    assert.deepStrictEqual(topicsFrom([], { aiActivity: true }), TOPICS, 'and every topic once it is on');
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

    // A quest.completed delivered while the pinned Contracts do not define quest.completed@1 is answered, never a
    // throw inside the inbox (12-27: it used to fail on the unknown contract and stay undelivered).
    if (!questKnown) {
        const person = ids.newId('user'), hourAt = new Date().toISOString(), completion = `qcp_${ids.ulid()}`;
        const group = `${person}~${Math.floor(Date.parse(hourAt) / 3600000)}`;
        r = await post({ event_id: ids.newId('event'), event_type: 'quest.completed', version: 1, source: 'quest',
            actor: { type: 'user', id: person }, subject: { type: 'user', id: person }, visibility: 'public', occurred_at: hourAt,
            payload: { person, completion_id: completion, completed_at: hourAt, group_id: group,
                achievement: { id: completion, kind: 'quest', title: 'Go live once', url: 'https://openvibe.quest/quests/go-live-once', image: null, rewards: [] } } });
        assert.strictEqual(r.status, 200, 'an unknown quest.completed is answered');
        assert.match(String(r.body.outcome), /^ignored:/, 'and ignored');
        assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM feed_items WHERE source_service = 'quest'").get()).n, 0, 'nothing reaches the feed');
    }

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

        // Updated (plan 09 ID-05): two followers, one has read the notice. Two edits in a row rewrite the notices they
        // already have in place: one row each, read stays read, unread stays unread, nothing created or pushed. A
        // repeat, a late older seq and an edit of a stream nobody was told about change nothing.
        {
            const id = e1.payload.event_id;
            const mine = async (uid) => (await sched(uid)).filter((x) => JSON.parse(x.rich_content).context.today_event_id === id);
            assert.strictEqual(JSON.parse((await mine(21))[0].rich_content).context.seq, 0, 'the scheduled notice keeps its seq');
            await db.prepare('UPDATE notifications SET is_read = 1 WHERE id = ?').run((await mine(21))[0].id);
            const unread = async (uid) => Number((await db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND is_read = 0').get(uid)).n);
            const state = async () => ({ all21: (await rows(21)).length, all22: (await rows(22)).length, unread21: await unread(21), unread22: await unread(22) });
            const before = await state();
            let sends = 0;
            const { create, createBulk } = notifications;
            notifications.create = async (...a) => { sends++; return create.apply(notifications, a); };
            notifications.createBulk = async (...a) => { sends++; return createBulk.apply(notifications, a); };
            const at = (days) => new Date(clock + days * 86400000).toISOString();
            const edit = (seq, title, days) => todayEvent('today.event.updated', { event_id: id, title, starts_at: at(days), seq });
            const u1 = edit(1, 'Robot build part 2 (moved)', 3);
            r = await post(u1, { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['updated', { notices: 2, updated: 2 }], JSON.stringify(r.body));
            const u2 = edit(2, 'Robot build part 3', 4);
            assert.strictEqual((await post(u2, { now: clock })).body.outcome, 'updated');
            assert.strictEqual((await post(u2, { now: clock })).body.duplicate, true, 'a redelivery is the inbox\'s');
            const late = await post(edit(1, 'Robot build part 2 (moved)', 3), { now: clock });
            assert.deepStrictEqual([late.body.outcome, late.body.detail], ['stale', { notices: 2, updated: 0 }], 'an older seq arriving late');
            const [d21] = await mine(21), [d22] = await mine(22);
            for (const d of [d21, d22]) {
                assert.match(d.message, /^Robot build part 3 · /);
                assert.strictEqual(d.message.split(' · ')[1], JSON.parse(d.rich_content).chips[0]);
                assert.deepStrictEqual([JSON.parse(d.rich_content).context.seq, JSON.parse(d.rich_content).context.starts_at], [2, at(4)]);
                assert.strictEqual(d.title, 'carol scheduled a stream');
            }
            assert.deepStrictEqual([Number(d21.is_read), Number(d22.is_read)], [1, 0], 'read state is the person\'s, never the edit\'s');
            assert.deepStrictEqual(await state(), before, 'no second row, no invented unread');
            const quiet = await post(todayEvent('today.event.updated', { seq: 1 }), { now: clock });
            assert.deepStrictEqual([quiet.body.outcome, quiet.body.detail], ['no-notices', { notices: 0, updated: 0 }], 'an edit is not an announcement');
            assert.strictEqual((await post(todayEvent('today.event.updated', { event_id: id, seq: 0 }), { now: clock })).body.outcome, 'ignored:payload');
            assert.strictEqual((await post(todayEvent('today.event.updated', { event_id: id, seq: 9 }, { source: 'live' }), { now: clock })).body.outcome, 'ignored:source');

            // Only people who may still have the notice are edited, at the moment of writing (review of 52305e70, point 2).
            // Erin stopped following and Dave blocked Carol: nobody's notice changes.
            const msg = async (uid) => (await db.prepare('SELECT message, is_read, is_dismissed, created_at FROM notifications WHERE user_id = ? AND type = \'STREAM_SCHEDULED\' AND rich_content::jsonb -> \'context\' ->> \'today_event_id\' = ?').get(uid, id));
            await db.prepare("UPDATE user_follows SET active = 0 WHERE follower_subject = ? AND target_id = ?").run(ERIN, CAROL);
            await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(DAVE, CAROL);
            r = await post(edit(3, 'Robot build part 4', 5), { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['unchanged', { notices: 2, updated: 0 }], 'an unfollower and a blocker keep what they had');
            assert.match((await msg(21)).message, /^Robot build part 3 · /);
            assert.match((await msg(22)).message, /^Robot build part 3 · /);
            // Erin follows again; Dave's block is lifted but Carol blocked him: only Erin's notice moves.
            await db.prepare("UPDATE user_follows SET active = 1 WHERE follower_subject = ? AND target_id = ?").run(ERIN, CAROL);
            await db.prepare('UPDATE user_blocks SET active = 0 WHERE blocker_subject = ? AND blocked_subject = ?').run(DAVE, CAROL);
            await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(CAROL, DAVE);
            r = await post(edit(4, 'Robot build part 5', 5), { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['updated', { notices: 2, updated: 1 }]);
            assert.deepStrictEqual([(await msg(21)).message.split(' · ')[0], (await msg(22)).message.split(' · ')[0]], ['Robot build part 3', 'Robot build part 5']);
            // No block either way; Dave turned streams off: still only Erin.
            await db.prepare('UPDATE user_blocks SET active = 0 WHERE blocker_subject = ? AND blocked_subject = ?').run(CAROL, DAVE);
            await notifications.setPreference(21, 'stream', { enabled: false });
            r = await post(edit(5, 'Robot build part 6', 5), { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['updated', { notices: 2, updated: 1 }]);
            assert.match((await msg(21)).message, /^Robot build part 3 · /, 'streams turned off: the edit does not reach them');
            await notifications.setPreference(21, 'stream', { enabled: true });

            // Erin dismisses her notice while the edit is being applied (after any read the consumer makes, before its
            // write): the dismissed row is not rewritten, not revived; Dave's is, with read state and order kept.
            const erinRow = (await mine(22))[0];
            const before21 = await msg(21);
            let armed = true;
            const hooked = new Proxy(db, {
                get(t, k) {
                    if (k !== 'prepare') { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; }
                    return (sql, ...rest) => {
                        const st = t.prepare(sql, ...rest);
                        if (!/STREAM_SCHEDULED/.test(sql) || /^\s*UPDATE/i.test(sql)) return st;
                        return new Proxy(st, {
                            get(s, m) {
                                const f = s[m];
                                if ((m === 'all' || m === 'get') && typeof f === 'function') {
                                    return async (...a) => {
                                        const out = await f.apply(s, a);
                                        if (armed) { armed = false; await db.prepare('UPDATE notifications SET is_dismissed = 1 WHERE id = ?').run(erinRow.id); }
                                        return out;
                                    };
                                }
                                return typeof f === 'function' ? f.bind(s) : f;
                            },
                        });
                    };
                },
            });
            const main = consumer;
            consumer = await createEventsConsumer({ db: hooked, notifications, secrets: SECRET, now: () => clock });
            r = await post(edit(6, 'Robot build part 7', 6), { now: clock });
            consumer = main;
            assert.strictEqual(armed, false, 'the dismissal happened during the edit');
            assert.strictEqual(r.body.outcome, 'updated', JSON.stringify(r.body));
            const erinAfter = await db.prepare('SELECT message, rich_content, is_dismissed FROM notifications WHERE id = ?').get(erinRow.id);
            assert.deepStrictEqual([erinAfter.message, erinAfter.rich_content, Number(erinAfter.is_dismissed)], [erinRow.message, erinRow.rich_content, 1], 'a dismissed notice is left as it was');
            const after21 = await msg(21);
            assert.match(after21.message, /^Robot build part 7 · /);
            assert.deepStrictEqual([after21.is_read, after21.is_dismissed, String(after21.created_at)], [before21.is_read, before21.is_dismissed, String(before21.created_at)], 'unread and order stay');
            assert.strictEqual((await post(todayEvent('today.event.updated', { event_id: id, seq: 9, status: 'live' }), { now: clock })).body.outcome, 'ignored:status');
            assert.deepStrictEqual(await state(), before, 'no second row, no invented unread');
            await db.prepare('UPDATE notifications SET is_dismissed = 0 WHERE id = ?').run(erinRow.id);
            assert.strictEqual(sends, 0, 'nothing created, nothing pushed');
            notifications.create = create; notifications.createBulk = createBulk;
        }

        // Cancelled: the stream's notices leave every bell; the others stay.
        const c = await post(todayEvent('today.event.cancelled', { event_id: e1.payload.event_id, status: 'cancelled' }), { now: clock });
        assert.deepStrictEqual([c.body.outcome, c.body.detail], ['cleared', { notices: 2 }]);
        assert.ok(!(await sched(21)).some((x) => JSON.parse(x.rich_content).context.today_event_id === e1.payload.event_id));
        assert.strictEqual((await sched(21)).length, 2);
        assert.strictEqual((await post(todayEvent('today.event.cancelled', { event_id: e1.payload.event_id }, { source: 'tips' }), { now: clock })).body.outcome, 'ignored:source');

        // Out of order (review of 52305e70, point 1): Events may deliver a stream's schedule after its edit or its
        // cancellation, or retry a schedule that failed. Network keeps the latest version, so a late schedule announces
        // the stream as it is now and a cancelled one stays cancelled. Hank streams; Dave follows him.
        {
            const asHank = { actor: { type: 'user', id: HANK }, subject: { type: 'user', id: HANK } };
            const hankEvent = (type, payload = {}) => todayEvent(type, { channel: 'hank', ...payload }, asHank);
            const ofStream = async (tid) => (await db.prepare("SELECT * FROM notifications WHERE type = 'STREAM_SCHEDULED' AND rich_content::jsonb -> 'context' ->> 'today_event_id' = ?").all(tid));
            const at = (days) => new Date(clock + days * 86400000).toISOString();

            // Edits seq 2 then seq 1 arrive before the schedule: the schedule announces seq 2's title and time.
            const s1 = hankEvent('today.event.scheduled', { title: 'Old title', starts_at: at(2) });
            const tid1 = s1.payload.event_id;
            assert.strictEqual((await post(hankEvent('today.event.updated', { event_id: tid1, title: 'New title', starts_at: at(3), seq: 2 }), { now: clock })).body.outcome, 'no-notices');
            assert.strictEqual((await post(hankEvent('today.event.updated', { event_id: tid1, title: 'Middle title', starts_at: at(4), seq: 1 }), { now: clock })).body.outcome, 'stale');
            r = await post(s1, { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['notified', { followers: 1, unresolved: 0, targets: 1, notified: 1 }], JSON.stringify(r.body));
            const [n1] = await ofStream(tid1);
            assert.strictEqual(n1.user_id, 21);
            assert.match(n1.message, /^New title · /, 'the latest version, not the delayed one');
            assert.deepStrictEqual([JSON.parse(n1.rich_content).context.starts_at, JSON.parse(n1.rich_content).context.seq], [at(3), 2]);
            assert.strictEqual(n1.message.split(' · ')[1], JSON.parse(n1.rich_content).chips[0]);

            // An edit that made the stream something a schedule may not announce (too soon now) wins over the delayed schedule.
            const s2 = hankEvent('today.event.scheduled', { starts_at: at(2) });
            await post(hankEvent('today.event.updated', { event_id: s2.payload.event_id, starts_at: new Date(clock + 5 * 60000).toISOString(), seq: 1 }), { now: clock });
            assert.strictEqual((await post(s2, { now: clock })).body.outcome, 'ignored:too_soon');
            assert.strictEqual((await ofStream(s2.payload.event_id)).length, 0);

            // Cancelled before the schedule arrived: nobody is told, and a late edit does not bring it back.
            const s3 = hankEvent('today.event.scheduled');
            const tid3 = s3.payload.event_id;
            assert.deepStrictEqual((await post(hankEvent('today.event.cancelled', { event_id: tid3, status: 'cancelled', seq: 2 }), { now: clock })).body.outcome, 'cleared');
            assert.strictEqual((await post(hankEvent('today.event.updated', { event_id: tid3, title: 'Back?', seq: 5 }), { now: clock })).body.outcome, 'ignored:cancelled');
            assert.strictEqual((await post(s3, { now: clock })).body.outcome, 'ignored:cancelled');
            assert.strictEqual((await ofStream(tid3)).length, 0);

            // A schedule whose first delivery failed, then the cancellation, then the schedule's retry: still nobody.
            const s4 = hankEvent('today.event.scheduled');
            const tid4 = s4.payload.event_id;
            const { createBulk } = notifications;
            notifications.createBulk = async () => { throw new Error('database went away'); };
            const quietLog = console.error; console.error = () => {};
            const failed = await post(s4, { now: clock });
            console.error = quietLog;
            notifications.createBulk = createBulk;
            assert.strictEqual(failed.status, 500, 'not acknowledged: Events retries');
            assert.strictEqual((await post(hankEvent('today.event.cancelled', { event_id: tid4, status: 'cancelled', seq: 1 }), { now: clock })).body.outcome, 'cleared');
            const retry = await post(s4, { now: clock });
            assert.deepStrictEqual([retry.status, retry.body.duplicate, retry.body.outcome], [200, false, 'ignored:cancelled']);
            assert.strictEqual((await post(s4, { now: clock })).body.duplicate, true);
            assert.strictEqual((await ofStream(tid4)).length, 0);

            // A follower the streamer blocked is not told about a schedule either.
            await db.prepare('INSERT INTO user_blocks (blocker_subject, blocked_subject, active) VALUES (?, ?, 1)').run(HANK, DAVE);
            const s5 = hankEvent('today.event.scheduled');
            r = await post(s5, { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['no-recipients', { followers: 1, unresolved: 0, targets: 0, notified: 0 }]);
            await db.prepare('UPDATE user_blocks SET active = 0 WHERE blocker_subject = ? AND blocked_subject = ?').run(HANK, DAVE);

            // One kept version per stream, owned by Hank: the highest seq, and a cancellation for good.
            const kept = await db.prepare('SELECT today_event_id, seq, status, title FROM today_event_states WHERE owner_subject = ? ORDER BY today_event_id').all(HANK);
            assert.deepStrictEqual(kept.map((k) => [k.today_event_id, Number(k.seq), k.status]), [[tid1, 2, 'scheduled'], [s2.payload.event_id, 1, 'scheduled'], [tid3, 2, 'cancelled'], [tid4, 1, 'cancelled']]);
            assert.strictEqual(kept[0].title, 'New title');

            // A schedule held up longer than its kept versions live (review of c8876697). Today's outbox retries without
            // end and every retry carries the same event_id, whose ULID holds the time Today wrote it; the envelope's
            // timestamp is only the send attempt. Day 0: a stream for day 40 (its delivery held up), moved to day 2, then
            // cancelled; the schedule's retry reaches Network on day 31, when day 40 is inside the 14-day window.
            const T0 = clock;
            const DAY = 86400000;
            const atT = (days) => new Date(T0 + days * DAY).toISOString();
            const writtenAt = (ms, type, payload) => {
                const e = hankEvent(type, payload);
                return { ...e, event_id: ids.newId('event', ms), occurred_at: new Date(ms).toISOString() };
            };
            const keptRow = async (tid) => await db.prepare('SELECT status, seq FROM today_event_states WHERE today_event_id = ?').get(tid);
            const s6 = writtenAt(T0, 'today.event.scheduled', { title: 'Day 40 stream', starts_at: atT(40) });
            const tid6 = s6.payload.event_id;
            assert.strictEqual((await post(writtenAt(T0 + 1000, 'today.event.updated', { event_id: tid6, title: 'Day 2 stream', starts_at: atT(2), seq: 1 }), { now: clock })).body.outcome, 'no-notices');
            assert.strictEqual((await post(writtenAt(T0 + 2000, 'today.event.cancelled', { event_id: tid6, title: 'Day 2 stream', starts_at: atT(2), status: 'cancelled', seq: 2 }), { now: clock })).body.outcome, 'cleared');
            // The same, but only moved: a schedule for day 35, moved to day 3.
            const s8 = writtenAt(T0, 'today.event.scheduled', { title: 'Day 35 stream', starts_at: atT(35) });
            assert.strictEqual((await post(writtenAt(T0 + 1000, 'today.event.updated', { event_id: s8.payload.event_id, title: 'Day 3 stream', starts_at: atT(3), seq: 1 }), { now: clock })).body.outcome, 'no-notices');

            // Before expiry: on day 6 a cancelled stream's schedule (for day 10, so in the window) is still stopped by
            // the kept cancellation.
            const s7 = writtenAt(T0, 'today.event.scheduled', { title: 'Day 10 stream', starts_at: atT(10) });
            assert.strictEqual((await post(writtenAt(T0 + 1000, 'today.event.cancelled', { event_id: s7.payload.event_id, starts_at: atT(10), status: 'cancelled', seq: 1 }), { now: clock })).body.outcome, 'cleared');
            clock = T0 + 6 * DAY;
            assert.strictEqual((await post({ ...s7, occurred_at: new Date(clock).toISOString() }, { now: clock })).body.outcome, 'ignored:cancelled');
            // The kept versions outlive the window a schedule is taken in: a prune on day 29 leaves them.
            clock = T0 + 29 * DAY;
            await post(writtenAt(clock, 'today.event.cancelled', { event_id: tev(), status: 'cancelled', seq: 1 }), { now: clock });
            assert.deepStrictEqual([(await keptRow(tid6))?.status, (await keptRow(s8.payload.event_id))?.status], ['cancelled', 'scheduled']);

            // Day 31: the prune takes them (expiry), and the old schedules announce nothing, through every retry.
            clock = T0 + 31 * DAY;
            await post(writtenAt(clock, 'today.event.cancelled', { event_id: tev(), status: 'cancelled', seq: 1 }), { now: clock });
            assert.deepStrictEqual([await keptRow(tid6), await keptRow(s8.payload.event_id)], [undefined, undefined], 'pruned 30 days after their last change');
            const retried = { ...s6, occurred_at: new Date(clock).toISOString() };
            r = await post(retried, { now: clock });
            assert.deepStrictEqual([r.status, r.body.duplicate, r.body.outcome], [200, false, 'ignored:expired'], JSON.stringify(r.body));
            assert.strictEqual((await post(retried, { now: clock })).body.duplicate, true, 'a further retry is the inbox\'s');
            assert.strictEqual((await post({ ...s8, occurred_at: new Date(clock).toISOString() }, { now: clock })).body.outcome, 'ignored:expired');
            assert.deepStrictEqual([(await ofStream(tid6)).length, (await ofStream(s8.payload.event_id)).length], [0, 0], 'the moved and cancelled streams are announced to nobody');

            // The window itself: a schedule Today wrote just inside 7 days ago is announced; one just outside is not.
            const young = writtenAt(clock - TODAY_SCHEDULE_MAX_AGE_MS + 60000, 'today.event.scheduled', { title: 'Six days late', starts_at: atT(33) });
            assert.strictEqual((await post(young, { now: clock })).body.outcome, 'notified');
            assert.strictEqual((await ofStream(young.payload.event_id)).length, 1);
            const old = writtenAt(clock - TODAY_SCHEDULE_MAX_AGE_MS - 60000, 'today.event.scheduled', { title: 'Seven days late', starts_at: atT(33) });
            assert.strictEqual((await post(old, { now: clock })).body.outcome, 'ignored:expired');
            assert.strictEqual((await ofStream(old.payload.event_id)).length, 0);
            assert.ok(TODAY_STATE_KEEP_MS > TODAY_SCHEDULE_MAX_AGE_MS, 'kept versions outlive the schedule window');
            assert.strictEqual(eventIdTime(ids.newId('event', T0)), T0);

            // An edit held up past its kept version's expiry (review of 4635e86d, point 1). Day 40: a stream for day 43 is
            // announced to Dave; its first edit (seq 1, a new title and time) is held up; the stream goes live (seq 2),
            // which the kept version records. Day 71 the prune takes that version; on day 72 the old edit's retry must not
            // put the live stream back to scheduled, rewrite Dave's notice, or bring a kept version back.
            const B = T0 + 40 * DAY;
            clock = B;
            const s9 = writtenAt(B, 'today.event.scheduled', { title: 'Day 43 stream', starts_at: atT(43) });
            const tid9 = s9.payload.event_id;
            assert.strictEqual((await post(s9, { now: clock })).body.outcome, 'notified');
            const heldEdit = writtenAt(B + 1000, 'today.event.updated', { event_id: tid9, title: 'Moved stream', starts_at: atT(44), seq: 1 });
            r = await post(writtenAt(B + 2000, 'today.event.updated', { event_id: tid9, title: 'Day 43 stream', starts_at: atT(43), status: 'live', seq: 2 }), { now: clock });
            assert.strictEqual(r.body.outcome, 'ignored:status');
            assert.deepStrictEqual([(await keptRow(tid9)).status, Number((await keptRow(tid9)).seq)], ['live', 2]);
            const [n9] = await ofStream(tid9);
            assert.match(n9.message, /^Day 43 stream · /);
            clock = B + 31 * DAY;
            await post(writtenAt(clock, 'today.event.cancelled', { event_id: tev(), status: 'cancelled', seq: 1 }), { now: clock });
            assert.strictEqual(await keptRow(tid9), undefined, 'the live version is pruned 30 days after its last change');
            clock = B + 32 * DAY;
            const retriedEdit = { ...heldEdit, occurred_at: new Date(clock).toISOString() };
            r = await post(retriedEdit, { now: clock });
            assert.deepStrictEqual([r.status, r.body.duplicate, r.body.outcome], [200, false, 'ignored:expired'], JSON.stringify(r.body));
            assert.strictEqual((await post(retriedEdit, { now: clock })).body.duplicate, true, 'a further retry is the inbox\'s');
            assert.strictEqual(await keptRow(tid9), undefined, 'no kept version comes back as scheduled');
            const [m9] = await ofStream(tid9);
            assert.deepStrictEqual([m9.message, m9.rich_content, Number(m9.is_read), Number(m9.is_dismissed)], [n9.message, n9.rich_content, Number(n9.is_read), Number(n9.is_dismissed)], 'the notice keeps what it had');
            // The edit window itself: an edit Today wrote just inside 7 days ago is applied; one just outside is not.
            const s10 = writtenAt(clock, 'today.event.scheduled', { title: 'Day 75 stream', starts_at: atT(75) });
            assert.strictEqual((await post(s10, { now: clock })).body.outcome, 'notified');
            r = await post(writtenAt(clock - TODAY_SCHEDULE_MAX_AGE_MS + 60000, 'today.event.updated', { event_id: s10.payload.event_id, title: 'Inside the window', starts_at: atT(76), seq: 1 }), { now: clock });
            assert.deepStrictEqual([r.body.outcome, r.body.detail], ['updated', { notices: 1, updated: 1 }], JSON.stringify(r.body));
            r = await post(writtenAt(clock - TODAY_SCHEDULE_MAX_AGE_MS - 60000, 'today.event.updated', { event_id: s10.payload.event_id, title: 'Outside the window', starts_at: atT(77), seq: 2 }), { now: clock });
            assert.strictEqual(r.body.outcome, 'ignored:expired');
            assert.match((await ofStream(s10.payload.event_id))[0].message, /^Inside the window · /);
            assert.strictEqual(Number((await keptRow(s10.payload.event_id)).seq), 1);
            clock = T0;
        }

        // Erasure holds across delayed events (review of 4635e86d, point 2). Ivy streams and Dave follows her. Her edit,
        // cancellation and a second schedule are held up while her account is erased; when they arrive they keep no
        // version of her streams and tell nobody anything. Every Today handler takes the erasure fence (her users row,
        // FOR SHARE) before it writes, the lock erasure takes FOR UPDATE before it deletes.
        {
            const accounts = require('../server/identity/account-data');
            const IVY = ids.newId('user');
            await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, display_name) VALUES (26, 'ivy', 'x', ?, 'Ivy')").run(IVY);
            await follow(DAVE, IVY);
            const asIvy = { actor: { type: 'user', id: IVY }, subject: { type: 'user', id: IVY } };
            const ivyEvent = (type, payload = {}) => todayEvent(type, { channel: 'ivy', ...payload }, asIvy);
            const ofStream = async (tid) => (await db.prepare("SELECT * FROM notifications WHERE type = 'STREAM_SCHEDULED' AND rich_content::jsonb -> 'context' ->> 'today_event_id' = ?").all(tid));
            const keptOfIvy = async () => Number((await db.prepare('SELECT COUNT(*) AS n FROM today_event_states WHERE owner_subject = ?').get(IVY)).n);
            const at = (days) => new Date(clock + days * 86400000).toISOString();
            const s1 = ivyEvent('today.event.scheduled', { title: 'Ivy paints', starts_at: at(2) });
            const tid = s1.payload.event_id;
            assert.strictEqual((await post(s1, { now: clock })).body.outcome, 'notified');

            // Before erasure: the fence (a FOR SHARE read of her users row) runs before the kept version is written.
            const order = [];
            const traced = new Proxy(db, {
                get(t, k) {
                    if (k !== 'prepare') { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; }
                    return (sql, ...rest) => {
                        const st = t.prepare(sql, ...rest);
                        return new Proxy(st, {
                            get(x, m) {
                                const f = x[m];
                                if (['run', 'get', 'all'].includes(m) && typeof f === 'function') return (...a) => { order.push(String(sql)); return f.apply(x, a); };
                                return typeof f === 'function' ? f.bind(x) : f;
                            },
                        });
                    };
                },
            });
            const main = consumer;
            consumer = await createEventsConsumer({ db: traced, notifications, secrets: SECRET, now: () => clock });
            r = await post(ivyEvent('today.event.updated', { event_id: tid, title: 'Ivy paints again', starts_at: at(3), seq: 1 }), { now: clock });
            consumer = main;
            assert.strictEqual(r.body.outcome, 'updated', JSON.stringify(r.body));
            const fenceAt = order.findIndex((q) => /FROM users WHERE subject_id = \? FOR SHARE/.test(q));
            const keepAt = order.findIndex((q) => /INSERT INTO today_event_states/.test(q));
            const editAt = order.findIndex((q) => /UPDATE notifications n SET message/.test(q));
            assert.ok(fenceAt >= 0 && fenceAt < keepAt && fenceAt < editAt, `the owner fence comes first: ${fenceAt} ${keepAt} ${editAt}`);
            assert.strictEqual(await keptOfIvy(), 1);

            // Held up while Ivy's account is erased.
            const heldEdit = ivyEvent('today.event.updated', { event_id: tid, title: 'Ivy paints, moved', starts_at: at(4), seq: 2 });
            const heldCancel = ivyEvent('today.event.cancelled', { event_id: tid, status: 'cancelled', seq: 3 });
            const heldSchedule = ivyEvent('today.event.scheduled', { title: 'Ivy sculpts', starts_at: at(5) });
            const ivy = await db.prepare('SELECT * FROM users WHERE id = 26').get();
            const asked = await accounts.scheduleDeletion(db, ivy, { auth_time: Math.floor(Date.now() / 1000) }, 'ivy');
            const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(asked.body.deletion_id);
            assert.ok(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), 'erased');
            assert.strictEqual(await keptOfIvy(), 0, 'erasure takes her kept versions');
            const [left] = await ofStream(tid);
            assert.deepStrictEqual([left.sender_id, left.sender_name], [null, 'Deleted account']);

            // They arrive now: nothing of hers comes back, nobody is told, the notice Dave has is not rewritten.
            r = await post(heldEdit, { now: clock });
            assert.deepStrictEqual([r.status, r.body.outcome], [200, 'ignored:channel'], JSON.stringify(r.body));
            assert.strictEqual(await keptOfIvy(), 0, 'a delayed edit keeps no version of an erased streamer\'s stream');
            r = await post(heldCancel, { now: clock });
            assert.deepStrictEqual([r.status, r.body.outcome], [200, 'cleared'], JSON.stringify(r.body));
            assert.strictEqual(await keptOfIvy(), 0, 'nor does a delayed cancellation');
            r = await post(heldSchedule, { now: clock });
            assert.deepStrictEqual([r.status, r.body.outcome], [200, 'ignored:channel'], JSON.stringify(r.body));
            assert.strictEqual((await ofStream(heldSchedule.payload.event_id)).length, 0);
            const after = await ofStream(tid);
            assert.deepStrictEqual(after.map((x) => [x.message.split(' · ')[0], x.sender_id, x.sender_name, Number(x.is_dismissed)]), [['Ivy paints again', null, 'Deleted account', 1]], 'not rewritten; only cleared');
            assert.strictEqual(Number((await db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE sender_name = 'Ivy' OR message LIKE 'Ivy sculpts%'").get()).n), 0, 'her name is on nothing new');

            // The previous release erases without knowing today_event_states (a rollback after this one kept her
            // stream): its row stays under her tombstone, for a stream far ahead. The next kept version of anyone's
            // stream prunes it; a live streamer's row stays.
            await db.prepare(`INSERT INTO today_event_states (today_event_id, owner_subject, seq, status, title, channel, starts_at, visibility, updated_at)
                VALUES ('tev_01JIVYROLLBACK000001', ?, 1, 'scheduled', 'Ivy paints, far ahead', 'ivy', ?, 'public', ?)`).run(IVY, at(300), new Date(clock).toISOString());
            const other = todayEvent('today.event.cancelled', { status: 'cancelled', seq: 1 });
            assert.strictEqual((await post(other, { now: clock })).body.outcome, 'cleared');
            assert.strictEqual(await keptOfIvy(), 0, 'a kept row an older release left for an erased streamer is pruned');
            assert.strictEqual(Number((await db.prepare('SELECT COUNT(*) AS n FROM today_event_states WHERE today_event_id = ?').get(other.payload.event_id)).n), 1, 'the live streamer\'s version is kept');
        }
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
