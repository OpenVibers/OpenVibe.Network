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

module.exports = async function live(load, { before, held, after, wallet, legacy }) {
    let state = before, offline = false, missingMarker = false;
    const net = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const people = Object.values(state);
        const respond = (status, data) => {
            res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            res.end(JSON.stringify(data || {}));
        };
        if (offline) return respond(503);
        if (url.pathname === '/internal/identity/resolve') {
            if (req.headers.authorization !== 'Bearer fixture') return respond(401);
            const sid = url.searchParams.get('subject_id');
            if (sid) {
                const row = people.find(p => p.subject === sid);
                return row ? respond(200, { subject: { type: 'user', id: sid }, network_user_id: row.network_id,
                    username: row.username, banned: false, deleted: false }) : respond(404);
            }
            if (url.searchParams.get('legacy_username') !== before.a.username) return respond(400);
            // Replay the actual database decision, not an inference from the current name.
            const link = state === before ? legacy.before : state === held ? legacy.held : legacy.after;
            if (!link) return respond(404);
            return respond(200, missingMarker ? { ...link, legacy_link: undefined } : link);
        }
        if (!url.pathname.startsWith('/api/v1/users/names/')) return respond(400);
        const name = url.pathname.split('/').pop();
        const row = people.find(p => p.username === name) || (state === held && name === before.a.username ? held.a : null);
        return row ? respond(200, { network_id: row.network_id, subject_id: row.subject, current: row.username,
            renamed: name !== row.username }) : respond(404);
    });
    // Only this disposable test process, with no deployment env or external network.
    process.env.OV_NETWORK_INTERNAL_URL = await listen(net);
    process.env.LIVE_NETWORK_HANDLES = '1';
    process.env.LIVE_LEGACY_PROFILE_STRICT = '1'; // must survive rollback of the lookup flag
    let server;
    try {
        const db = load('./server/db/database');
        await db.initDb();
        const auth = load('./server/auth/auth');
        const projection = load('./server/auth/subject-projection');
        load('./server/net/network-principal').headersFor = async () => ({ Authorization: 'Bearer fixture' });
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
        const subject = '/u/' + before.a.subject, handle = '/@' + before.a.username;
        async function get(path, status) {
            const response = await fetch(base + path, { redirect: 'manual' });
            assert.equal(response.status, status);
            assert.match(response.headers.get('cache-control'), /no-store/);
            if (status !== 302) assert.equal(response.headers.get('location'), null);
            return response;
        }
        async function owner(path, person, redirect = true) {
            if (redirect) {
                const r = await get(path, 302);
                const expected = '/@' + person.username + '?ov_subject=' + person.subject;
                assert.equal(r.headers.get('location'), expected);
                path = expected; // never follow an untrusted or external redirect
            }
            const profile = await (await get(path, 200)).json();
            assert.equal(profile.username, person.username);
            assert.equal(profile.subject, person.subject);
            assert.equal(profile.userId, person.subject === before.a.subject ? a.id : b.id);
            return profile.subject === before.a.subject ? 'A' : 'B';
        }
        // The original and refreshed Billing responses must be the exact same
        // canonical subject URL. Never make HTTP calls to their real origin.
        const immutable = wallet?.original === 'https://openvibe.live' + subject && wallet.refreshed === wallet.original;
        const walletOwner = (url, person) => url === 'https://openvibe.live' + subject
            ? owner(new URL(url).pathname, person) : 'unverified';
        assert.equal(await walletOwner(wallet?.original, before.a), 'A');
        assert.equal(await owner(handle, before.a, false), 'A', 'historical bare URL started at A');
        missingMarker = true;
        await get(handle, 503); // a current-name answer from an old service is not proof
        missingMarker = false;
        state = held;
        await get(subject, 503); // projection has not caught up
        assert.equal(await apply(held.a), 'updated');
        assert.equal(await owner(handle, held.a), 'A');
        assert.equal(await names.activeUser(before.a.username), null);
        state = after;
        await get(handle, 404); // deny even before B's local projection arrives
        assert.equal(await apply(after.a), 'updated');
        assert.equal(await apply(after.b), 'updated');
        assert.equal(await apply(held.a), 'stale');
        assert.equal((await signIn(before.a)).id, a.id);
        assert.equal((await signIn(before.a)).username, after.a.username);
        const saved = await walletOwner(wallet.original, after.a), refreshed = await walletOwner(wallet.refreshed, after.a);
        await get(handle, 404);
        await get(handle + '?ov_subject=' + before.a.subject, 404); // pre-rename landing cannot become B
        assert.equal(await owner('/u/' + after.b.subject, after.b), 'B');
        assert.equal((await names.activeUser(before.a.username, after.b.subject)).id, b.id, 'fresh lookup still names B');
        assert.equal(await names.activeUser(before.a.username, before.a.subject), null);
        assert.equal((await names.activeUser(after.a.username, before.a.subject)).id, a.id);
        // Rolling back the action-lookup flag cannot reopen a saved recipient URL.
        process.env.LIVE_NETWORK_HANDLES = '0';
        await get(handle, 404);
        assert.equal(await owner(subject, after.a), 'A');
        offline = true;
        for (const path of [subject, handle, '/@' + after.a.username, '/u/' + after.b.subject]) await get(path, 503);
        process.env.LIVE_NETWORK_HANDLES = '1';
        assert.equal(await names.activeUser(after.a.username, after.a.subject), null);
        await local('Live', db.getDb(), { before, after });
        return { saved, refreshed, immutable, legacy: 'gone' };
    } finally {
        server?.close();
        net.close();
    }
};
