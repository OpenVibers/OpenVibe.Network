'use strict';
const assert = require('node:assert/strict');
const { local } = require('./read-only');
const http = require('node:http');

function listen(server) {
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
    });
}

module.exports = async function live(load, { before, held, after, wallet }) {
    let state = before, offline = false;
    const net = http.createServer((req, res) => {
        const name = req.url.split('/').pop();
        const row = Object.values(state).find(p => p.username === name) ||
            (state === held && name === before.a.username ? held.a : null);
        res.writeHead(offline ? 503 : row ? 200 : 404, { 'content-type': 'application/json' });
        res.end(JSON.stringify(offline || !row ? {} : {
            network_id: row.network_id, subject_id: row.subject, current: row.username, renamed: name !== row.username,
        }));
    });
    // Only this disposable test process, with no deployment env or external network.
    process.env.OV_NETWORK_INTERNAL_URL = await listen(net);
    process.env.LIVE_NETWORK_HANDLES = '1';
    let server;
    try {
        const db = load('./server/db/database');
        await db.initDb();
        const auth = load('./server/auth/auth');
        const projection = load('./server/auth/subject-projection');
        const names = load('./server/auth/usernames');
        const signIn = row => auth.resolveNetworkUser({ sub: row.network_id, subject_id: row.subject,
            username: row.username, display_name: row.display_name, role: 'user' });
        const apply = row => projection.apply({ subject: { id: row.subject, type: 'user' }, network_user_id: row.network_id,
            role: 'user', banned: false, revision: row.identity_version, username: row.username, display_name: row.display_name });
        const a = await signIn(before.a), b = await signIn(before.b);
        assert.notEqual(a.id, b.id);
        const app = load('express')();
        app.use(names.channelGuard);
        app.get('*', (req, res) => req.liveIdentity ? res.json(req.liveIdentity) : res.sendStatus(404));
        server = http.createServer(app);
        const base = await listen(server);
        const get = path => fetch(base + path, { redirect: 'manual' });
        const subject = '/u/' + before.a.subject, handle = '/@' + before.a.username;
        async function owner(path) {
            let r = await get(path);
            if (r.status === 302) {
                assert.equal(r.headers.get('cache-control'), 'no-store');
                const location = r.headers.get('location');
                assert.match(location, /^\/@[a-z0-9_]+$/);
                r = await get(location);
            }
            assert.equal(r.status, 200);
            return (await r.json()).subject;
        }
        assert.equal(await owner(subject), before.a.subject);
        if (wallet?.original) assert.equal(await walletOwner(wallet.original), 'A');
        state = held;
        assert.equal((await get(subject)).status, 503, 'projection has not caught up');
        assert.equal(await apply(held.a), 'updated');
        assert.equal(await owner(handle), before.a.subject);
        assert.equal(await names.activeUser(before.a.username), null);
        state = after;
        assert.equal((await get(handle)).status, 503);
        assert.equal(await apply(after.a), 'updated');
        assert.equal(await apply(after.b), 'updated');
        assert.equal(await apply(held.a), 'stale');
        assert.equal((await signIn(before.a)).id, a.id);
        assert.equal((await signIn(before.a)).username, after.a.username);
        assert.equal(await owner(subject), before.a.subject);
        assert.equal(await owner(handle), before.b.subject, 'new name lookup selects B');
        assert.equal(await names.activeUser(before.a.username, before.a.subject), null);
        assert.equal((await names.activeUser(after.a.username, before.a.subject)).id, a.id);

        // Never fetch an external URL. Replay only the captured path on the local Live guard.
        async function walletOwner(url) {
            if (!url) return 'unverified';
            const target = new URL(url);
            if (target.origin !== 'https://openvibe.live' || !/^\/(?:@\w+|u\/usr_\w+)$/.test(target.pathname)) return 'unverified';
            const subject = await owner(target.pathname);
            return subject === before.a.subject ? 'A' : subject === before.b.subject ? 'B' : 'unverified';
        }
        const saved = await walletOwner(wallet?.original), refreshed = await walletOwner(wallet?.refreshed);
        offline = true;
        for (const path of [subject, handle, '/@' + after.a.username]) assert.equal((await get(path)).status, 503);
        assert.equal(await names.activeUser(after.a.username, after.a.subject), null);
        await local('Live', db.getDb(), { before, after });
        return { saved, refreshed };
    } finally {
        server?.close();
        net.close();
    }
};
