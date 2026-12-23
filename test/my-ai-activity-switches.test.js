'use strict';
// The two AI activity consent switches on /my (public/js/my/tools.js), run with the page's own apiFetch and token
// helpers (public/js/my/core.js) over a mocked fetch that answers per Bearer token, as the server does.
//   1. A quick on then off ends off on the account even when the first save answers last; a switch saves only
//      itself; both stay disabled until the account's choices have loaded.
//   2. A queued choice goes to the account that made it: another tab switching from A to B never opts B in, and a
//      click after the switch is refused.
//   3. A read that a save overlapped is discarded, so the box never shows off while the account holds on.
//   4. A save that fails, with a read-back that fails too, leaves the switch unresolved: "Saved." of the other switch
//      does not hide it, and only a later read (or a new save of it) settles it.
//   5. (review of #1665, point 2) The card belongs to the account the header shows (loadUser in public/js/my/profile.js,
//      run here for real): another tab switching to B before AI & Data is opened never makes B the card's owner.
//   6. (review of #1665, point 3) Against the real server routes: an opt-in that timed out here and reaches the server
//      after the opt-out that followed it was saved is refused, so the consent stays off.
//   7. (review of 2c8208cf, point 2) A save names the verified owner; a token of another person put in place while the
//      account entry still names the owner writes nothing and locks the card.
//   8. (review of 2c8208cf, point 3) An opt-in refused because another tab changed the switch since is not sent again
//      without a fresh click; a refused opt-out still is.
//   9. (review of 28eae1be, point 3) An opt-in clicked before a conflict on that switch came to light (an earlier save
//      of it was refused) is not sent either: only a click made after it turns the switch on.
//  10. (review of 006a9f18, point 2) Mixed versions: a tab loaded before revisions sends both switches without one; its
//      stale activity `true`, sent with a lender change after a new tab withdrew activity, is refused.
//  11. (review of 006a9f18, minor) An opt-in skipped after a conflict does not hide the other switch's failed save.
//   node test/my-ai-activity-switches.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'tools.js'), 'utf8');
const core = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'core.js'), 'utf8');
const profile = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'profile.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');

for (const id of ['pref-show-ai-activity', 'pref-show-me-as-lender']) {
    assert.ok(html.includes(`<input type="checkbox" id="${id}" disabled onchange="saveAiActivityPrefs(this)">`), `${id}: disabled until loaded, saves itself`);
}
assert.ok(/@media \(pointer:coarse\)\{#ai-activity-card \.data-check\{min-height:44px/.test(css), '44 px rows on touch');

function fnSource(name, src = core) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return src.slice(start, src.indexOf('\n}\n', start) + 3);
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 60; i++) await tick(); }

function page({ header = true } = {}) {
    const els = {};
    for (const id of ['pref-show-ai-activity', 'pref-show-me-as-lender']) els[id] = { id, checked: false, disabled: true, indeterminate: false };
    els['ai-activity-prefs-status'] = { textContent: '' };
    const storage = new Map(Object.entries({
        ov_token: 'tok-a', openvibe_active_account: '1',
        openvibe_accounts: JSON.stringify([{ id: '1', token: 'tok-a' }, { id: '2', token: 'tok-b' }]),
    }));
    // The server: each token is one account with its own stored choices. A read answers what was stored when it
    // arrived; a write is stored when it is answered.
    const accounts = {
        'tok-a': { id: '1', prefs: { show_ai_activity: false, show_me_as_lender: false } },
        'tok-b': { id: '2', prefs: { show_ai_activity: false, show_me_as_lender: false } },
    };
    const requests = [];
    const response = (status, body) => ({ ok: status >= 200 && status < 300, status, statusText: '', headers: { get: () => null }, json: async () => body });
    const ctx = {
        API: 'https://openvibe.network', API_CREDENTIALS: 'omit',
        document: { getElementById: (id) => els[id] || null, cookie: '' },
        location: { protocol: 'https:' },
        localStorage: { getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => storage.set(k, String(v)), removeItem: (k) => storage.delete(k) },
        AbortController, console,
        setTimeout: (fn, ms) => { if (ms !== 15000 && ms !== 2000) setImmediate(fn); return 0; },   // the read retry runs, the rest waits forever
        clearTimeout: () => {},
        rule: () => 'ok',   // per request: 'ok' | 'fail' (a 500) | '504' (no answer from upstream) | 'drop' (no connection) | 'hold' (answered by the test)
        fetch: (url, init) => {
            assert.ok(!('token' in init), 'the bound token is not passed on to fetch');
            const token = String((init.headers && init.headers.Authorization) || '').replace(/^Bearer /, '');
            const account = accounts[token];
            const req = { method: init.method || 'GET', path: url.slice(ctx.API.length), token, body: init.body ? JSON.parse(init.body) : null };
            const snapshot = account ? { ...account.prefs } : null;
            requests.push(req);
            return new Promise((resolve, reject) => {
                req.answer = (how) => {
                    if (how === 'drop') return reject(new TypeError('Failed to fetch'));
                    if (!account) return resolve(response(401, { error: 'Unauthorized' }));
                    if (how === 'fail') return resolve(response(500, { error: 'Server error' }));
                    if (how === '504') return resolve(response(504, {}));
                    if (req.method === 'PUT' && req.body.expect_user_id !== undefined && String(req.body.expect_user_id) !== account.id) return resolve(response(409, { error: 'This page belongs to another account. Reload it.', code: 'preferences.account_mismatch' }));
                    if (req.method === 'PUT') { Object.assign(account.prefs, req.body.ai_activity); return resolve(response(200, { ok: true, ai_activity: { ...account.prefs } })); }
                    return resolve(response(200, { user: { id: account.id }, preferences: { ai_activity: snapshot } }));
                };
                const how = ctx.rule(req);
                if (how !== 'hold') setImmediate(() => req.answer(how));
            });
        },
    };
    vm.createContext(ctx);
    const consts = core.match(/^const RETRY_WAIT_MAX_MS = .*$/m);
    // core.js declares the header's account (set by loadUser); a build without it still runs, so its behaviour decides.
    const pageAccount = core.match(/^let myPageAccount = .*$/m) || ['let myPageAccount = null;'];
    vm.runInContext([consts[0], pageAccount[0], ...['getStoredAccounts', 'getActiveAccount', 'isAnonSession', '_getCookieToken', 'getAuthToken',
        'fetchWithTimeout', 'retryWaitMs', 'apiFetch'].map((n) => fnSource(n))].join('\n'), ctx);
    vm.runInContext(js, ctx);
    // The header of account A (what loadUser leaves; the point 2 cases run loadUser itself).
    if (header) vm.runInContext("myPageAccount = { active: '1', token: 'tok-a', userId: '1' };", ctx);
    const puts = () => requests.filter((r) => r.method === 'PUT');
    const switchTo = (token, id) => { storage.set('ov_token', token); storage.set('openvibe_active_account', id); };
    const status = () => els['ai-activity-prefs-status'].textContent;
    return { ctx, els, accounts, requests, puts, switchTo, status, a: els['pref-show-ai-activity'], l: els['pref-show-me-as-lender'] };
}

