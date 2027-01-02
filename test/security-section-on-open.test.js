'use strict';
// The account hub reads its Security cards (authenticator, passkeys, sessions, signed-in apps, blocks) when the Security
// section is shown, not together with the page's fifteen other first reads (plan new 32: a phone and a desktop on one
// address opening the page at once had failed cards).
//   1. A page opened on Profile reads no Security card; showing Security reads each card once, with the header's account,
//      and its real empty state is drawn. Showing it again reads nothing more.
//   2. Opened on Security (the address named it) before the account answered: nothing is read until it has, then the
//      cards wait for the page's first reads, or SECURITY_FIRST_WAIT_MS when those hang.
//   3. Another tab switched to account B or to anonymous mode while this page sat on Profile: no card is read, as B or
//      anyone; each says so and offers Reload. A renewed token of the same account still reads.
//   4. The same holds for every later read of a card: its Try again after a failed read, and the list's refresh after
//      an Unblock. "Sign out other devices" renews this page's own token: the list still reads, on a page with no
//      account list too.
//   5. A password change renews this page's own token too: a Block right after it still refreshes the list, with no
//      account list as well. Every action of a card (Block, Unblock, Revoke, Sign out other devices, the password
//      change) goes as the header's account or not at all: after another tab switched to B, none of them reaches B.
// The real loadUser, showSection, apiFetch and card loaders run against a fake fetch, DOM and clock.
//   node test/security-section-on-open.test.js (or npm test -- security-section-on-open)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const core = read('public/js/my/core.js');
const security = read('public/js/my/security.js');
const profile = read('public/js/my/profile.js');

// One top-level function's source, or '' (so a build without it fails on behaviour, not on a missing name).
function fnSource(src, name) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    return start < 0 ? '' : src.slice(start, src.indexOf('\n}\n', start) + 3);
}
const line = (src, re) => (src.match(re) || [''])[0];
// The password form's submit handler, registered at the top level of security.js.
const passwordForm = (() => {
    const start = security.indexOf("document.getElementById('password-form').addEventListener('submit'");
    return start < 0 ? '' : security.slice(start, security.indexOf('\n});\n', start) + 5);
})();

