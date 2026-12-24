'use strict';
// A daily or weekly digest chosen before its zone was kept (migration 0136) still comes at 08:00 UTC. /my fills it in:
//   - POST /api/notifications/preferences/digest-zone { tz } gives every daily and weekly digest with no zone one,
//     the person's own zone when another digest has one, else `tz`; hourly, "off" and zoned rows are left alone;
//   - it only fills: a repeat, two at once, or a call that lands after the digest was turned off or given a zone
//     changes nothing; an unknown or missing zone is refused and changes nothing; it needs a session;
//   - after the fill a Tokyo daily digest waits for 08:00 in Tokyo, not 08:00 UTC;
//   - /my (public/js/my/security.js, run in a VM) sends the device's zone once per page, only when a daily or
//     weekly digest has no zone, as the page's account (none after another tab switched accounts), and tries again
//     on the next load when the send failed or was answered without ok; a digest choice carries the device's zone.
//   node --import ./test/helpers/pg-preload.mjs test/notification-digest-zone-fill.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const { EmailService } = require('../server/notifications/email-service');
const createNotificationRoutes = require('../server/notifications/routes');
const { runDigests } = require('../server/notifications/digest');
const { signToken } = require('../server/auth/routes');

(async () => {
const db = getDb();
const log = console.log; console.log = () => {};
process.env.RESEND_API_KEY = process.env.RESEND_API_KEY || 're_test_digest_zone_fill';
await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('email_enabled', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true', type = 'boolean'").run();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'yuki', 'yuki@example.test', 'x', 1),
    (2, 'lena', 'lena@example.test', 'x', 1),
    (3, 'omar', 'omar@example.test', 'x', 1)`).run();

const notifications = new NotificationService(db);
const zones = async (userId) => Object.fromEntries((await db.prepare('SELECT category, digest_tz FROM notification_preferences WHERE user_id = ? ORDER BY category').all(userId)).map((r) => [r.category, r.digest_tz]));
// Rows as the release before 0136 left them: a digest with no zone.
const bornBefore = async (userId, choices) => {
    for (const [category, digest] of Object.entries(choices)) await notifications.setPreference(userId, category, { digest });
    await db.prepare('UPDATE notification_preferences SET digest_tz = NULL WHERE user_id = ?').run(userId);
};

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const tokenOf = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
const app = express();
app.use(express.json());
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/api/notifications', createNotificationRoutes(db, notifications, requireAuth));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const fill = (token, body) => fetch(base + '/api/notifications/preferences/digest-zone', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
    const yuki = await tokenOf(1);
    await bornBefore(1, { social: 'daily', economy: 'weekly', stream: 'hourly', chat: 'off' });
    assert.deepStrictEqual(await zones(1), { chat: null, economy: null, social: null, stream: null });

    // ── 1. Refused: no session, an unknown zone, no zone ──────────────────────────────────────
    assert.strictEqual((await fill(null, { tz: 'Asia/Tokyo' })).status, 401, 'a session is needed');
    assert.strictEqual((await fill(yuki, { tz: 'Mars/Olympus' })).status, 400, 'an unknown zone is refused');
    assert.strictEqual((await fill(yuki, {})).status, 400, 'no zone is refused');
    assert.strictEqual((await fill(yuki, { tz: ['Asia/Tokyo'] })).status, 400, 'only a string is a zone');
    assert.deepStrictEqual(await zones(1), { chat: null, economy: null, social: null, stream: null }, 'a refused fill changes nothing');

    // ── 2. Daily and weekly get the zone; hourly and off do not ───────────────────────────────
    let r = await fill(yuki, { tz: 'Asia/Tokyo' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.filled, 2);
    assert.deepStrictEqual(await zones(1), { chat: null, economy: 'Asia/Tokyo', social: 'Asia/Tokyo', stream: null });

    // ── 3. Late or twice: a zone already there stays ──────────────────────────────────────────
    r = await fill(yuki, { tz: 'Europe/Berlin' });
    assert.deepStrictEqual([r.status, r.body.filled], [200, 0], 'a repeat from another device fills nothing');
    assert.strictEqual((await zones(1)).social, 'Asia/Tokyo', 'the saved zone is not replaced');
    // Omar's page read a zoneless digest, then he picked Daily again on another device before its fill landed.
    await bornBefore(3, { social: 'daily' });
    await notifications.setPreference(3, 'social', { digest: 'daily', tz: 'Europe/Berlin' });
    r = await fill(await tokenOf(3), { tz: 'Asia/Tokyo' });
    assert.deepStrictEqual([r.status, r.body.filled], [200, 0], 'a fill that lands after a zone was chosen fills nothing');
    assert.strictEqual((await zones(3)).social, 'Europe/Berlin', 'the zone chosen meanwhile stays');

    // ── 4. Changed while it waited: turned off, or given a zone, before the fill lands ────────
    await bornBefore(2, { social: 'daily', economy: 'daily', game: 'weekly' });
    await notifications.setPreference(2, 'social', { digest: 'off' });
    // A zone on one digest while another has none (choosing with a zone copies it to every digest, so this is set
    // straight in the table).
    await db.prepare("UPDATE notification_preferences SET digest_tz = 'America/Los_Angeles' WHERE user_id = 2 AND category = 'economy'").run();
    const lena = await tokenOf(2);
    const both = await Promise.all([fill(lena, { tz: 'Asia/Tokyo' }), fill(lena, { tz: 'Asia/Tokyo' })]);
    assert.deepStrictEqual(both.map((x) => x.status), [200, 200]);
    assert.strictEqual(both[0].body.filled + both[1].body.filled, 1, 'two at once fill the one row once');
    const lenaRows = await db.prepare('SELECT category, digest, digest_tz FROM notification_preferences WHERE user_id = 2 ORDER BY category').all();
    assert.deepStrictEqual(lenaRows.map((x) => [x.category, x.digest, x.digest_tz]), [
        ['economy', 'daily', 'America/Los_Angeles'],   // already zoned: kept
        ['game', 'weekly', 'America/Los_Angeles'],     // filled with the person's own zone, not the device's
        ['social', null, null],                        // turned off meanwhile: stays off and zoneless
    ]);
} finally {
    await new Promise((r) => server.close(r));
}

// ── 5. After the fill, 08:00 is Tokyo's ───────────────────────────────────────────────────────
const emailService = new EmailService(db);
await emailService.ready;
assert.strictEqual(emailService.isEnabled, true, 'the email service is enabled for the test');
const sent = [];
emailService._sendEmail = async (opts) => { sent.push(opts); return true; };
const deps = { db, notificationService: notifications, emailService };
await notifications.create({ user_id: 1, type: 'FOLLOW', category: 'social', priority: 'normal', title: 'A follower for Yuki', service: 'network' });
let result = await runDigests(Date.parse('2026-01-14T22:59:00Z'), deps);   // 07:59 in Tokyo, long past 08:00 UTC
assert.strictEqual(sent.filter((m) => m.to === 'yuki@example.test').length, 0, '07:59 in Tokyo: the filled daily digest waits');
result = await runDigests(Date.parse('2026-01-14T23:00:00Z'), deps);
assert.strictEqual(sent.filter((m) => m.to === 'yuki@example.test').length, 1, '08:00 in Tokyo: it goes out');
assert.ok(result.sent >= 1);

// ── 6. /my sends the device's zone once, only when needed ─────────────────────────────────────
const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'security.js'), 'utf8');
const start = src.indexOf('// Notification preferences');
const end = src.indexOf('// ── Ways to sign in');
assert.ok(start > 0 && end > start, 'the preferences code is where this test looks');
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
function page(deviceZone) {
    const posts = [];
    const grid = { querySelectorAll: () => [], querySelector: () => ({ textContent: '' }), insertAdjacentHTML: () => {} };
    // The browser's accounts: the page (its header) is account 1; another tab may switch the active one to 2.
    const store = { openvibe_active_account: '1', ov_token: 'tokA' };
    const ctx = {
        console, Promise, JSON, Map, Number, String, setTimeout,
        Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: deviceZone }) }) },
        isAnonSession: () => false,
        myPageAccount: { active: '1', token: 'tokA', userId: '1' },
        localStorage: { getItem: (k) => (k in store ? store[k] : null) },
        getAuthToken: () => store.ov_token,
        toast: () => {},
        showLoadFailed: () => {},
        document: { getElementById: (id) => (id === 'notif-prefs' ? grid : null) },
        prefs: [],
        failPosts: false,
        postAnswer: { ok: true, filled: 1 },
        apiFetch: async (url, opts) => {
            // apiFetch sends options.token when given, otherwise whichever account is active as the request leaves.
            const token = opts && opts.token !== undefined ? opts.token : store.ov_token;
            if (!opts || !opts.method) return { ok: true, preferences: JSON.parse(JSON.stringify(ctx.prefs)) };
            posts.push({ url, method: opts.method, token, body: JSON.parse(opts.body) });
            if (ctx.failPosts) throw new Error('offline');
            return JSON.parse(JSON.stringify(ctx.postAnswer));
        },
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(start, end), ctx);
    const zonePosts = () => posts.filter((p) => p.url === '/api/notifications/preferences/digest-zone');
    const switchTo = (active, token) => { store.openvibe_active_account = active; store.ov_token = token; };
    return { ctx, posts, zonePosts, switchTo };
}
const row = (category, digest, digest_tz = null) => ({ category, enabled: 1, sound: 1, toasts: 1, email: null, push: null, digest, digest_tz });

let p = page('Asia/Tokyo');
p.ctx.prefs = [row('social', 'daily'), row('economy', 'off')];
await p.ctx.loadNotifPrefs(); await flush();
assert.deepStrictEqual(p.zonePosts().map((x) => [x.method, x.body, x.token]), [['POST', { tz: 'Asia/Tokyo' }, 'tokA']], 'a daily digest with no zone: the device zone is sent, as the page\'s account');
await p.ctx.loadNotifPrefs(); await flush();
assert.strictEqual(p.zonePosts().length, 1, 'once per page, not on every render');
assert.strictEqual(p.posts.length, 1, 'nothing else is written');

for (const [what, prefs] of [
    ['a zone already saved', [row('social', 'daily', 'Asia/Tokyo'), row('game', 'weekly', 'Asia/Tokyo')]],
    ['only hourly (it has no 08:00)', [row('social', 'hourly')]],
    ['no digest', [row('social', 'off'), row('chat', 'off')]],
    ['no rows at all', []],
]) {
    p = page('Asia/Tokyo');
    p.ctx.prefs = prefs;
    await p.ctx.loadNotifPrefs(); await flush();
    assert.strictEqual(p.zonePosts().length, 0, `${what}: nothing is sent`);
}

p = page('Europe/Berlin');
p.ctx.prefs = [row('game', 'weekly')];
p.ctx.failPosts = true;
await p.ctx.loadNotifPrefs(); await flush();
p.ctx.failPosts = false;
await p.ctx.loadNotifPrefs(); await flush();
assert.deepStrictEqual(p.zonePosts().map((x) => x.body.tz), ['Europe/Berlin', 'Europe/Berlin'], 'a failed send is tried again on the next load');
await p.ctx.loadNotifPrefs(); await flush();
assert.strictEqual(p.zonePosts().length, 2, 'and not after it was saved');

p = page('');
p.ctx.prefs = [row('social', 'daily')];
await p.ctx.loadNotifPrefs(); await flush();
assert.strictEqual(p.zonePosts().length, 0, 'a device with no zone sends nothing');

// A 200 without ok (a captive portal's or a proxy's page, which apiFetch hands back as {}) is no save: tried again.
p = page('Asia/Tokyo');
p.ctx.prefs = [row('social', 'daily')];
p.ctx.postAnswer = {};
await p.ctx.loadNotifPrefs(); await flush();
p.ctx.postAnswer = { ok: true, filled: 1 };
await p.ctx.loadNotifPrefs(); await flush();
await p.ctx.loadNotifPrefs(); await flush();
assert.strictEqual(p.zonePosts().length, 2, 'an answer without ok is tried again on the next load, then not again');

// Another tab switched to account B: A's page sends no zone, with neither account's token.
p = page('Asia/Tokyo');
p.ctx.prefs = [row('social', 'daily')];
p.switchTo('2', 'tokB');
await p.ctx.loadNotifPrefs(); await flush();
assert.strictEqual(p.zonePosts().length, 0, 'after another tab switched accounts, nothing is sent');

// ── 7. A digest choice carries the device's zone, through the page's ordered save ──────────────
p = page('America/Chicago');
const choice = (value, was) => ({ value, dataset: { cat: 'social', was } });
await p.ctx.setDigest(choice('daily', 'off'));
await p.ctx.setDigest(choice('off', 'daily'));
const puts = p.posts.filter((x) => x.method === 'PUT');
assert.deepStrictEqual(puts.map((x) => [x.body, x.token]), [
    [{ category: 'social', digest: 'daily', tz: 'America/Chicago' }, 'tokA'],
    [{ category: 'social', digest: 'off' }, 'tokA'],
], 'daily takes the device zone; off sends none');

console.log = log;
console.log('digest zone fill: ok');
})().catch((err) => { console.error(err); process.exit(1); });
