'use strict';
// Push uptake by source (plan 194): a device turned on for push adds one to today's count for where the page says it
// was turned on from (the Follow offer, the bell, a settings page; anything else 'unknown'), in push_uptake_daily, which
// keeps no person. The same request again, twice at once, or a refresh counts once; an endpoint that moves to another
// person counts for them. The admin "Alerts after a follow" card reports the offer's devices, not notices sent.
//   node --import ./test/helpers/pg-preload.mjs test/push-uptake-source.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const createAnalyticsRoutes = require('../server/admin/analytics-routes');
const pushService = require('../server/push/push-service');
const pushRoutes = require('../server/push/routes');

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    await pushService.initVapid(db);
    console.log = log;
    const person = async (name) => (await db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id')
        .run(`pu_${name}`, 'x', `usr_pu${name}`)).lastInsertRowid;
    const ann = await person('ann'), bob = await person('bob');
    const keys = { p256dh: 'p', auth: 'a' };
    const dev = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/pu-${n}`, keys });
    const counts = async () => Object.fromEntries((await db.prepare('SELECT source, added FROM push_uptake_daily WHERE day = substring(ov_now(), 1, 10)').all())
        .map((r) => [r.source, Number(r.added)]));

    // The page posts { subscription, source } (the route passes source on).
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: Number(req.headers['x-test-user']) }; next(); });
    app.use('/api/push', pushRoutes);
    const requireAuth = (req, res, next) => { req.user = { id: 1, role: 'admin' }; next(); };
    app.use('/api/admin/analytics', createAnalyticsRoutes({ db, getStats: async () => ({}) }, requireAuth, { services: {} }));
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${srv.address().port}`;
    const post = async (user, body) => { const r = await fetch(`${base}/api/push/subscribe`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-test-user': String(user) }, body: JSON.stringify(body) }); return r.status; };
    try {
        assert.strictEqual(await post(ann, { subscription: dev(1), source: 'follow_offer' }), 200);
        assert.deepStrictEqual(await counts(), { follow_offer: 1 }, 'a device turned on from the Follow offer is counted for it');

        // LATE OR TWICE: the same request again (a retry after a lost reply, a refresh) adds nothing.
        assert.strictEqual(await post(ann, { subscription: dev(1), source: 'follow_offer' }), 200);
        assert.deepStrictEqual(await counts(), { follow_offer: 1 }, 'a device saved again is not counted again');
        // Two at once for one new device count once.
        const both = await Promise.all([pushService.subscribe(ann, dev(2), { source: 'follow_offer' }), pushService.subscribe(ann, dev(2), { source: 'follow_offer' })]);
        assert.deepStrictEqual(both.map((r) => r.added).sort(), [false, true], 'two at once: one add');
        assert.deepStrictEqual(await counts(), { follow_offer: 2 });

        // Sources: the bell, a settings page; anything else and nothing are 'unknown'.
        await post(ann, { subscription: dev(3), source: 'bell' });
        await post(ann, { subscription: dev(4), source: 'settings' });
        await post(ann, { subscription: dev(5), source: 'usr_puann' });
        await post(ann, { subscription: dev(6), source: { a: 1 } });
        await post(ann, { subscription: dev(7) });
        assert.deepStrictEqual(await counts(), { follow_offer: 2, bell: 1, settings: 1, unknown: 3 });

        // An endpoint that moves to another person is new for them; the same person again keeps its created_at.
        assert.strictEqual((await pushService.subscribe(bob, dev(1), { source: 'bell' })).added, true);
        assert.strictEqual(Number((await db.prepare('SELECT user_id FROM push_subscriptions WHERE endpoint = ?').get(dev(1).endpoint)).user_id), Number(bob));
        assert.strictEqual((await pushService.subscribe(bob, dev(1), { source: 'bell' })).added, false);
        assert.strictEqual((await counts()).bell, 2);
        // A refused device counts nothing.
        await assert.rejects(pushService.subscribe(ann, { endpoint: 'https://127.0.0.1/x', keys }, { source: 'follow_offer' }));
        assert.strictEqual((await counts()).follow_offer, 2);

        // The table's migration has a number of its own: the SDK refuses two migrations with one number before
        // applying either, and Network migrates at startup (server/db/database.js).
        const files = fs.readdirSync(path.join(__dirname, '../migrations')).filter((f) => f.endsWith('.sql'));
        const mine = files.filter((f) => f.endsWith('_push_uptake_daily.sql'));
        assert.strictEqual(mine.length, 1);
        assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === mine[0].slice(0, 4)), mine, 'no other migration shares its number');

        // Nothing personal stored: a day, a source and a number.
        const cols = (await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = 'push_uptake_daily' AND table_schema = current_schema() ORDER BY column_name").all()).map((r) => r.column_name);
        assert.deepStrictEqual(cols, ['added', 'day', 'source']);

        // The report: the offer's devices this week and the week before, and since when it is counted.
        const old = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
        await db.prepare("INSERT INTO push_uptake_daily (day, source, added) VALUES (?, 'follow_offer', 4), (?, 'retired_source', 1)").run(old, old);
        const r = await fetch(`${base}/api/admin/analytics/follow-alerts`);
        assert.strictEqual(r.status, 200);
        const bs = (await r.json()).follow_alerts.by_source;
        const pick = (w) => { const { from, to, ...rest } = w; return rest; };
        assert.strictEqual(bs.measure, 'source');
        assert.strictEqual(bs.counted_since, old);
        assert.deepStrictEqual(pick(bs.this_week), { follow_offer: 2, bell: 2, settings: 1, unknown: 3, total: 8 });
        // The bell and settings were first said today: the week before is not counted for them (null), not 0.
        const today = new Date().toISOString().slice(0, 10);
        assert.deepStrictEqual(bs.since, { follow_offer: old, bell: today, settings: today, unknown: old, total: old });
        assert.deepStrictEqual(pick(bs.last_week), { follow_offer: 4, bell: null, settings: null, unknown: 1, total: 5 });
        assert.ok(!JSON.stringify(bs).includes('usr_pu'), 'counts only');

        // The panel leads with the offer's devices.
        const js = fs.readFileSync(path.join(__dirname, '../public/js/admin/analytics.js'), 'utf8');
        assert.match(js, /Turned on from the Follow offer/);
        assert.match(js, /num\(bs\.this_week, 'follow_offer'\)/);
        console.log('push uptake by source: all checks passed');
    } finally {
        srv.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