class Node {
    constructor(tag, id) {
        this.tagName = tag.toUpperCase(); this.id = id || ''; this.children = []; this.attrs = {}; this.className = '';
        this.hidden = false; this.listeners = {}; this._text = ''; this.style = {}; this.innerHTML = ''; this.type = '';
        const set = new Set();
        this.classList = { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c),
            toggle: (c, on) => ((on === undefined ? !set.has(c) : on) ? set.add(c) : set.delete(c)) };
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    appendChild(k) { this.append(k); return k; }
    replaceChildren(...kids) { this.children = []; this.innerHTML = ''; this._text = ''; this.append(...kids); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    find(pred) { for (const c of this.children) { if (pred(c)) return c; const f = c.find(pred); if (f) return f; } return null; }
}

// Sign-in and security's three cards, then the lists that are their own parts since ask 152 §4: Connections › Apps with
// access (Signed-in apps) and Account › Blocked people. Each reads when its part opens (my/core.js MY_PART_READS).
const SECTION_PATHS = ['/api/auth/mfa', '/api/auth/passkeys', '/api/auth/sessions'];
const SECURITY_PATHS = [...SECTION_PATHS, '/api/auth/apps', '/api/v1/me/blocks'];
const CARDS = ['mfa-settings', 'passkey-settings', 'sessions-list', 'apps-list', 'blocks-list'];
// What loadUser starts beside the cards; each is held until the test lets it finish. The rest wait for their part.
const PAGE_READS = ['loadStanding', 'loadThemes', 'loadAccounts', 'loadTopicFollows', 'loadAnonInfo', 'loadEmailStatus'];

function page({ holdMe = false, noAccountList = false, holdSecurity = false } = {}) {
    const store = noAccountList ? { ov_token: 'tok-A' } : { ov_token: 'tok-A', openvibe_active_account: '11',
        openvibe_accounts: JSON.stringify([{ id: 11, token: 'tok-A' }, { id: 22, token: 'tok-B' }]) };
    const els = {};
    for (const id of CARDS) els[id] = new Node('div', id);
    for (const id of ['sec-current-pw', 'sec-new-pw', 'sec-confirm-pw', 'block-username', 'blocks-status']) els[id] = new Node('input', id);
    els['password-form'] = Object.assign(new Node('form', 'password-form'), { reset() {} });
    els['mfa-settings'].hidden = els['passkey-settings'].hidden = true;
    const sections = ['profile', 'security', 'themes', 'allowed', 'blocks'].map((s) => (els['sec-' + s] = new Node('div', 'sec-' + s)));
    const requests = [];
    const timers = [];
    const pageReads = [];
    const heldSecurity = [];
    let releaseMe = null;
    const answer = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
    const fail = {};   // path → how many reads of it answer 503 before the real body
    const bodies = { '/api/auth/mfa': { available: false, enabled: false }, '/api/auth/passkeys': { available: false, keys: [] },
        '/api/auth/sessions': { sessions: [] }, '/api/auth/apps': { apps: [] }, '/api/v1/me/blocks': { blocks: [] } };
    const ctx = {
        API: 'https://openvibe.network', API_CREDENTIALS: 'omit', MY_HOST: false,
        OV_WALLET_MENU: null, OV_PAGE_LINKS: null, OV_NAV_AUTH: {},
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        document: { cookie: '', body: new Node('body'), getElementById: (id) => els[id] || null, createElement: (t) => new Node(t),
            querySelectorAll: (sel) => (sel === '.section' ? sections : []) },
        history: { replaceState() {} },
        location: { pathname: '/my', hash: '', protocol: 'https:', reload() {} },
        confirm: () => true, alert() {},
        navigator: { onLine: true },
        window: { location: { pathname: '/my', hash: '', replace() {} }, PublicKeyCredential: function PublicKeyCredential() {} },
        OpenVibeNavbar: { init() {}, getBellMount: () => null },
        AbortController,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {},
        fetch: async (url, opts) => {
            const p = String(url).replace('https://openvibe.network', '');
            const method = opts.method || 'GET';
            requests.push({ path: p, method, token: String((opts.headers || {}).Authorization || '').replace('Bearer ', '') });
            if (method !== 'GET') {
                if (method === 'DELETE' && p === '/api/auth/sessions') return answer({ ok: true, token: 'tok-A2' });
                if (method === 'POST' && p === '/api/auth/change-password') return answer({ ok: true, token: 'tok-A3', message: 'Password changed!' });
                return answer({ ok: true });
            }
            if (fail[p] > 0) { fail[p]--; return { ok: false, status: 503, headers: { get: () => null }, json: async () => ({ error: 'busy' }) }; }
            if (p === '/api/auth/me') {
                const me = answer({ user: { id: 11, username: 'a' }, features: {} });
                return holdMe ? new Promise((r) => { releaseMe = () => r(me); }) : me;
            }
            // Security reads held until the test lets them answer, to count how many are open at once.
            if (holdSecurity && SECURITY_PATHS.includes(p)) return new Promise((r) => heldSecurity.push(() => r(answer(bodies[p] || {}))));
            return answer(bodies[p] || {});
        },
        console, Promise, Math, Date, Number, String, JSON, Error, Object, Array, Set,
    };
    for (const name of PAGE_READS) ctx[name] = () => new Promise((r) => pageReads.push(r));
    const src = [
        line(core, /^let myPageAccount = .*$/m), line(core, /^let myPageReads = .*$/m), line(core, /^const RETRY_WAIT_MAX_MS = .*$/m),
        line(core, /^const SECURITY_READS_AT_ONCE = .*$/m),
        ...['getStoredAccounts', 'getActiveAccount', 'isAnonSession', '_getCookieToken', 'getAuthToken', 'getAnonToken',
            'fetchWithTimeout', 'retryWaitMs', 'apiFetch', 'isRetryableLoadError', 'showLoadFailed', 'loadInTurn', 'showSection', 'partScripts', 'partReads'].map((n) => fnSource(core, n)),
        ...['MY_PART_SCRIPTS', 'MY_PART_READS'].map((n) => core.slice(core.indexOf(`const ${n} = {`), core.indexOf('\n};\n', core.indexOf(`const ${n} = {`)) + 4)),
        line(core, /^const myPartScripts = .*$/m), line(core, /^const myPartRead = .*$/m),
        line(security, /^const NOTIF_SWITCHED = .*$/m), line(security, /^const SECURITY_FIRST_WAIT_MS = .*$/m),
        line(security, /^let securitySectionLoad = .*$/m),
        ...['notifAccountToken', 'loadSecuritySection', 'loadSecurityCards', 'securityReadToken', 'showSecuritySwitched', 'loadSessions', 'loadApps', 'loadBlocks',
            'unblockPerson', 'blockPerson', 'revokeSession', 'revokeAllSessions', 'keepRenewedToken'].map((n) => fnSource(security, n)),
        passwordForm,
        read('public/js/my/mfa.js'), read('public/js/my/passkeys.js'), fnSource(profile, 'loadUser'),
    ].join('\n');
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    // Everything else loadUser calls draws the header or the navbar: a no-op here.
    const skip = new Set(['if', 'else', 'for', 'while', 'catch', 'try', 'function', 'return', 'typeof', 'switch', 'await', 'async', 'new']);
    for (const [, name] of fnSource(profile, 'loadUser').matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\s*\(/g)) {
        if (!skip.has(name) && vm.runInContext(`typeof ${name}`, ctx) === 'undefined') ctx[name] = () => {};
    }
    return {
        ctx, els, store, requests, timers, bodies, fail,
        securityReads: () => requests.filter((r) => r.method === 'GET' && SECURITY_PATHS.includes(r.path)),
        // apiFetch's one pause before it tries a failed read again (0.6-1.5 s without Retry-After): let it pass.
        passRetryWaits: () => p_timers(timers).forEach((t) => t.fn()),
        releasePageReads: () => pageReads.splice(0).forEach((r) => r()),
        pendingPageReads: () => pageReads.length,
        heldSecurity: () => heldSecurity.length,
        answerOneSecurityRead: () => heldSecurity.shift()(),
        releaseMe: () => releaseMe(),
        show: (id) => vm.runInContext(`showSection(${JSON.stringify(id)})`, ctx),
        // Sign-in and security, Apps with access and Blocked people, opened one after the other.
        showParts: () => { for (const id of ['security', 'allowed', 'blocks']) vm.runInContext(`showSection(${JSON.stringify(id)})`, ctx); },
    };
}
const p_timers = (timers) => timers.splice(0).filter((t) => t.ms >= 600 && t.ms <= 1500);
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const once = (p, token, paths = SECURITY_PATHS) => {
    const reads = p.securityReads();
    assert.deepStrictEqual(reads.map((r) => r.path).sort(), [...paths].sort(), 'each Security card is read once');
    for (const r of reads) assert.strictEqual(r.token, token, `${r.path} goes with the header's account`);
};
const drawn = (p, all = true) => {
    assert.strictEqual(p.els['sessions-list'].textContent, 'No active sessions.');
    if (all) assert.strictEqual(p.els['apps-list'].textContent, 'No apps are signed in.');
    if (all) assert.strictEqual(p.els['blocks-list'].textContent, 'You have not blocked anyone.');
    assert.strictEqual(p.els['mfa-settings'].hidden, true, 'an authenticator that is off stays hidden');
};

const cases = [];
cases.push(['opened on Profile: no Security read until the section is shown, then each card once', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    assert.strictEqual(vm.runInContext('myPageAccount && myPageAccount.userId', p.ctx), '11', 'the header is account A');
    assert.strictEqual(p.pendingPageReads(), PAGE_READS.length, 'the page\'s own first reads start');
    p.releasePageReads();
    await flush();
    assert.deepStrictEqual(p.securityReads(), [], 'opening the page reads no Security card');
    p.show('security');
    await flush();
    once(p, 'tok-A', SECTION_PATHS);
    drawn(p, false);
    p.show('allowed'); p.show('blocks');
    await flush();
    once(p, 'tok-A');
    drawn(p);
    p.show('profile'); p.showParts(); p.showParts();
    await flush();
    once(p, 'tok-A');
}]);
cases.push(['opened on Security: waits for the account, then for the page\'s first reads', async () => {
    const p = page({ holdMe: true });
    const user = p.ctx.loadUser();
    p.show('security');           // openInitialSection, right after loadUser starts
    await flush();
    assert.deepStrictEqual(p.securityReads(), [], 'nothing is read before the account answers');
    p.releaseMe();
    await user;
    await flush();
    assert.ok(p.pendingPageReads() > 0);
    assert.deepStrictEqual(p.securityReads(), [], 'the cards wait while the page\'s first reads are out');
    p.releasePageReads();
    await flush();
    once(p, 'tok-A', SECTION_PATHS);
    drawn(p, false);
}]);
cases.push(['opened on Security while the page\'s first reads hang: the cards still read after the wait', async () => {
    const p = page();
    p.els['sec-security'].classList.add('active');
    await p.ctx.loadUser();
    await flush();
    assert.deepStrictEqual(p.securityReads(), []);
    const wait = p.timers.filter((t) => t.ms === vm.runInContext('typeof SECURITY_FIRST_WAIT_MS === "number" ? SECURITY_FIRST_WAIT_MS : -1', p.ctx));
    assert.strictEqual(wait.length, 1, 'one capped wait');
    assert.ok(wait[0].ms <= 3000, 'at most 3 s');
    wait[0].fn();
    await flush();
    once(p, 'tok-A', SECTION_PATHS);
}]);
for (const [label, to] of [['account B', { ov_token: 'tok-B', openvibe_active_account: '22' }], ['anonymous mode', { openvibe_active_account: 'anon' }]]) {
    cases.push([`another tab switched to ${label}: no card is read, each says so`, async () => {
        const p = page();
        p.els['sec-profile'].classList.add('active');
        await p.ctx.loadUser();
        p.releasePageReads();
        await flush();
        Object.assign(p.store, to);
        p.showParts();
        await flush();
        assert.deepStrictEqual(p.securityReads(), [], 'nothing is read for a header that is no longer the active account');
        for (const id of CARDS) {
            assert.strictEqual(p.els[id].hidden, false, `${id} is shown`);
            assert.match(p.els[id].textContent, /switched accounts in another tab/, id);
            const reload = p.els[id].find((n) => n.className.includes('load-again'));
            assert.ok(reload && reload.textContent === 'Reload' && reload.type === 'button', `${id} offers Reload`);
        }
    }]);
}
cases.push(['showing Security reads its cards two at a time, in page order, and every card still loads', async () => {
    const p = page({ holdSecurity: true });
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    p.show('security');
    await flush();
    let most = 0;
    while (p.heldSecurity()) {
        most = Math.max(most, p.heldSecurity());
        p.answerOneSecurityRead();
        await flush();
    }
    assert.strictEqual(most, 2, `at most two Security reads open at once (saw ${most})`);
    assert.deepStrictEqual(p.securityReads().map((r) => r.path), SECTION_PATHS, 'each card once, in page order');
    once(p, 'tok-A', SECTION_PATHS);
    drawn(p, false);
}]);
cases.push(['a renewed token of the same account still reads', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    p.store.ov_token = 'tok-A2';
    p.showParts();
    await flush();
    once(p, 'tok-A2');
    drawn(p);
}]);

