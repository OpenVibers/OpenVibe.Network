'use strict';
// GET /api/push/status reads the person's "stream" and "stream_live_all" choices and waits for them:
//   - no saved choice: stream on, every-go-live off (the defaults create() and stream-live.js use);
//   - a saved "every go-live on" (PUT /api/push/live-preferences) reads back as on, and off as off;
//   - a saved "stream off" reads back as off;
//   - a choice that cannot be read answers 503, never the defaults, and the server keeps answering;
//   - no notification service answers 503, as PUT /live-preferences does.
//   node --import ./test/helpers/pg-preload.mjs test/push-status.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { NotificationService } = require('../server/notifications/notification-service');
const pushRoutes = require('../server/push/routes');

(async () => {
const db = getDb();
await db.prepare(`INSERT INTO users (id, username, email, password_hash, email_verified) VALUES
    (1, 'pia', 'pia@example.test', 'x', 1),
    (2, 'kenji', 'kenji@example.test', 'x', 1)`).run();
const notifications = new NotificationService(db);

const app = express();
app.use(express.json());
app.locals.db = db;
app.locals.notificationService = notifications;
// The parent applies requireAuth; here the caller is named by a header.
app.use('/api/push', (req, _res, next) => { req.user = { id: Number(req.headers['x-user']) }; next(); }, pushRoutes);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = (user, method, path, body) => fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', 'x-user': String(user) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

try {
    // 1. No saved choice: the defaults.
    let r = await call(1, 'GET', '/api/push/status');
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: true, stream_live_all: false });
    assert.strictEqual(r.body.subscribed, false);

    // 2. Every go-live on reads back as on, for this person only; off reads back as off.
    r = await call(1, 'PUT', '/api/push/live-preferences', { stream_live_all: true });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    r = await call(1, 'GET', '/api/push/status');
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: true, stream_live_all: true });
    r = await call(2, 'GET', '/api/push/status');
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: true, stream_live_all: false });
    await call(1, 'PUT', '/api/push/live-preferences', { stream_live_all: false });
    r = await call(1, 'GET', '/api/push/status');
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: true, stream_live_all: false });

    // 3. Stream notices off reads back as off.
    await notifications.setPreference(2, 'stream', { enabled: false });
    r = await call(2, 'GET', '/api/push/status');
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: false, stream_live_all: false });

    // 4. A choice that cannot be read is not the default: 503, and the next request is answered.
    const realGet = notifications._getPrefByCategory.get;
    notifications._getPrefByCategory.get = async () => { throw new Error('connection lost'); };
    try {
        r = await call(2, 'GET', '/api/push/status');
        assert.strictEqual(r.status, 503, JSON.stringify(r.body));
        assert.strictEqual(r.body.preferences, undefined);
    } finally {
        notifications._getPrefByCategory.get = realGet;
    }
    r = await call(2, 'GET', '/api/push/status');
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.preferences, { stream_enabled: false, stream_live_all: false });

    // 5. No notification service: 503, not the defaults.
    app.locals.notificationService = null;
    r = await call(1, 'GET', '/api/push/status');
    assert.strictEqual(r.status, 503, JSON.stringify(r.body));
    assert.strictEqual(r.body.preferences, undefined);
    app.locals.notificationService = notifications;

    console.log('push-status: all passed');
} finally {
    server.close();
}
process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
