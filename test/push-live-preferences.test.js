'use strict';
// PUT /api/push/live-preferences keeps the person's every-go-live choice only when it is a yes or a no:
//   - "false" (the string) turns it off, never on; "true" turns it on; true/false as well;
//   - anything else ("off", "yes", 2, {}, []) is a 400 and the saved choice stays as it was;
//   - a save that fails answers 503, not ok, and is not uncaught: the next request is answered;
//   - a body without the field changes nothing.
//   node --import ./test/helpers/pg-preload.mjs test/push-live-preferences.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const pushRoutes = require('../server/push/routes');

(async () => {
const db = getDb();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'ines', 'ines@example.test', 'x', 1)`).run();
const notifications = new NotificationService(db);

let unhandled = null;
process.on('unhandledRejection', (err) => { unhandled = err; });

const app = express();
app.use(express.json());
app.locals.db = db;
app.locals.notificationService = notifications;
// The parent applies requireAuth; here the caller is named by a header.
app.use('/api/push', (req, _res, next) => { req.user = { id: Number(req.headers['x-user']) }; next(); }, pushRoutes);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (method, path, body) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-user': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const saved = async () => {
    const row = await db.prepare("SELECT enabled FROM notification_preferences WHERE user_id = 1 AND category = 'stream_live_all'").get();
    return row ? row.enabled : undefined;
};
const allLive = async () => (await call('GET', '/api/push/status')).body.preferences.stream_live_all;

try {
    // 1. The string "false" on a fresh account is a no: every go-live stays off.
    let r = await call('PUT', '/api/push/live-preferences', { stream_live_all: 'false' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await saved(), 0);
    assert.strictEqual(await allLive(), false);

    // 2. "true" is a yes, and "false" then turns it off again.
    r = await call('PUT', '/api/push/live-preferences', { stream_live_all: 'true' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await allLive(), true);
    r = await call('PUT', '/api/push/live-preferences', { stream_live_all: 'false' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await allLive(), false);

    // 3. Anything that is not a yes or a no is refused and changes nothing, from off and from on.
    for (const start of [false, true]) {
        r = await call('PUT', '/api/push/live-preferences', { stream_live_all: start });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        for (const bad of ['off', 'yes', 'no', '', 2, -1, {}, [], ['false']]) {
            r = await call('PUT', '/api/push/live-preferences', { stream_live_all: bad });
            assert.strictEqual(r.status, 400, `${JSON.stringify(bad)} -> ${r.status} ${JSON.stringify(r.body)}`);
            assert.strictEqual(r.body.ok, undefined);
            assert.strictEqual(await allLive(), start, `${JSON.stringify(bad)} changed the saved choice`);
        }
    }

    // 4. A body without the field changes nothing.
    r = await call('PUT', '/api/push/live-preferences', {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await allLive(), true);

    // 5. A save that fails is a 503, not ok, and nothing escapes: the next request is answered.
    const realSet = notifications.setPreference;
    notifications.setPreference = async () => { throw new Error('connection lost'); };
    try {
        r = await call('PUT', '/api/push/live-preferences', { stream_live_all: false });
        assert.strictEqual(r.status, 503, JSON.stringify(r.body));
        assert.strictEqual(r.body.ok, undefined);
    } finally {
        notifications.setPreference = realSet;
    }
    await new Promise((res) => setImmediate(res));
    assert.strictEqual(unhandled, null, `uncaught: ${unhandled && unhandled.message}`);
    assert.strictEqual(await allLive(), true);
    r = await call('PUT', '/api/push/live-preferences', { stream_live_all: false });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(await allLive(), false);

    console.log('push-live-preferences: all passed');
} finally {
    server.close();
}
process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