const switched = (p, id) => {
    assert.strictEqual(p.els[id].hidden, false, `${id} is shown`);
    assert.match(p.els[id].textContent, /switched accounts in another tab/, id);
    const reload = p.els[id].find((n) => n.className.includes('load-again'));
    assert.ok(reload && reload.textContent === 'Reload', `${id} offers Reload`);
};
const SECURITY_CARD_OF = { '/api/auth/mfa': 'mfa-settings', '/api/auth/passkeys': 'passkey-settings', '/api/auth/sessions': 'sessions-list',
    '/api/auth/apps': 'apps-list', '/api/v1/me/blocks': 'blocks-list' };
cases.push(['Try again after another tab switched to account B: no card reads as B, each says so', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    for (const path of SECURITY_PATHS) p.fail[path] = 2;   // the read and apiFetch's own retry both answer 503
    p.showParts();
    await flush();
    // The cards go two at a time, so the later ones start only after the first ones' retry waits: pass each in turn.
    for (let i = 0; i < SECURITY_PATHS.length; i++) { p.passRetryWaits(); await flush(); }
    const first = p.securityReads();
    assert.deepStrictEqual(first.map((r) => r.path).sort(), [...SECURITY_PATHS, ...SECURITY_PATHS].sort(), 'each card: its read and apiFetch\'s one retry');
    assert.ok(first.every((r) => r.token === 'tok-A'), 'as A');
    const tryAgain = {};
    for (const [path, id] of Object.entries(SECURITY_CARD_OF)) {
        tryAgain[path] = p.els[id].find((n) => n.className.includes('load-again') && n.textContent === 'Try again');
        assert.ok(tryAgain[path], `${id} offers Try again: ${p.els[id].textContent}`);
    }
    Object.assign(p.store, { ov_token: 'tok-B', openvibe_active_account: '22' });
    const before = p.requests.length;
    for (const path of SECURITY_PATHS) tryAgain[path].listeners.click.forEach((fn) => fn());
    await flush();
    assert.deepStrictEqual(p.requests.slice(before), [], 'Try again reads nothing as B');
    for (const id of CARDS) switched(p, id);
}]);
cases.push(['the blocks list\'s refresh after an Unblock does not read as account B', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    p.bodies['/api/v1/me/blocks'] = { blocks: [{ subject: 'usr_01JABCDEFGHJKMNPQRSTVWXYZ0', username: 'carol', blocked_at: '2026-12-01T00:00:00Z' }] };
    p.show('blocks');
    await flush();
    const unblock = p.els['blocks-list'].find((n) => n.textContent === 'Unblock');
    assert.ok(unblock, 'A\'s block of carol is listed');
    Object.assign(p.store, { ov_token: 'tok-B', openvibe_active_account: '22' });
    unblock.listeners.click.forEach((fn) => fn());
    await flush();
    assert.ok(!p.securityReads().some((r) => r.token === 'tok-B'), 'no list read as B');
    switched(p, 'blocks-list');
}]);
cases.push(['"Sign out other devices" renews this page\'s token: the list reads again, with no account list too', async () => {
    for (const noAccountList of [false, true]) {
        const p = page({ noAccountList });
        p.els['sec-security'].classList.add('active');
        await p.ctx.loadUser();
        p.releasePageReads();
        await flush();
        once(p, 'tok-A', SECTION_PATHS);
        await p.ctx.revokeAllSessions();
        await flush();
        const again = p.securityReads().filter((r) => r.path === '/api/auth/sessions');
        assert.deepStrictEqual(again.map((r) => r.token), ['tok-A', 'tok-A2'], `the list reads with the renewed token (account list: ${!noAccountList})`);
        assert.strictEqual(p.els['sessions-list'].textContent, 'No active sessions.');
    }
}]);
const submitPassword = (p) => {
    Object.assign(p.els['sec-current-pw'], { value: 'old-secret' });
    Object.assign(p.els['sec-new-pw'], { value: 'new-secret' });
    Object.assign(p.els['sec-confirm-pw'], { value: 'new-secret' });
    return Promise.all(p.els['password-form'].listeners.submit.map((fn) => fn({ preventDefault() {} })));
};
cases.push(['a password change renews this page\'s token: a Block right after it still refreshes the list', async () => {
    for (const noAccountList of [true, false]) {
        const p = page({ noAccountList });
        p.els['sec-security'].classList.add('active');
        await p.ctx.loadUser();
        p.releasePageReads();
        await flush();
        once(p, 'tok-A', SECTION_PATHS);
        p.show('blocks');
        await flush();
        await submitPassword(p);
        await flush();
        const change = p.requests.filter((r) => r.path === '/api/auth/change-password');
        assert.deepStrictEqual(change.map((r) => [r.method, r.token]), [['POST', 'tok-A']], 'the password change goes as A');
        assert.strictEqual(p.store.ov_token, 'tok-A3', 'the new token is kept');
        p.els['block-username'].value = '@carol';
        await p.ctx.blockPerson({ preventDefault() {} });
        await flush();
        const put = p.requests.filter((r) => r.method === 'PUT');
        assert.deepStrictEqual(put.map((r) => [r.path, r.token]), [['/api/v1/me/blocks/carol', 'tok-A3']], 'the Block goes as A, renewed');
        const lists = p.securityReads().filter((r) => r.path === '/api/v1/me/blocks');
        assert.deepStrictEqual(lists.map((r) => r.token), ['tok-A', 'tok-A3'], `the list is read again after the Block (account list: ${!noAccountList})`);
        assert.strictEqual(p.els['blocks-list'].textContent, 'You have not blocked anyone.', 'the list, not Reload');
    }
}]);
cases.push(['after another tab switched to account B, no action of A\'s cards reaches B', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    p.bodies['/api/v1/me/blocks'] = { blocks: [{ subject: 'usr_01JABCDEFGHJKMNPQRSTVWXYZ0', username: 'carol', blocked_at: '2026-12-01T00:00:00Z' }] };
    p.showParts();
    await flush();
    const unblock = p.els['blocks-list'].find((n) => n.textContent === 'Unblock');
    assert.ok(unblock, 'A\'s block of carol is listed');
    Object.assign(p.store, { ov_token: 'tok-B', openvibe_active_account: '22' });
    const before = p.requests.length;
    unblock.listeners.click.forEach((fn) => fn());
    await flush();
    p.els['block-username'].value = 'dave';
    await p.ctx.blockPerson({ preventDefault() {} });
    await p.ctx.revokeSession('7', null);
    await p.ctx.revokeAllSessions();
    await submitPassword(p);
    await flush();
    const sent = p.requests.slice(before);
    assert.deepStrictEqual(sent.filter((r) => r.token === 'tok-B').map((r) => `${r.method} ${r.path}`), [], 'nothing goes as B');
    assert.deepStrictEqual(sent.map((r) => `${r.method} ${r.path}`), [], 'nothing is sent at all');
    assert.strictEqual(p.store.ov_token, 'tok-B', 'B\'s token is left as it is');
    switched(p, 'blocks-list');
    switched(p, 'sessions-list');
}]);

(async () => {
    for (const [name, fn] of cases) {
        await fn();
        console.log('ok -', name);
    }
    console.log('security-section-on-open: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
