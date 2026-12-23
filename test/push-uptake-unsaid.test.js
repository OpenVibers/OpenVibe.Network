'use strict';
// Push uptake by source (plan 194), before any page says where: today's clients (Shared's enablePush, which Live's
// Follow offer calls) post no source, so every new device is 'unknown'. The report must not then read as "0 devices
// from the Follow offer, counted since <day>": a source nobody has reported yet is not counted, not zero. Its first day
// is the first day a page said 'follow_offer'; another switch saying its own source does not start the offer's count.
//   node --import ./test/helpers/pg-preload.mjs test/push-uptake-unsaid.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { getDb } = require('../server/db/database');
const pushService = require('../server/push/push-service');
const { followAlertUptake } = require('../server/push/follow-uptake');

// The admin card itself (public/js/admin/analytics.js loadFollowAlerts), run on a report.
async function card(fa) {
    const el = { innerHTML: '' };
    const ctx = {
        document: { getElementById: (id) => (id === 'analytics-follow-alerts' ? el : null) },
        api: async () => ({ follow_alerts: fa }),
        esc: (s) => String(s), fmtNum: (n) => String(n),
    };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/js/admin/analytics.js'), 'utf8'), ctx);
    await vm.runInContext('loadFollowAlerts()', ctx);
    return el.innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
}

(async () => {
    const db = getDb();
    const log = console.log; console.log = () => {};
    await pushService.initVapid(db);
    console.log = log;
    const ann = (await db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id')
        .run('pq_ann', 'x', 'usr_pqann')).lastInsertRowid;
    const dev = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/pq-${n}`, keys: { p256dh: 'p', auth: 'a' } });

    // A device turned on by today's client: no source.
    assert.strictEqual((await pushService.subscribe(ann, dev(1))).added, true);
    let bs = (await followAlertUptake(db)).by_source;
    assert.strictEqual(bs.this_week.unknown, 1);
    assert.strictEqual(bs.counted_since, null, 'no page has said where a device was turned on from: not counted yet');
    assert.strictEqual(bs.offer_counted_since, null);
    let text = await card({ uptake_hours: 24, this_week: { from: 'x' }, last_week: {}, now: { people_with_push: 1, devices: 1 }, by_source: bs });
    assert.match(text, /Turned on from the Follow offer: not counted yet/);
    assert.doesNotMatch(text, /Follow offer: 0 devices/, 'an unsaid source is not a zero');

    // The bell starts saying its source; the offer still does not: the offer is still not counted.
    await pushService.subscribe(ann, dev(2), { source: 'bell' });
    bs = (await followAlertUptake(db)).by_source;
    const today = new Date().toISOString().slice(0, 10);
    assert.strictEqual(bs.counted_since, today, 'the sources are counted from the first day a page said one');
    assert.strictEqual(bs.offer_counted_since, null, 'the bell saying "bell" does not start the Follow offer\'s count');
    text = await card({ uptake_hours: 24, this_week: { from: 'x' }, last_week: {}, now: { people_with_push: 1, devices: 2 }, by_source: bs });
    assert.match(text, /Turned on from the Follow offer: not counted yet/);
    assert.doesNotMatch(text, /Follow offer: 0 devices/);
    assert.match(text, /The bell 1 0/, 'the other sources are shown');

    // The offer says its source: from then on it is counted, zeros included.
    await pushService.subscribe(ann, dev(3), { source: 'follow_offer' });
    bs = (await followAlertUptake(db)).by_source;
    assert.strictEqual(bs.offer_counted_since, today);
    text = await card({ uptake_hours: 24, this_week: { from: 'x' }, last_week: {}, now: { people_with_push: 1, devices: 3 }, by_source: bs });
    assert.match(text, new RegExp(`Turned on from the Follow offer: 1 devices in the last 7 days · 0 the 7 before\\. Counted since ${today}`));
    console.log('push uptake before a source is said: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