const cases = [];
cases.push(['load enables both switches', async () => {
    // Load: both switches start disabled and are enabled with the account's values.
    {
        const { ctx, a, l, accounts } = page();
        accounts['tok-a'].prefs.show_me_as_lender = true;
        await ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([a.checked, l.checked], [false, true]);
        assert.deepStrictEqual([a.disabled, l.disabled], [false, false], 'enabled once loaded');
    }
}]);
cases.push(['a failed load keeps both disabled', async () => {
    // A load that fails keeps them disabled, so nothing is written over choices the page never saw.
    {
        const { ctx, l, puts, status } = page();
        ctx.rule = () => 'fail';
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(l.disabled, true, 'not usable after a failed load');
        assert.strictEqual(status(), 'Could not load your AI activity choices.');
        ctx.saveAiActivityPrefs(l);
        await settle();
        assert.strictEqual(puts().length, 0, 'nothing is saved before the choices load');
    }
}]);
cases.push(['on then off ends off, one switch per save', async () => {
    // On then off, the first save answering slowly: the second leaves only after the first answered, the account ends
    // off, and each save named only its own switch.
    {
        const { ctx, a, accounts, puts, status } = page();
        accounts['tok-a'].prefs.show_me_as_lender = true;
        await ctx.loadAiActivityPrefs();
        ctx.rule = (r) => (r.method === 'PUT' && puts().length === 1 ? 'hold' : 'ok');
        a.checked = true; ctx.saveAiActivityPrefs(a);
        a.checked = false; const done = ctx.saveAiActivityPrefs(a);
        await settle();
        assert.strictEqual(puts().length, 1, 'the second save waits for the first');
        puts()[0].answer('ok');
        await done;
        assert.deepStrictEqual(puts().map((r) => r.body.ai_activity), [{ show_ai_activity: true }, { show_ai_activity: false }], 'one switch per save, in order');
        assert.deepStrictEqual(accounts['tok-a'].prefs, { show_ai_activity: false, show_me_as_lender: true }, 'the last choice wins and the lender choice is untouched');
        assert.strictEqual(status(), 'Saved.');
    }
}]);
cases.push(['a failed save reloads; the waiting switch keeps its choice', async () => {
    // A save that fails reloads the account's choices while the other switch's save still waits: that box keeps the
    // choice being saved, and the failed one shows what the account has.
    {
        const { ctx, a, l, accounts, puts, status } = page();
        await ctx.loadAiActivityPrefs();
        ctx.rule = (r) => (r.method === 'PUT' && puts().length === 1 ? 'fail' : 'ok');
        a.checked = true; ctx.saveAiActivityPrefs(a);
        l.checked = true; await ctx.saveAiActivityPrefs(l);
        assert.deepStrictEqual(puts().map((r) => r.body.ai_activity), [{ show_ai_activity: true }, { show_me_as_lender: true }]);
        assert.deepStrictEqual(accounts['tok-a'].prefs, { show_ai_activity: false, show_me_as_lender: true });
        assert.deepStrictEqual([a.checked, l.checked, a.indeterminate], [false, true, false], 'each box shows what the account has');
        assert.strictEqual(status(), 'Saved.');
    }
}]);
cases.push(['point 1: a queued choice stays with the account that made it', async () => {
    // Another tab switches from A to B while A's opt-in waits behind A's first save: it is still A's, and B is
    // never opted in. A click after the switch is refused and both switches are locked until a reload.
    {
        const { ctx, a, l, accounts, puts, switchTo, status } = page();
        await ctx.loadAiActivityPrefs();
        ctx.rule = (r) => (r.method === 'PUT' && puts().length === 1 ? 'hold' : 'ok');
        l.checked = true; ctx.saveAiActivityPrefs(l);
        a.checked = true; const done = ctx.saveAiActivityPrefs(a);
        await settle();
        switchTo('tok-b', '2');   // login.js selectAccount in another tab
        puts()[0].answer('ok');
        await done;
        assert.deepStrictEqual(puts().map((r) => r.token), ['tok-a', 'tok-a'], 'both saves carry the token of the account that made them');
        assert.deepStrictEqual(accounts['tok-b'].prefs, { show_ai_activity: false, show_me_as_lender: false }, 'B is not opted in');
        assert.deepStrictEqual(accounts['tok-a'].prefs, { show_ai_activity: true, show_me_as_lender: true }, 'A got its own choices');
        l.checked = false; await ctx.saveAiActivityPrefs(l);
        assert.strictEqual(puts().length, 2, 'a click after the switch is not sent');
        assert.strictEqual(l.checked, true, 'the refused box goes back');
        assert.deepStrictEqual([a.disabled, l.disabled], [true, true], 'locked until a reload');
        assert.ok(/switched accounts/.test(status()), status());
        await ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([a.checked, l.checked], [true, true], 'B\'s choices are never painted on A\'s page');
    }
}]);
cases.push(['point 1: a renewed token of the same account is not a switch', async () => {
    // A sliding renewal of the same account's token is not a switch.
    {
        const { ctx, a, puts, switchTo, status } = page();
        await ctx.loadAiActivityPrefs();
        switchTo('tok-a2', '1');
        a.checked = true; await ctx.saveAiActivityPrefs(a);
        assert.deepStrictEqual(puts().map((r) => r.token), ['tok-a2']);
        assert.ok(!/switched/.test(status()));
    }
}]);
cases.push(['point 2: a read a save overlapped is discarded', async () => {
    // A section reload that a save overlapped answers the old off after the opt-in was stored: it is discarded.
    for (const order of ['read first', 'save first']) {
        const { ctx, a, accounts, requests, puts, status } = page();
        await ctx.loadAiActivityPrefs();
        ctx.rule = () => 'hold';
        let reload, save;
        a.checked = true;
        if (order === 'read first') { reload = ctx.loadAiActivityPrefs(); save = ctx.saveAiActivityPrefs(a); }
        else { save = ctx.saveAiActivityPrefs(a); await settle(); reload = ctx.loadAiActivityPrefs(); }
        await settle();
        const read = requests.find((r, i) => i > 0 && r.method === 'GET');
        puts()[0].answer('ok');
        await save;
        assert.strictEqual(accounts['tok-a'].prefs.show_ai_activity, true);
        read.answer('ok');   // answers the account as it was before the opt-in
        await reload;
        assert.strictEqual(a.checked, true, `${order}: the stale off is discarded`);
        assert.strictEqual(status(), 'Saved.');
        // A read that no save overlapped is taken as it is.
        accounts['tok-a'].prefs.show_ai_activity = false;   // another device turned it off
        ctx.rule = () => 'ok';
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(a.checked, false, `${order}: a clean read is shown`);
    }
}]);
cases.push(['point 2: a failed save with a failed read-back stays unresolved', async () => {
    // An opt-out fails and so does its read-back; then the lender opt-in saves. The failed switch stays unresolved
    // and the status says so, instead of "Saved." over a box showing off while the account holds on.
    {
        const { ctx, a, l, accounts, puts, requests, status } = page();
        accounts['tok-a'].prefs.show_ai_activity = true;
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(a.checked, true);
        ctx.rule = (r) => (r.method === 'PUT' ? (puts().length === 1 ? 'fail' : 'ok') : 'drop');
        a.checked = false; ctx.saveAiActivityPrefs(a);
        l.checked = true; await ctx.saveAiActivityPrefs(l);
        assert.ok(requests.filter((r) => r.method === 'GET').length >= 2, 'the read-back was tried');
        assert.deepStrictEqual(accounts['tok-a'].prefs, { show_ai_activity: true, show_me_as_lender: true });
        assert.notStrictEqual(status(), 'Saved.');
        assert.ok(status().includes('Could not confirm “Show my AI activity”'), status());
        assert.strictEqual(a.indeterminate, true, 'the failed switch shows neither on nor off');
        assert.strictEqual(l.indeterminate, false);
        // A later read that no save overlapped settles it.
        ctx.rule = () => 'ok';
        await ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([a.checked, a.indeterminate], [true, false], 'the account\'s on is shown');
        assert.strictEqual(status(), '');
    }
}]);
cases.push(['point 2: a new save of an unresolved switch settles it', async () => {
    // An unresolved switch saved again successfully is settled by that save.
    {
        const { ctx, a, accounts, puts, status } = page();
        accounts['tok-a'].prefs.show_ai_activity = true;
        await ctx.loadAiActivityPrefs();
        ctx.rule = (r) => (r.method === 'PUT' ? (puts().length === 1 ? 'fail' : 'ok') : 'drop');
        a.checked = false; await ctx.saveAiActivityPrefs(a);
        assert.strictEqual(a.indeterminate, true);
        a.checked = false; await ctx.saveAiActivityPrefs(a);
        assert.deepStrictEqual([accounts['tok-a'].prefs.show_ai_activity, a.checked, a.indeterminate], [false, false, false]);
        assert.strictEqual(status(), 'Saved.');
    }
}]);

