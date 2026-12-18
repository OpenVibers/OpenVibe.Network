'use strict';
// Keyed notifications (M28): (recipient, key) is one row. A repeating condition upserts in place
// (count and last_at move, first_at stays, unread stays one honest row), resolve marks it resolved
// and read, a later active upsert reactivates it, and the recipient's own mutes skip sightings
// without blocking resolves. Updates announce for the badge but never re-push (browser pushes fire
// on first creation only — the fake pushNotifier counts them).
//   node --import ./test/helpers/pg-preload.mjs test/notification-upsert.test.js
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { getDb } = require('../server/db/database');
const { NotificationService, NOTIFICATION_EVENT } = require('../server/notifications/notification-service');
const eventRelay = require('../server/developer/event-relay');
const pushService = require('../server/push/push-service');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const db = getDb();
    const ALICE = ids.newId('user'), BOB = ids.newId('user');
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, is_anon) VALUES (1, 'alice', 'x', ?, 0), (2, 'bob', 'x', ?, 0)").run(ALICE, BOB);
    const svc = new NotificationService(db);
    const outbox = async () => (await db.prepare(`SELECT envelope FROM ${eventRelay.TABLE} ORDER BY id`).all()).map((r) => r.envelope).filter((e) => e.event_type === NOTIFICATION_EVENT);
    const KEY = 'stream-no-sound:kim';
    const base = { user_id: 1, key: KEY, type: 'STREAM_ALERT', title: 'No sound on the stream', severity: 'warning', service: 'live', actions: [{ label: 'Fix it', url: '/dashboard/streams' }] };

    let pushes = 0;
    const origSend = pushService.sendPush;
    pushService.sendPush = async () => { pushes++; };

    // First sighting: one row, count 1, one event, one browser push.
    const first = await svc.upsert(base);
    assert.strictEqual(first.created, true);
    assert.strictEqual(first.notification.count, 1);
    assert.strictEqual(first.notification.key, KEY);
    assert.strictEqual(first.notification.state, 'active');
    assert.strictEqual(first.notification.severity, 'warning');
    assert.deepStrictEqual(first.notification.actions, base.actions);

    assert.strictEqual(first.notification.first_at, first.notification.last_at);
    assert.strictEqual(await svc.getUnreadCount(1), 1);
    assert.strictEqual((await outbox()).length, 1);
    assert.strictEqual(pushes, 1, 'first creation pushes once');

    // Repeat sightings: same row, count moves, first_at stays, unread stays one, no new push.
    await wait(1100);
    const again = await svc.upsert({ ...base, title: 'Still no sound' });
    assert.strictEqual(again.created, false);
    assert.strictEqual(again.notification.id, first.notification.id, 'same row');
    assert.strictEqual(again.notification.count, 2);
    assert.strictEqual(again.notification.title, 'Still no sound', 'fields refresh');
    assert.strictEqual(again.notification.first_at, first.notification.first_at, 'first sighting kept');
    assert.ok(again.notification.last_at > again.notification.first_at, 'last sighting moved');
    assert.strictEqual(await svc.getUnreadCount(1), 1, 'one honest unread row, not two');
    assert.strictEqual(pushes, 1, 'updates never re-push');
    assert.strictEqual((await outbox()).length, 2, 'the badge still hears about the update');
    assert.strictEqual((await outbox())[1].payload.unread_count, 1);

    // Dismissed, then seen again: re-surfaces once (unread again, same row).
    await svc.dismiss(first.notification.id, 1);
    assert.strictEqual(await svc.getUnreadCount(1), 0);
    const resurfaced = await svc.upsert(base);
    assert.strictEqual(resurfaced.notification.count, 3);
    assert.strictEqual(await svc.getUnreadCount(1), 1, 're-surfaced once');

    // Resolve: shown resolved and read, row stays listed; a new sighting reactivates it.
    const resolved = await svc.resolve(1, 'live', KEY, {});
    assert.strictEqual(resolved.state, 'resolved');
    assert.ok(resolved.resolved_at, 'resolved_at stamped');
    assert.strictEqual(await svc.getUnreadCount(1), 0, 'resolved is not unread');
    const listed = await svc.getForUser(1, {});
    assert.strictEqual(listed.total, 1, 'resolved rows stay in history');
    const reactivated = await svc.upsert(base);
    assert.strictEqual(reactivated.notification.state, 'active');
    assert.strictEqual(reactivated.notification.resolved_at, null);
    assert.strictEqual(await svc.getUnreadCount(1), 1);
    assert.strictEqual(await svc.resolve(1, 'live', 'no-such-key', {}), null, 'resolving a missing key is null, not an error');

    // A first sighting that arrives already resolved is born read (22:04): the unread bit
    // belongs to active rows, whichever path created them -- the insert must not leave a
    // resolved row counting against the badge.
    const bornResolved = await svc.upsert({ ...base, user_id: 2, key: 'born-resolved:key', state: 'resolved' });
    assert.strictEqual(bornResolved.created, true);
    assert.strictEqual(bornResolved.notification.state, 'resolved');
    assert.ok(bornResolved.notification.resolved_at, 'resolved_at stamped on creation');
    assert.strictEqual(await svc.getUnreadCount(2), 0, 'a resolved first sighting is not unread');

    // Reactivation drops the resolution deadline (01:40): an alert resolved with a fade-out
    // expiry, sighted active again, must not inherit that expiry and vanish on schedule.
    const expFirst = await svc.upsert({ ...base, user_id: 2, key: 'expiry:key' });
    const fade = '2999-01-01 00:00:00';
    await svc.resolve(2, 'live', 'expiry:key', { expires_at: fade });
    assert.strictEqual((await svc.getById(expFirst.notification.id)).expires_at, fade, 'the resolution deadline is stored');
    const reactivatedExp = await svc.upsert({ ...base, user_id: 2, key: 'expiry:key' });
    assert.strictEqual(reactivatedExp.notification.state, 'active');
    assert.notStrictEqual((await svc.getById(expFirst.notification.id)).expires_at, fade, 'reactivation does not inherit the old resolution timeout');

    // Default-expiry path (03:27): creation with NO explicit expiry works, and an explicit
    // expiry is stored as given (the path that called the then-undefined expiryFor).
    const noExp = await svc.upsert({ ...base, user_id: 2, key: 'expiry:default' });
    assert.strictEqual(noExp.created, true, 'creation with no explicit expiry');
    assert.strictEqual(noExp.notification.expires_at, null, 'no explicit expiry and no type default: no deadline');
    const explicit = '2030-01-01 00:00:00';
    const withExp = await svc.upsert({ ...base, user_id: 2, key: 'expiry:explicit', expires_at: explicit });
    assert.strictEqual(withExp.created, true, 'creation with an explicit expiry');
    assert.strictEqual((await svc.getById(withExp.notification.id)).expires_at, explicit, 'the explicit expiry is stored as given');

    // Same-day deletion (05:46): an ISO 'T…Z' expiry earlier today must normalize to the
    // rows' space format and be deleted by cleanExpired today -- as raw text it would
    // sort after the same-day cutoff and linger until tomorrow. Both write paths.
    const todayIso = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
    const sameDay = await svc.upsert({ ...base, user_id: 2, key: 'expiry:same-day', expires_at: todayIso });
    assert.strictEqual((await svc.getById(sameDay.notification.id)).expires_at, `${todayIso.slice(0, 10)} 00:00:00`, 'an ISO expiry is normalized to the rows format on upsert');
    const sameDay2 = await svc.upsert({ ...base, user_id: 2, key: 'expiry:same-day-resolve' });
    await svc.resolve(2, 'live', 'expiry:same-day-resolve', { expires_at: todayIso });
    assert.strictEqual((await svc.getById(sameDay2.notification.id)).expires_at, `${todayIso.slice(0, 10)} 00:00:00`, 'an ISO expiry is normalized on resolve too');
    await svc.cleanExpired();
    assert.ok(!(await svc.getById(sameDay.notification.id)), 'the same-day expired alert is deleted today, not tomorrow');
    assert.ok(!(await svc.getById(sameDay2.notification.id)), 'the resolved same-day expiry is deleted today too');

    // Cleanup ages keyed rows by last activity (01:40): a refreshed alert survives on its
    // last_at however old its creation, and ages out once idle past the retention.
    const ageFirst = await svc.upsert({ ...base, user_id: 2, key: 'aging:key' });
    await db.prepare("UPDATE notifications SET created_at = '2020-01-01 00:00:00', last_at = datetime('now') WHERE id = ?").run(ageFirst.notification.id);
    await svc.cleanOld(90);
    assert.ok(await svc.getById(ageFirst.notification.id), 'a refreshed alert survives cleanup by last activity, not creation');
    await db.prepare("UPDATE notifications SET last_at = '2020-01-01 00:00:00' WHERE id = ?").run(ageFirst.notification.id);
    await svc.cleanOld(90);
    assert.ok(!(await svc.getById(ageFirst.notification.id)), 'an idle alert ages out by last activity');

    // Service isolation (M28 review): the same key string under another namespace is another row.
    // A chat-scoped resolve/mute/upsert can never reach the live row, and vice versa.
    const chatFirst = await svc.upsert({ ...base, service: 'chat', title: 'Chat-side alert' });
    assert.strictEqual(chatFirst.created, true);
    assert.notStrictEqual(chatFirst.notification.id, first.notification.id, 'the same key under chat is its own row');
    const chatResolved = await svc.resolve(1, 'chat', KEY, {});
    assert.strictEqual(chatResolved.state, 'resolved');
    assert.strictEqual((await svc.getById(first.notification.id)).state, 'active', 'chat resolving its key leaves the live alert active');
    await svc.mute(1, { key: KEY, service: 'chat' });
    assert.deepStrictEqual(await svc.upsert({ ...base, service: 'chat' }), { muted: true }, 'a chat key-mute silences chat sightings');
    assert.strictEqual((await svc.getById(chatFirst.notification.id)).count, 1, 'the muted chat sighting did not count');
    assert.strictEqual((await svc.getById(first.notification.id)).count, 4, 'the live row is untouched by chat mutes and resolves');
    await svc.unmute(1, { key: KEY, service: 'chat' });
    assert.ok(await svc.resolve(1, 'live', KEY, {}), 'the owning namespace resolves its own row');

    // The recipient's mutes: by key and by type; resolves still land while muted.
    await svc.mute(1, { key: KEY, service: 'live' });
    const muted = await svc.upsert(base);
    assert.deepStrictEqual(muted, { muted: true });
    assert.strictEqual((await svc.getById(first.notification.id)).count, 4, 'a muted sighting does not count');
    assert.ok(await svc.resolve(1, 'live', KEY, {}), 'resolve lands while muted');
    await svc.unmute(1, { key: KEY, service: 'live' });
    const afterUnmute = await svc.upsert(base);
    assert.strictEqual(afterUnmute.notification.count, 5, 'unmuted sightings count again');
    await svc.mute(1, { type: 'STREAM_ALERT' });
    assert.deepStrictEqual(await svc.upsert(base), { muted: true }, 'a type mute covers its keys');
    await svc.unmute(1, { type: 'STREAM_ALERT' });
    assert.ok((await svc.listMutes(1)).length === 0);

    // Concurrent first sightings (atomic upsert): two racers, one row, counts 1 and 2, no error
    // and no dropped sighting.
    const raceBase = { ...base, key: 'race:key' };
    const [raceA, raceB] = await Promise.all([svc.upsert(raceBase), svc.upsert(raceBase)]);
    assert.deepStrictEqual([raceA.created, raceB.created].sort(), [false, true], 'exactly one racer creates the row');
    assert.deepStrictEqual([raceA.notification.count, raceB.notification.count].sort((a, b) => a - b), [1, 2], 'both sightings count');
    const raceRows = await db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id = 1 AND service = 'live' AND notif_key = 'race:key'").get();
    assert.strictEqual(Number(raceRows.c), 1, 'one stored row for the raced key');

    // Bad keys and a missing namespace are refused before anything is stored.
    await assert.rejects(() => svc.upsert({ ...base, key: 'race:key', service: '' }), (e) => e.status === 400, 'the namespace is required');
    await assert.rejects(() => svc.resolve(1, '', KEY, {}), (e) => e.status === 400, 'resolve is namespace-scoped too');
    await assert.rejects(() => svc.mute(1, { key: KEY }), (e) => e.status === 400, 'a keyed mute without its service is refused (02:08)');
    await assert.rejects(() => svc.unmute(1, { key: KEY, service: '' }), (e) => e.status === 400, 'a keyed unmute without its service is refused');
    await assert.rejects(() => svc.upsert({ ...base, key: 'Bad Key!' }), (e) => e.status === 400);
    await assert.rejects(() => svc.upsert({ user_id: 1, type: 'STREAM_ALERT' }), (e) => e.status === 400);

    // Ordering: an updated keyed row floats above a plain newer notification (last_at DESC).
    await svc.create({ user_id: 1, type: 'CONTENT_REPLY', title: 'plain newer', sender_id: 2 });
    await wait(1100);
    await svc.upsert(base);
    const ordered = await svc.getForUser(1, {});
    assert.strictEqual(ordered.notifications[0].key, KEY, 'the just-updated alert leads the list');

    // Oversize actions are refused whole, never sliced into invalid JSON (03:48):
    // the write fails before any row exists, through the same 400 the route maps.
    const bigActions = [{ label: 'x'.repeat(4100), url: '/x' }];
    let bigErr = null;
    try { await svc.upsert({ ...base, key: 'stream-no-sound:big', actions: bigActions }); } catch (e) { bigErr = e; }
    assert.ok(bigErr && bigErr.status === 400 && bigErr.code === 'notification.invalid', `oversize actions refused before writing (got ${bigErr && bigErr.code})`);
    assert.strictEqual((await db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE notif_key = ?').get('stream-no-sound:big')).n, 0, 'nothing was written for the oversize upsert');
    // Just under the cap, actions round-trip intact (no button silently lost on read).
    const fitActions = [{ label: 'y'.repeat(3900), url: '/y' }];
    const fit = await svc.upsert({ ...base, key: 'stream-no-sound:fit', actions: fitActions });
    assert.deepStrictEqual(fit.notification.actions, fitActions, 'under-cap actions survive the read intact');
    pushService.sendPush = origSend;
    console.log('notification upsert: one row per key, honest unread, resolve/reactivate, mutes, ordering');
})().catch((e) => { console.error(e); process.exit(1); });
