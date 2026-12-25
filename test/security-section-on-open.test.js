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

const SECURITY_PATHS = ['/api/auth/mfa', '/api/auth/passkeys', '/api/auth/sessions', '/api/auth/apps', '/api/v1/me/blocks'];
const CARDS = ['mfa-settings', 'passkey-settings', 'sessions-list', 'apps-list', 'blocks-list'];
// What loadUser starts beside the cards; each is held until the test lets it finish.
const PAGE_READS = ['loadStanding', 'loadThemes', 'loadThemeSubmissions', 'loadAccounts', 'renderExport', 'renderDeletion',
    'loadConsent', 'loadLabelPrefs', 'loadNotifPrefs', 'loadQuietHours', 'loadLinked', 'loadSignInMethods', 'loadAnonInfo',
    'loadEmailStatus', 'loadRecentTools'];

function page({ holdMe = false } = {}) {
    const store = { ov_token: 'tok-A', openvibe_active_account: '11',
        openvibe_accounts: JSON.stringify([{ id: 11, token: 'tok-A' }, { id: 22, token: 'tok-B' }]) };
    const els = {};
    for (const id of CARDS) els[id] = new Node('div', id);
    els['mfa-settings'].hidden = els['passkey-settings'].hidden = true;
    const sections = ['profile', 'security', 'themes'].map((s) => (els['sec-' + s] = new Node('div', 'sec-' + s)));
    const requests = [];
    const timers = [];
    const pageReads = [];
    let releaseMe = null;
    const answer = (body) => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => body });
    const bodies = { '/api/auth/mfa': { available: false, enabled: false }, '/api/auth/passkeys': { available: false, keys: [] },
        '/api/auth/sessions': { sessions: [] }, '/api/auth/apps': { apps: [] }, '/api/v1/me/blocks': { blocks: [] } };
    const ctx = {
        API: 'https://openvibe.network', API_CREDENTIALS: 'omit', MY_HOST: false,
        OV_WALLET_MENU: null, OV_PAGE_LINKS: null, OV_NAV_AUTH: {},
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        document: { cookie: '', body: new Node('body'), getElementById: (id) => els[id] || null, createElement: (t) => new Node(t),
            querySelectorAll: (sel) => (sel === '.section' ? sections : []) },
        history: { replaceState() {} },
        location: { pathname: '/my', hash: '', reload() {} },
        navigator: { onLine: true },
        window: { location: { pathname: '/my', hash: '', replace() {} }, PublicKeyCredential: function PublicKeyCredential() {} },
        OpenVibeNavbar: { init() {}, getBellMount: () => null },
        AbortController,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout() {},
        fetch: async (url, opts) => {
            const p = String(url).replace('https://openvibe.network', '');
            requests.push({ path: p, token: String((opts.headers || {}).Authorization || '').replace('Bearer ', '') });
            if (p === '/api/auth/me') {
                const me = answer({ user: { id: 11, username: 'a' }, features: {} });
                return holdMe ? new Promise((r) => { releaseMe = () => r(me); }) : me;
            }
            return answer(bodies[p] || {});
        },
        console, Promise, Math, Date, Number, String, JSON, Error, Object, Array, Set,
    };
    for (const name of PAGE_READS) ctx[name] = () => new Promise((r) => pageReads.push(r));
    const src = [
        line(core, /^let myPageAccount = .*$/m), line(core, /^let myPageReads = .*$/m), line(core, /^const RETRY_WAIT_MAX_MS = .*$/m),
        ...['getStoredAccounts', 'getActiveAccount', 'isAnonSession', '_getCookieToken', 'getAuthToken', 'getAnonToken',
            'fetchWithTimeout', 'retryWaitMs', 'apiFetch', 'isRetryableLoadError', 'showLoadFailed', 'showSection'].map((n) => fnSource(core, n)),
        line(security, /^const NOTIF_SWITCHED = .*$/m), line(security, /^const SECURITY_FIRST_WAIT_MS = .*$/m),
        line(security, /^let securitySectionLoad = .*$/m),
        ...['notifAccountToken', 'loadSecuritySection', 'showSecuritySwitched', 'loadSessions', 'loadApps', 'loadBlocks'].map((n) => fnSource(security, n)),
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
        ctx, els, store, requests, timers,
        securityReads: () => requests.filter((r) => SECURITY_PATHS.includes(r.path)),
        releasePageReads: () => pageReads.splice(0).forEach((r) => r()),
        pendingPageReads: () => pageReads.length,
        releaseMe: () => releaseMe(),
        show: (id) => vm.runInContext(`showSection(${JSON.stringify(id)})`, ctx),
    };
}
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const once = (p, token) => {
    const reads = p.securityReads();
    assert.deepStrictEqual(reads.map((r) => r.path).sort(), [...SECURITY_PATHS].sort(), 'each Security card is read once');
    for (const r of reads) assert.strictEqual(r.token, token, `${r.path} goes with the header's account`);
};
const drawn = (p) => {
    assert.strictEqual(p.els['sessions-list'].textContent, 'No active sessions.');
    assert.strictEqual(p.els['apps-list'].textContent, 'No apps are signed in.');
    assert.strictEqual(p.els['blocks-list'].textContent, 'You have not blocked anyone.');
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
    once(p, 'tok-A');
    drawn(p);
    p.show('profile'); p.show('security'); p.show('security');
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
    once(p, 'tok-A');
    drawn(p);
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
    once(p, 'tok-A');
}]);
for (const [label, to] of [['account B', { ov_token: 'tok-B', openvibe_active_account: '22' }], ['anonymous mode', { openvibe_active_account: 'anon' }]]) {
    cases.push([`another tab switched to ${label}: no card is read, each says so`, async () => {
        const p = page();
        p.els['sec-profile'].classList.add('active');
        await p.ctx.loadUser();
        p.releasePageReads();
        await flush();
        Object.assign(p.store, to);
        p.show('security');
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
cases.push(['a renewed token of the same account still reads', async () => {
    const p = page();
    p.els['sec-profile'].classList.add('active');
    await p.ctx.loadUser();
    p.releasePageReads();
    await flush();
    p.store.ov_token = 'tok-A2';
    p.show('security');
    await flush();
    once(p, 'tok-A2');
    drawn(p);
}]);

(async () => {
    for (const [name, fn] of cases) {
        await fn();
        console.log('ok -', name);
    }
    console.log('security-section-on-open: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