cases.push(['point 1: a load answered for another account is never painted', async () => {
    // A read of A leaves, another tab switches to B, the section loads again: the second load sends nothing and locks
    // the card, and A's late answer is not painted over the lock either.
    {
        const { ctx, a, l, accounts, requests, switchTo, status } = page();
        accounts['tok-b'].prefs = { show_ai_activity: true, show_me_as_lender: true };
        ctx.rule = () => 'hold';
        const first = ctx.loadAiActivityPrefs();
        await settle();
        switchTo('tok-b', '2');
        ctx.loadAiActivityPrefs();   // not awaited: a build that sends B's read would wait on it forever
        await settle();
        assert.deepStrictEqual(requests.map((r) => r.token), ['tok-a'], 'B is never read for A\'s page');
        requests[0].answer('ok'); await first;
        assert.deepStrictEqual([a.checked, l.checked, a.disabled, l.disabled], [false, false, true, true], 'locked until a reload');
        assert.ok(/switched accounts/.test(status()), status());
    }
}]);

// loadUser from public/js/my/profile.js, run for real: every other page function it calls is a no-op stub, except
// renderHeader, which records whose header is shown.
async function loadHeader(p) {
    const src = fnSource('loadUser', profile);
    const skip = new Set(['if', 'else', 'for', 'while', 'catch', 'try', 'function', 'return', 'typeof', 'switch', 'await', 'async', 'new', 'Error', 'Number', 'String', 'Object', 'Boolean', 'encodeURIComponent']);
    vm.runInContext(fnSource('getAnonToken'), p.ctx);
    for (const [, name] of src.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
        if (skip.has(name) || vm.runInContext(`typeof ${name}`, p.ctx) !== 'undefined') continue;
        p.ctx[name] = name === 'renderHeader' ? (user) => { p.header = String(user.id); } : () => {};
    }
    Object.assign(p.ctx, { MY_HOST: false, OV_WALLET_MENU: null, OV_PAGE_LINKS: null, OV_NAV_AUTH: {}, window: { location: { replace() {}, pathname: '/my' } },
        OpenVibeNavbar: { init() {}, getBellMount: () => null } });
    vm.runInContext(src, p.ctx);
    await p.ctx.loadUser();
    assert.strictEqual(p.header, '1', 'the header shows account A');
}
cases.push(['point 2 (review): the card belongs to the account in the header, not to the first read', async () => {
    // A's header is on screen; another tab switches to B; then AI & Data is opened. Before: the first read made B
    // the card's owner, and A's opt-in click set B's public attribution on with "Saved.".
    {
        const p = page({ header: false });
        const { ctx, a, l, accounts, requests, puts, switchTo, status } = p;
        accounts['tok-b'].prefs = { show_ai_activity: false, show_me_as_lender: true };
        await loadHeader(p);
        switchTo('tok-b', '2');
        await ctx.loadAiActivityPrefs();
        await settle();
        assert.ok(!requests.some((r) => r.token === 'tok-b'), 'B\'s choices are not read for A\'s card');
        assert.deepStrictEqual([a.checked, l.checked, a.disabled, l.disabled], [false, false, true, true], 'B\'s choices are not painted and the card is locked');
        assert.ok(/switched accounts/.test(status()), status());
        a.checked = true; await ctx.saveAiActivityPrefs(a);
        assert.strictEqual(puts().length, 0, 'the click is not sent');
        assert.strictEqual(accounts['tok-b'].prefs.show_ai_activity, false, 'B is not opted in');
        assert.notStrictEqual(status(), 'Saved.');
    }
}]);
cases.push(['point 2 (review): a #data address waits for the header, then loads its account', async () => {
    // The section opens before loadUser has answered (openInitialSection runs right after loadUser starts): the card
    // waits for the header's account instead of taking whichever is active.
    {
        const p = page({ header: false });
        const { ctx, a, l, accounts, requests } = p;
        accounts['tok-a'].prefs.show_me_as_lender = true;
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(requests.length, 0, 'nothing is read before the header knows its account');
        assert.deepStrictEqual([a.disabled, l.disabled], [true, true]);
        await loadHeader(p);
        await settle();
        // (loadUser also starts loadRecentTools from tools.js, which reads its own list.)
        const reads = requests.filter((r) => r.path === '/api/auth/me');
        assert.deepStrictEqual(reads.map((r) => r.token), ['tok-a', 'tok-a'], 'the header\'s read, then the card\'s');
        assert.deepStrictEqual([a.checked, l.checked, a.disabled, l.disabled], [false, true, false, false], 'A\'s choices, usable');
    }
}]);
cases.push(['point 2 (review): a read answered for another person than the header\'s locks the card', async () => {
    // The active entry still says A but the token now is B's (another tab rewrote the session): the answer names B,
    // so it is not painted and nothing can be saved.
    {
        const { ctx, a, l, accounts, puts, switchTo, status } = page();
        accounts['tok-b'].prefs = { show_ai_activity: true, show_me_as_lender: true };
        switchTo('tok-b', '1');
        await ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([a.checked, l.checked, a.disabled, l.disabled], [false, false, true, true]);
        assert.ok(/switched accounts/.test(status()), status());
        a.checked = false; await ctx.saveAiActivityPrefs(a);
        assert.strictEqual(puts().length, 0);
    }
}]);
cases.push(['point 2: a save with no answer is not settled by a read', async () => {
    // An opt-in gets no answer (the connection drops or times out) while the server still holds it, and the read-back
    // is answered before the server stores it: the read cannot tell, so the switch stays unconfirmed instead of
    // showing off while the account ends on. A later save of it that answers settles it.
    for (const how of ['drop', 'gateway timeout']) {
        const { ctx, a, accounts, puts, requests, status } = page();
        await ctx.loadAiActivityPrefs();
        ctx.rule = () => 'hold';
        a.checked = true; const save = ctx.saveAiActivityPrefs(a);
        await settle();
        if (how === 'drop') puts()[0].answer('drop');
        else puts()[0].answer('504');
        await settle();
        const read = requests.filter((r) => r.method === 'GET').pop();
        assert.strictEqual(requests.indexOf(read) > requests.indexOf(puts()[0]), true, `${how}: the read-back was sent`);
        read.answer('ok');   // the account as it was before the late write
        await save;
        accounts['tok-a'].prefs.show_ai_activity = true;   // the server stores the opt-in late
        assert.strictEqual(a.indeterminate, true, `${how}: shown neither on nor off`);
        assert.ok(status().includes('Could not confirm “Show my AI activity”'), `${how}: ${status()}`);
        ctx.rule = () => 'ok';
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(a.indeterminate, true, `${how}: a later read does not settle it either`);
        a.checked = false; await ctx.saveAiActivityPrefs(a);
        assert.deepStrictEqual([accounts['tok-a'].prefs.show_ai_activity, a.checked, a.indeterminate], [false, false, false], `${how}: a save that answers settles it`);
        assert.strictEqual(status(), 'Saved.');
    }
}]);
// The page against the real routes (server/auth/routes.js on a temp database): fetch goes to a local server. A PUT the
// test holds is answered 504 at once (the gateway gave up), while the request itself reaches the server only when
// the test lets it through, as a slow upstream does.
async function realServer() {
    const crypto = require('crypto');
    const http = require('http');
    const express = require('express');
    const { getDb } = require('../server/db/database');
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (91, 'mae', 'x', 'user') ON CONFLICT DO NOTHING").run();
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (92, 'bo', 'x', 'user') ON CONFLICT DO NOTHING").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const cfg = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const { signToken } = require('../server/auth/routes');
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config: cfg, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/auth', require('../server/auth/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const token = signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(91), keys.privateKey, cfg);
    const tokenB = signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(92), keys.privateKey, cfg);
    return { db, server, token, tokenB, base: `http://127.0.0.1:${server.address().port}` };
}
cases.push(['point 3 (review): a timed-out opt-in that reaches the server after the opt-out is not stored', async () => {
    const real = await realServer();
    try {
        for (const order of ['late opt-in arrives after the opt-out', 'late opt-in arrives before the opt-out']) {
            await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
            const p = page({ header: false });
            const { ctx, a, status } = p;
            p.switchTo(real.token, '91');
            vm.runInContext(`myPageAccount = { active: '91', token: ${JSON.stringify(real.token)}, userId: '91' };`, ctx);
            const held = [], sent = [];
            const forward = (url, init) => fetch(real.base + url.slice(ctx.API.length), { method: init.method, headers: init.headers, body: init.body });
            ctx.fetch = (url, init) => {
                sent.push({ method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
                if ((init.method || 'GET') === 'PUT' && sent.filter((r) => r.method === 'PUT').length === 1) {
                    held.push(() => forward(url, init));   // reaches the server only when the test lets it
                    return Promise.resolve({ ok: false, status: 504, statusText: 'Gateway Timeout', headers: { get: () => null }, json: async () => ({}) });
                }
                return forward(url, init);
            };
            const stored = async () => (await (await fetch(real.base + '/api/auth/me', { headers: { authorization: `Bearer ${real.token}` } })).json()).preferences.ai_activity.show_ai_activity;
            await ctx.loadAiActivityPrefs();
            assert.strictEqual(a.disabled, false, `${order}: loaded`);
            a.checked = true; await ctx.saveAiActivityPrefs(a);   // 504: no answer
            assert.strictEqual(a.indeterminate, true, `${order}: the unanswered opt-in is unconfirmed`);
            if (order === 'late opt-in arrives before the opt-out') {
                assert.strictEqual((await held[0]()).status, 200, 'nothing was stored since: the late opt-in is stored');
                assert.strictEqual(await stored(), true);
            }
            a.checked = false; await ctx.saveAiActivityPrefs(a);   // the person turns it off; the server answers
            if (order === 'late opt-in arrives after the opt-out') {
                const late = await held[0]();
                assert.strictEqual(late.status, 409, `${order}: the older opt-in is refused`);
            } else {
                const puts = sent.filter((r) => r.method === 'PUT');
                assert.strictEqual(puts.length, 3, `${order}: the opt-out was refused once (the opt-in was stored since) and sent again`);
                assert.deepStrictEqual(puts.map((r) => r.body.ai_activity.show_ai_activity), [true, false, false]);
            }
            assert.strictEqual(await stored(), false, `${order}: the consent stays off on the account`);
            assert.deepStrictEqual([a.checked, a.indeterminate], [false, false], `${order}: the box shows off`);
            assert.strictEqual(status(), 'Saved.', `${order}: and "Saved." is true`);
        }
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        real.server.close();
    }
}]);
// A page of account 91 (the header verified it) on the real server; fetch is forwarded unless hold() names the request.
function realPage(real, hold = () => false) {
    const p = page({ header: false });
    p.switchTo(real.token, '91');
    vm.runInContext(`myPageAccount = { active: '91', token: ${JSON.stringify(real.token)}, userId: '91' };`, p.ctx);
    p.sent = []; p.held = [];
    p.ctx.fetch = (url, init) => {
        const req = { method: init.method || 'GET', token: String(init.headers.Authorization || '').replace(/^Bearer /, ''), body: init.body ? JSON.parse(init.body) : null };
        p.sent.push(req);
        const go = () => fetch(real.base + url.slice(p.ctx.API.length), { method: init.method, headers: init.headers, body: init.body });
        if (!hold(req)) return go();
        return new Promise((resolve, reject) => p.held.push(() => go().then(resolve, reject)));
    };
    return p;
}
const storedFor = async (real, token) => (await (await fetch(real.base + '/api/auth/me', { headers: { authorization: `Bearer ${token}` } })).json()).preferences.ai_activity;
cases.push(['point 2 (review 2c8208cf): a save is bound to the verified owner, not to whatever token is stored', async () => {
    // The card of account 91 is loaded; then the stored token becomes account 92's while the account entry still
    // says 91 (a late password-change answer or another tab rewrote only the token). Before: the opt-in click went
    // out with 92's token, set 92's public attribution on and showed "Saved.".
    const real = await realServer();
    try {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id IN (91, 92)').run();
        const { ctx, a, l, sent, status, switchTo } = realPage(real);
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(a.disabled, false, 'loaded');
        switchTo(real.tokenB, '91');
        a.checked = true; await ctx.saveAiActivityPrefs(a);
        const put = sent.filter((r) => r.method === 'PUT');
        assert.strictEqual(put.length, 1);
        assert.deepStrictEqual(await storedFor(real, real.tokenB), { show_ai_activity: false, show_me_as_lender: false }, 'the other person is not opted in');
        assert.deepStrictEqual(await storedFor(real, real.token), { show_ai_activity: false, show_me_as_lender: false }, 'nor is the owner, who never got this click');
        assert.strictEqual(put[0].body.expect_user_id, '91', 'the save names the verified owner');
        assert.notStrictEqual(status(), 'Saved.');
        assert.ok(/switched accounts/.test(status()), status());
        assert.deepStrictEqual([a.checked, a.disabled, l.disabled], [false, true, true], 'the box goes back and the card is locked');
        // The owner's own renewed session is still accepted.
        switchTo(real.token, '91');
        const ok = await fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ai_activity: { show_me_as_lender: true }, expect_user_id: '91' }) });
        assert.strictEqual(ok.status, 200);
        const bad = await fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ feed_previews: 'off', expect_user_id: { id: 91 } }) });
        assert.strictEqual(bad.status, 400, 'a malformed owner is refused');
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id IN (91, 92)').run();
        real.server.close();
    }
}]);
cases.push(['point 3 (review 2c8208cf): a conflicting opt-in from another tab is not retried without a fresh click', async () => {
    // Tab 1's opt-in is held; tab 2 turns the switch on, then off ("Saved."). Tab 1's opt-in then reaches the server
    // on the revision it loaded and is refused. Before: tab 1 sent it again on the new revision and turned the consent
    // back on while tab 2 said it was off.
    const real = await realServer();
    try {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        let holdNext = false;
        const one = realPage(real, (r) => r.method === 'PUT' && holdNext && !(holdNext = false));
        const two = realPage(real);
        await one.ctx.loadAiActivityPrefs();
        await two.ctx.loadAiActivityPrefs();
        holdNext = true;
        one.a.checked = true; const clicked = one.ctx.saveAiActivityPrefs(one.a);
        await settle();
        assert.strictEqual(one.held.length, 1, 'tab 1\'s opt-in is on the wire');
        two.a.checked = true; await two.ctx.saveAiActivityPrefs(two.a);
        two.a.checked = false; await two.ctx.saveAiActivityPrefs(two.a);
        assert.strictEqual(two.status(), 'Saved.');
        one.held[0]();
        await clicked;
        assert.strictEqual(one.sent.filter((r) => r.method === 'PUT').length, 1, 'the refused opt-in is not sent again');
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, false, 'the consent tab 2 withdrew stays off');
        assert.deepStrictEqual([one.a.checked, one.a.indeterminate], [false, false], 'tab 1 shows the account\'s off');
        assert.notStrictEqual(one.status(), 'Saved.');
        assert.ok(/another tab or on another device and is off/.test(one.status()), one.status());
        // A fresh click is a new choice: it is stored.
        one.a.checked = true; await one.ctx.saveAiActivityPrefs(one.a);
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, true, 'a fresh click turns it on');
        assert.strictEqual(one.status(), 'Saved.');
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        real.server.close();
    }
}]);
cases.push(['point 3 (review 28eae1be): an opt-in queued before a conflict on that switch waits for a fresh click', async () => {
    // Consent is on. Tab 1 clicks off (held on the wire), then on (queued behind it). Tab 2 turns it off. Tab 1's off
    // is refused (tab 2 changed it since) and sent again on the new revision. Before: tab 1's queued on then left with
    // the retry's revision, turned public attribution back on, and both tabs said "Saved.".
    const real = await realServer();
    try {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        const on = await fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ai_activity: { show_ai_activity: true }, expect_user_id: '91' }) });
        assert.strictEqual(on.status, 200);
        let holdNext = false;
        const one = realPage(real, (r) => r.method === 'PUT' && holdNext && !(holdNext = false));
        const two = realPage(real);
        await one.ctx.loadAiActivityPrefs();
        await two.ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([one.a.checked, two.a.checked], [true, true], 'both tabs load it on');
        holdNext = true;
        one.a.checked = false; const off = one.ctx.saveAiActivityPrefs(one.a);
        await settle();
        assert.strictEqual(one.held.length, 1, 'tab 1\'s opt-out is on the wire');
        one.a.checked = true; const reOn = one.ctx.saveAiActivityPrefs(one.a);
        two.a.checked = false; await two.ctx.saveAiActivityPrefs(two.a);
        assert.strictEqual(two.status(), 'Saved.');
        one.held[0]();
        await off; await reOn;
        const puts = one.sent.filter((r) => r.method === 'PUT').map((r) => r.body.ai_activity.show_ai_activity);
        assert.deepStrictEqual(puts, [false, false], 'the refused opt-out is sent again; the opt-in queued before the refusal is not sent');
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, false, 'the consent stays off');
        assert.deepStrictEqual([one.a.checked, one.a.indeterminate], [false, false], 'tab 1 shows the account\'s off');
        assert.notStrictEqual(one.status(), 'Saved.');
        assert.ok(/another tab or on another device and is off/.test(one.status()), one.status());
        // A fresh click after the refusal is a new choice: it is stored.
        one.a.checked = true; await one.ctx.saveAiActivityPrefs(one.a);
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, true, 'a fresh click turns it on');
        assert.strictEqual(one.status(), 'Saved.');
        // An opt-out queued behind a refusal still goes: withdrawing never waits for a click.
        holdNext = true;
        one.a.checked = false; const off2 = one.ctx.saveAiActivityPrefs(one.a);
        await settle();
        one.a.checked = true; one.ctx.saveAiActivityPrefs(one.a);
        one.a.checked = false; const off3 = one.ctx.saveAiActivityPrefs(one.a);
        await two.ctx.loadAiActivityPrefs();
        two.a.checked = false; await two.ctx.saveAiActivityPrefs(two.a);
        assert.strictEqual(two.status(), 'Saved.', 'tab 2 changed it meanwhile');
        one.held[1]();
        await off2; await off3;
        assert.deepStrictEqual(one.sent.filter((r) => r.method === 'PUT').slice(-3).map((r) => r.body.ai_activity.show_ai_activity), [false, false, false], 'the refused opt-out again, no opt-in, the later opt-out');
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, false, 'the later opt-out is stored');
        assert.strictEqual(one.a.checked, false);
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        real.server.close();
    }
}]);
cases.push(['point 2 (review 006a9f18): an old tab\'s stale opt-in does not undo a new tab\'s withdrawal', async () => {
    // The old tab runs the page from before revisions (origin/main public/js/my/tools.js saveAiActivityPrefs): every
    // change sends both switches as its boxes show, with no revision. It loaded with activity on and lender off.
    const real = await realServer();
    try {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        const oldTab = { show_ai_activity: true, show_me_as_lender: false };
        const oldSave = () => fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ai_activity: { ...oldTab } }) })
            .then(async (r) => ({ status: r.status, body: await r.json() }));
        // Activity was turned on by a page that names its account (an old page cannot turn on a switch never stored).
        const seed = await fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ai_activity: { ...oldTab }, expect_user_id: '91' }) });
        assert.strictEqual(seed.status, 200, 'activity is on');
        assert.strictEqual((await oldSave()).status, 200, 'the old tab may resend an on the account holds');
        const two = realPage(real);
        await two.ctx.loadAiActivityPrefs();
        assert.strictEqual(two.a.checked, true);
        two.a.checked = false; await two.ctx.saveAiActivityPrefs(two.a);
        assert.strictEqual(two.status(), 'Saved.', 'the new tab withdrew activity');
        oldTab.show_me_as_lender = true;   // the only change in the old tab; its activity box still shows on
        const r = await oldSave();
        assert.strictEqual(r.status, 409, 'refused: ' + JSON.stringify(r.body));
        assert.ok(/Reload/.test(r.body.error), r.body.error);
        assert.deepStrictEqual(await storedFor(real, real.token), { show_ai_activity: false, show_me_as_lender: false }, 'public attribution stays off');
        // The new tab, which read the revision, still turns it on with a click.
        two.a.checked = true; await two.ctx.saveAiActivityPrefs(two.a);
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, true);
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        real.server.close();
    }
}]);
cases.push(['minor (review 006a9f18): a skipped opt-in keeps the other switch\'s failure on screen', async () => {
    // Activity is on. Tab 1 clicks activity off (held), lender on, activity on (both queued). Tab 2 turns activity off.
    // Tab 1's off is refused and sent again; its lender save fails and so does the read-back, so lender is unconfirmed;
    // its queued activity on is skipped. Before: the skip's "was changed in another tab" replaced "Could not confirm".
    const real = await realServer();
    try {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        const on = await fetch(real.base + '/api/auth/me/preferences', { method: 'PUT', headers: { authorization: `Bearer ${real.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ai_activity: { show_ai_activity: true }, expect_user_id: '91' }) });
        assert.strictEqual(on.status, 200);
        let holdNext = false;
        const one = realPage(real, (r) => r.method === 'PUT' && holdNext && !(holdNext = false));
        const two = realPage(real);
        await one.ctx.loadAiActivityPrefs();
        await two.ctx.loadAiActivityPrefs();
        // From the lender save on, tab 1's lender save and its reads answer 500.
        let failing = false;
        const forward = one.ctx.fetch;
        one.ctx.fetch = (url, init) => {
            const body = init.body ? JSON.parse(init.body) : null;
            if (body && body.ai_activity && 'show_me_as_lender' in body.ai_activity) failing = true;
            if (failing && (!init.method || init.method === 'GET' || (body && body.ai_activity && 'show_me_as_lender' in body.ai_activity))) {
                return Promise.resolve({ ok: false, status: 500, statusText: '', headers: { get: () => null }, json: async () => ({ error: 'Server error' }) });
            }
            return forward(url, init);
        };
        holdNext = true;
        one.a.checked = false; one.ctx.saveAiActivityPrefs(one.a);
        await settle();
        assert.strictEqual(one.held.length, 1, 'tab 1\'s opt-out is on the wire');
        one.l.checked = true; one.ctx.saveAiActivityPrefs(one.l);
        one.a.checked = true; const last = one.ctx.saveAiActivityPrefs(one.a);
        two.a.checked = false; await two.ctx.saveAiActivityPrefs(two.a);
        one.held[0]();
        await last;
        assert.deepStrictEqual(one.sent.filter((r) => r.method === 'PUT').map((r) => r.body.ai_activity), [{ show_ai_activity: false }, { show_ai_activity: false }], 'the opt-in queued before the refusal is not sent');
        assert.strictEqual((await storedFor(real, real.token)).show_ai_activity, false, 'the consent stays off');
        assert.strictEqual(one.l.indeterminate, true, 'lender is unconfirmed');
        assert.ok(/Could not confirm “Show me as a lender”/.test(one.status()), 'the lender failure stays on screen: ' + one.status());
    } finally {
        await real.db.prepare('DELETE FROM user_preferences WHERE user_id = 91').run();
        real.server.close();
    }
}]);
// A case that waits on a promise the code under test never settles leaves node with nothing to do: it would exit 0
// without a word. That is a failure, named.
let running = null, finished = false;
process.on('exit', () => { if (!finished) { console.error('FAIL ' + (running || 'the run') + ': never finished (a promise was never settled)'); process.exitCode = 1; } });
(async () => {
    let failed = 0;
    for (const [name, run] of cases) {
        running = name;
        try { await run(); console.log('ok   ' + name); }
        catch (error) { failed++; console.error('FAIL ' + name + '\n' + (error && error.stack || error)); }
    }
    finished = true;
    if (failed) { console.error(failed + ' of ' + cases.length + ' failed'); process.exit(1); }
    console.log('my-ai-activity-switches: all passed');
})().catch((error) => { console.error(error); process.exit(1); });
