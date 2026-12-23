'use strict';
// The footer's "who is online" list (GET /api/frame/online) goes to every visitor, signed in or not, so being named in
// it is its own opt-in (users.online_listed, Edit Profile's "Show me in Who's online"), off by default. Against the
// real server:
//   - an account with "Show my status" on but no opt-in (every account made before the switch) is counted, never named;
//   - PUT /api/auth/profile { online_listed: true } names them on the next read, false takes them out at once (the 30 s
//     cache is not reused across the change), and only true or false is taken;
//   - an opt-out that lands while a footer read is in flight is not named by that read;
//   - "Show my status" off through PUT /api/v1/me/presence takes them out at once too;
//   - (review of 90994e50) Edit Profile on /my, run here for real (public/js/my/profile.js with core.js's apiFetch):
//     A's page saved after another tab switched this browser to B writes nothing on B (B is not named), and says so.
//   node --import ./test/helpers/pg-preload.mjs test/frame-online-opt-in.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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

    // ── Edit Profile on A's page, after another tab switched this browser to B: nothing is written on B ──
    {
        const my = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', f), 'utf8');
        const core = my('core.js');
        const profile = my('profile.js');
        const fnSource = (name) => { const at = core.search(new RegExp(`^(async )?function ${name}\\(`, 'm')); assert.ok(at >= 0, name); return core.slice(at, core.indexOf('\n}\n', at) + 3); };
        const from = profile.indexOf("document.getElementById('profile-form').addEventListener('submit'");
        assert.ok(from >= 0, 'the Edit Profile submit handler');
        const handler = profile.slice(from, profile.indexOf('\n});\n', from) + 5);
        const idOf = async (token) => String((await call('/api/auth/me', { token })).data.user.id);
        const annId = await idOf(ann), bobId = await idOf(bob);
        const storage = new Map(Object.entries({ ov_token: ann, openvibe_active_account: annId,
            openvibe_accounts: JSON.stringify([{ id: annId, token: ann }, { id: bobId, token: bob }]) }));
        const els = { 'pf-bio': { value: 'Ann here' }, 'pf-email': { value: '' }, 'pf-color': { value: '#8b5cf6' }, 'pf-public': { checked: true }, 'pf-online-listed': { checked: true } };
        let submit = null;
        const alerts = [];
        els['profile-form'] = { addEventListener: (type, fn) => { if (type === 'submit') submit = fn; } };
        const ctx = vm.createContext({ console, URL, JSON, Promise, setTimeout, clearTimeout, AbortController, fetch,
            alert: (m) => alerts.push(String(m)), isAnonSession: () => false, mergeProfileResponse() {}, renderHeader() {}, currentUser: null,
            localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)) },
            document: { cookie: '', getElementById: (id) => els[id] || null }, location: { protocol: 'http:' } });
        vm.runInContext([`const MY_HOST = false; const API = ${JSON.stringify(srv.base)}; const API_CREDENTIALS = 'omit';`,
            // The page as loadUser leaves it: its header is Ann's account.
            `let myPageAccount = ${JSON.stringify({ active: annId, token: ann, userId: annId })};`,
            ...['getStoredAccounts', 'getActiveAccount', '_getCookieToken', 'getAuthToken', 'retryWaitMs', 'fetchWithTimeout', 'apiFetch'].map(fnSource),
            handler].join('\n'), ctx);
        assert.strictEqual(typeof submit, 'function');
        await call('/api/auth/profile', { method: 'PUT', token: ann, body: { online_listed: false } });
        await call('/api/v1/me/presence', { method: 'PUT', token: ann, body: { state: 'auto' } });
        // Another tab switches to Bob; then Save is pressed on Ann's page, "Show me in Who's online" on.
        storage.set('ov_token', bob);
        storage.set('openvibe_active_account', bobId);
        await submit({ preventDefault() {} });
        assert.ok(alerts.length === 1 && /another account/i.test(alerts[0]), `the page says it belongs to another account: ${JSON.stringify(alerts)}`);
        const bobRow = await db.prepare('SELECT online_listed, bio FROM users WHERE id = ?').get(Number(bobId));
        assert.strictEqual(Number(bobRow.online_listed), 0, "Ann's opt-in is never stored on Bob");
        assert.notStrictEqual(bobRow.bio, 'Ann here', "nor Ann's bio");
        assert.deepStrictEqual(await named(), { members: 2, names: [] }, 'Bob is not named to every visitor');
        // Back on Ann (the page's own account): the same Save goes through and names her.
        storage.set('ov_token', ann);
        storage.set('openvibe_active_account', annId);
        alerts.length = 0;
        await submit({ preventDefault() {} });
        assert.deepStrictEqual(alerts, ['Profile updated!']);
        assert.deepStrictEqual(await named(), { members: 2, names: ['annlisted'] }, "Ann's own save names her");
    }

    await srv.stop();
    console.log('frame-online-opt-in: the public footer list names only people who opted in, and an opt-out is never served from an older read');
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
