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
//   node test/my-ai-activity-switches.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'tools.js'), 'utf8');
const core = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'core.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');

for (const id of ['pref-show-ai-activity', 'pref-show-me-as-lender']) {
    assert.ok(html.includes(`<input type="checkbox" id="${id}" disabled onchange="saveAiActivityPrefs(this)">`), `${id}: disabled until loaded, saves itself`);
}
assert.ok(/@media \(pointer:coarse\)\{#ai-activity-card \.data-check\{min-height:44px/.test(css), '44 px rows on touch');

function fnSource(name) {
    const start = core.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return core.slice(start, core.indexOf('\n}\n', start) + 3);
}
const tick = () => new Promise((r) => setImmediate(r));
async function settle() { for (let i = 0; i < 60; i++) await tick(); }

function page() {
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
    vm.runInContext([consts[0], ...['getStoredAccounts', 'getActiveAccount', 'isAnonSession', '_getCookieToken', 'getAuthToken',
        'fetchWithTimeout', 'retryWaitMs', 'apiFetch'].map(fnSource)].join('\n'), ctx);
    vm.runInContext(js, ctx);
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
    // Two loads straddle an account switch in another tab (the tab opened twice, the first read slow): whichever
    // answers first owns the page, and the other account's answer is discarded instead of painted as the owner's.
    for (const order of ['A answers last', 'B answers last']) {
        const { ctx, a, l, accounts, requests, switchTo, status } = page();
        accounts['tok-b'].prefs = { show_ai_activity: true, show_me_as_lender: true };
        ctx.rule = () => 'hold';
        const first = ctx.loadAiActivityPrefs();
        await settle();
        switchTo('tok-b', '2');
        const second = ctx.loadAiActivityPrefs();
        await settle();
        const [readA, readB] = requests;
        assert.deepStrictEqual([readA.token, readB.token], ['tok-a', 'tok-b']);
        if (order === 'A answers last') {
            readB.answer('ok'); await second;
            readA.answer('ok'); await first;
            assert.deepStrictEqual([a.checked, l.checked], [true, true], `${order}: B's page shows B's choices, not A's`);
            assert.ok(!/switched/.test(status()), status());
        } else {
            readA.answer('ok'); await first;
            readB.answer('ok'); await second;
            assert.deepStrictEqual([a.checked, l.checked], [false, false], `${order}: A's page never shows B's choices`);
            assert.deepStrictEqual([a.disabled, l.disabled], [true, true], `${order}: locked until a reload`);
            assert.ok(/switched accounts/.test(status()), status());
        }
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
(async () => {
    let failed = 0;
    for (const [name, run] of cases) {
        try { await run(); console.log('ok   ' + name); }
        catch (error) { failed++; console.error('FAIL ' + name + '\n' + (error && error.stack || error)); }
    }
    if (failed) { console.error(failed + ' of ' + cases.length + ' failed'); process.exit(1); }
    console.log('my-ai-activity-switches: all passed');
})().catch((error) => { console.error(error); process.exit(1); });
