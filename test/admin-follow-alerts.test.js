'use strict';
// Admin Analytics — "Alerts after a follow" (GET /api/admin/analytics/follow-alerts): of the people who followed in a
// week, how many already had device alerts on and how many added a device within a day of any of their follows:
// subscriptions people made, never notices sent, labelled as a time proxy. A device registered again is not an add,
// a further device is, and a day still running is pending, not a no. Admins only; the panel draws it on the overview.
//   node --import ./test/helpers/pg-preload.mjs test/admin-follow-alerts.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const createAnalyticsRoutes = require('../server/admin/analytics-routes');
const pushService = require('../server/push/push-service');

(async () => {
    const db = getDb();
    const now = Date.now();
    const H = 3600 * 1000, D = 24 * H;
    const iso = (ms) => new Date(ms).toISOString();                                     // user_follows: ISO, milliseconds
    const secs = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');     // push_subscriptions: whole seconds

    const person = async (name) => {
        const subject = `usr_fa${name}`;
        const id = (await db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id').run(`fa_${name}`, 'x', subject)).lastInsertRowid;
        return { id, subject };
    };
    const streamer = await person('streamer');
    const other = await person('other');
    const follow = (who, at, { target = streamer, active = 1 } = {}) => db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active, created_at, updated_at) VALUES (?, 'channel', ?, ?, ?, ?)")
        .run(who.subject, target.subject, active, iso(at), iso(at));
    let device = 0;
    const subscribe = (who, at) => db.prepare('INSERT INTO push_subscriptions (user_id, endpoint, keys_p256dh, keys_auth, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(who.id, `https://push.example.test/${++device}`, 'p', 'a', secs(at));

    // This week.
    const took = await person('took');            // follows, turns alerts on an hour later: uptake
    await follow(took, now - 2 * D); await subscribe(took, now - 2 * D + H);
    const had = await person('had');              // already had alerts on a month ago: never offered; two follows, one person
    await subscribe(had, now - 30 * D); await follow(had, now - 2 * D); await follow(had, now - 2 * D + H, { target: other });
    const late = await person('late');            // turned on two days after the follow: not this offer
    await follow(late, now - 3 * D); await subscribe(late, now - D);
    const declined = await person('declined');    // followed, never turned on
    await follow(declined, now - 2 * D);
    const gone = await person('gone');            // followed and unfollowed: the row is off, not counted
    await follow(gone, now - 2 * D, { active: 0 });
    const quick = await person('quick');          // subscribed in the same second as the follow: after it, not before
    const second = Math.floor((now - D) / 1000) * 1000;
    await follow(quick, second + 500); await subscribe(quick, second);
    // A device registered again (push-service subscribe, the path browsers take) keeps its created_at: not an add.
    const log = console.log; console.log = () => {};
    await pushService.initVapid(db);
    console.log = log;
    const keys = { p256dh: 'p', auth: 'a' };
    const refresher = await person('refresher');  // a device on for a month, registered again two hours after a follow
    await pushService.subscribe(refresher.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/refresher', keys });
    await db.prepare('UPDATE push_subscriptions SET created_at = ? WHERE endpoint = ?').run(secs(now - 30 * D), 'https://fcm.googleapis.com/fcm/send/refresher');
    await follow(refresher, now - 2 * H);
    await pushService.subscribe(refresher.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/refresher', keys });
    const twoDevices = await person('second');    // alerts on one device; turns them on on a second one after the follow
    await subscribe(twoDevices, now - 30 * D); await follow(twoDevices, now - 2 * D); await subscribe(twoDevices, now - 2 * D + 2 * H);
    const laterFollow = await person('later');    // a first follow declined, a later one taken
    await follow(laterFollow, now - 5 * D); await follow(laterFollow, now - 2 * D, { target: other }); await subscribe(laterFollow, now - 2 * D + H);
    const fresh = await person('fresh');          // followed an hour ago, no device yet: pending, not a no
    await follow(fresh, now - H);
    // The week before.
    const earlier = await person('earlier');
    await follow(earlier, now - 10 * D); await subscribe(earlier, now - 10 * D + 2 * H);
    // Notices sent change nothing here.
    await db.prepare("INSERT INTO notifications (user_id, type, title, message) VALUES (?, 'STREAM_LIVE', 'Live', 'Live now')").run(declined.id).catch(() => {});

    const requireAuth = (req, res, next) => { const u = req.headers['x-test-user']; if (!u) return res.status(401).json({ error: 'Authentication required' }); req.user = JSON.parse(u); next(); };
    const app = express();
    app.use('/api/admin/analytics', createAnalyticsRoutes({ db, getStats: async () => ({}) }, requireAuth, { services: {} }));
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${srv.address().port}/api/admin/analytics/follow-alerts`;
    const get = async (user) => { const r = await fetch(base, { headers: user ? { 'x-test-user': JSON.stringify(user) } : {} }); return { status: r.status, body: await r.json().catch(() => null), cache: r.headers.get('cache-control') }; };
    try {
        assert.strictEqual((await get(null)).status, 401);
        assert.strictEqual((await get({ id: 2, role: 'global_mod' })).status, 403, 'admins only');
        const r = await get({ id: 1, role: 'admin' });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.match(r.cache, /no-store/);
        const fa = r.body.follow_alerts;
        assert.strictEqual(fa.uptake_hours, 24);
        assert.strictEqual(fa.measure, 'time_proxy', 'labelled as a time proxy: Network is not told which switch turned a device on');
        const pick = (w) => { const { from, to, ...rest } = w; return rest; };
        assert.deepStrictEqual(pick(fa.this_week), {
            follows: 11, followers: 9, already_on: 3, turned_on: 4, another_device: 1, pending: 2, decided: 7, uptake_pct: 57.1, devices_added: 5,
        }, 'took, quick, second (a further device) and later (a later follow) added a device; had, refresher and second were already on; '
            + 'the refresh is not an add; late was too late; declined never; refresher and fresh are still inside the day; gone unfollowed');
        assert.deepStrictEqual(pick(fa.last_week), {
            follows: 1, followers: 1, already_on: 0, turned_on: 1, another_device: 0, pending: 0, decided: 1, uptake_pct: 100, devices_added: 1,
        }, 'the seven days before');
        assert.deepStrictEqual(fa.now, { people_with_push: 8, devices: 9 }, 'who has alerts on now');
        assert.ok(fa.this_week.from < fa.this_week.to && fa.last_week.to === fa.this_week.from, 'two weeks side by side');
        assert.ok(!JSON.stringify(fa).includes('usr_fa'), 'counts only, never a person');

        // The panel: a section on the overview and the route it asks.
        const js = fs.readFileSync(path.join(__dirname, '../public/js/admin/analytics.js'), 'utf8');
        const html = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');
        assert.match(js, /\/api\/admin\/analytics\/follow-alerts/);
        assert.match(js, /function loadFollowAlerts\(/);
        assert.match(js, /loadFollowAlerts\(\);/);
        assert.match(html, /id="analytics-follow-alerts"/);
        assert.match(js, /time proxy/, 'the panel says it is a time proxy');
        assert.match(js, /pending/, 'the panel shows pending apart');

        // An endpoint that moves to another person is a new registration for them: its created_at starts again.
        const moved = 'https://fcm.googleapis.com/fcm/send/moved';
        await pushService.subscribe(streamer.id, { endpoint: moved, keys });
        await db.prepare('UPDATE push_subscriptions SET created_at = ? WHERE endpoint = ?').run(secs(now - 30 * D), moved);
        await pushService.subscribe(streamer.id, { endpoint: moved, keys });
        assert.strictEqual((await db.prepare('SELECT created_at FROM push_subscriptions WHERE endpoint = ?').get(moved)).created_at, secs(now - 30 * D), 'the same person again keeps it');
        await pushService.subscribe(other.id, { endpoint: moved, keys });
        const row = await db.prepare('SELECT user_id, created_at FROM push_subscriptions WHERE endpoint = ?').get(moved);
        assert.strictEqual(Number(row.user_id), Number(other.id));
        assert.ok(row.created_at > secs(now - H), `another person starts again (${row.created_at})`);
        console.log('admin follow alerts: all checks passed');
    } finally {
        srv.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
