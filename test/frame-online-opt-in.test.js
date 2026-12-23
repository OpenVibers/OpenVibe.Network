'use strict';
// The footer's "who is online" list (GET /api/frame/online) goes to every visitor, signed in or not, so being named in
// it is its own opt-in (users.online_listed, Edit Profile's "Show me in Who's online"), off by default. Against the
// real server:
//   - an account with "Show my status" on but no opt-in (every account made before the switch) is counted, never named;
//   - PUT /api/auth/profile { online_listed: true } names them on the next read, false takes them out at once (the 30 s
//     cache is not reused across the change), and only true or false is taken;
//   - an opt-out that lands while a footer read is in flight is not named by that read;
//   - "Show my status" off through PUT /api/v1/me/presence takes them out at once too.
//   node --import ./test/helpers/pg-preload.mjs test/frame-online-opt-in.test.js
const assert = require('assert');
const { bootServer } = require('./helpers/boot-server');

(async () => {
    const srv = await bootServer();
    const db = srv.app.locals.db;
    const UA = 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130';
    const call = async (path, { token, body, method = 'GET', headers = {} } = {}) => {
        const r = await fetch(srv.base + path, { method, headers: { 'User-Agent': UA, ...(token ? { Authorization: 'Bearer ' + token } : {}),
            ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
        const text = await r.text();
        let data = null;
        try { data = JSON.parse(text); } catch { /* not JSON */ }
        return { status: r.status, data };
    };
    await db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
    const join = async (username) => {
        const r = await call('/api/auth/register', { method: 'POST', body: { username, password: 'fixture-password' } });
        assert.strictEqual(r.status, 201, JSON.stringify(r.data));
        return r.data.token;
    };
    const ann = await join('annlisted');
    const bob = await join('bobquiet');
    // Both are on a site now, with "Show my status" on (the default the heartbeat writes).
    for (const token of [ann, bob]) {
        const beat = await call('/api/v1/me/presence/heartbeat', { method: 'POST', token, body: {}, headers: { Origin: 'https://openvibe.live' } });
        assert.strictEqual(beat.status, 200, JSON.stringify(beat.data));
        assert.strictEqual(beat.data.state, 'online');
    }
    const named = async () => {
        const r = await call('/api/frame/online?site=live');
        assert.strictEqual(r.status, 200);
        return { members: r.data.members, names: r.data.people.map((p) => p.username).sort() };
    };

    // ── Off by default: counted, never named (accounts from before the switch read 0 too) ──
    assert.deepStrictEqual(await named(), { members: 2, names: [] }, 'status shown, but nobody opted in to the public list');
    const me = await call('/api/auth/me', { token: ann });
    assert.strictEqual(Number(me.data.user.online_listed), 0, 'the switch reads off for a new account');

    // ── Only true or false is taken ──
    for (const bad of ['yes', 1, null]) {
        const r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: bad } });
        assert.strictEqual(r.status, 400, `online_listed ${JSON.stringify(bad)} is refused`);
    }
    assert.deepStrictEqual(await named(), { members: 2, names: [] }, 'a refused value turns nothing on');

    // ── Opt in: named on the next read, inside the 30 s the list is otherwise held ──
    let r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(Number(r.data.user.online_listed), 1);
    assert.deepStrictEqual(await named(), { members: 2, names: ['annlisted'] }, 'Ann chose to be listed; Bob did not');
    assert.deepStrictEqual(await named(), { members: 2, names: ['annlisted'] }, 'held while nothing changes');

    // ── Opt out: gone at once, not after the cache runs out ──
    r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: false } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(await named(), { members: 2, names: [] }, 'an opt-out is not served from the old list');
    const chrome = await call('/api/chrome/online?site=live');
    assert.deepStrictEqual(chrome.data.people, [], 'the old /api/chrome path is the same list');

    // ── An opt-out that lands while a read is in flight: that read does not name her ──
    await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: true } });
    const prepare = db.prepare.bind(db);
    let release;
    let held = null;
    const reached = new Promise((resolve) => {
        db.prepare = (sql, ...rest) => {
            const st = prepare(sql, ...rest);
            if (held || !/u\.online_listed/.test(sql)) return st;
            // The footer's own read: it gets Ann's row as it is now (listed), then waits before it goes on.
            held = true;
            return { ...st, all: async (...args) => { const rows = await st.all(...args); resolve(); await new Promise((go) => { release = go; }); return rows; } };
        };
    });
    const inFlight = named();
    await reached;
    db.prepare = prepare;
    r = await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: false } });
    assert.strictEqual(r.status, 200);
    release();
    assert.deepStrictEqual(await inFlight, { members: 2, names: [] }, 'the read that began before the opt-out does not name her');
    assert.deepStrictEqual(await named(), { members: 2, names: [] });

    // ── "Show my status" off (the presence switch) takes a listed person out at once too ──
    await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: true } });
    assert.deepStrictEqual(await named(), { members: 2, names: ['annlisted'] });
    r = await call('/api/v1/me/presence', { method: 'PUT', token: ann, body: { show_status: false } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.deepStrictEqual(await named(), { members: 2, names: [] }, '"Show my status" off: counted, not named, at once');
    await call('/api/v1/me/presence', { method: 'PUT', token: ann, body: { show_status: true, state: 'invisible' } });
    assert.deepStrictEqual(await named(), { members: 2, names: [] }, 'Invisible: counted, not named');

    await srv.stop();
    console.log('frame-online-opt-in: the public footer list names only people who opted in, and an opt-out is never served from an older read');
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
