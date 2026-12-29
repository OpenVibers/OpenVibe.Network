'use strict';
// A saved account picked on an app's sign-in (public/js/login.js selectAccount) whose token is still valid but past half
// its lifetime: the server renews it on each request it verifies (server/auth/session.js makeRequireAuth), answering
// with the fresh token in X-OV-Token and setting the page cookie to it. The account check, the deletion-status read and
// "Keep my account" are such requests. The renewal is the same person's session, so it is carried to /oauth/confirm and
// the app gets its code. A renewal answered after another account became the session, or a sign-out while the
// keep-my-account panel is open, still sends nothing to the app; so does a late check or renewal answered after a
// sign-out (a full one in another tab, or one that only cleared the cookies), including one that lands before the
// renewal's answer: the page's checks go without cookies, so that answer's Set-Cookie can neither write the page cookie
// back nor restore the httpOnly ov_sso one that /sso/check reads for other sites.
// Runs the page's own functions (and the real public/js/account-safety.js) with stand-ins for the network and the page.
//   node test/login-chooser-renewal.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');
const safety = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'account-safety.js'), 'utf8');
function block(from, fnName) {
    const start = js.indexOf(from);
    const fnStart = js.indexOf(`function ${fnName}(`, start);
    assert.ok(start >= 0 && fnStart > start, `${fnName} exists`);
    let depth = 0;
    for (let i = js.indexOf('{', fnStart); i < js.length; i++) {
        if (js[i] === '{') depth++;
        else if (js[i] === '}' && --depth === 0) return js.slice(start, i + 1);
    }
    throw new Error(`unbalanced ${fnName}`);
}
const confirmSrc = block('// ── /oauth/confirm, and the purposes step', 'confirmWithPurposes');
const chooserSrc = block('// ── Account Selection', 'continueAsAccount');

// The page's Keep / Continue buttons start the sign-in without returning its promise: let it finish.
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };
const SCHEDULED = { delete_after: '2027-02-01T00:00:00Z' };

/**
 * `renews(token, path)` → the fresh token the server signs for a request made with `token`, or null. A renewal sets the
 * session cookies (Set-Cookie: ov_token and the httpOnly ov_sso) and answers X-OV-Token; as in a browser, the cookies are
 * stored unless the request went with credentials: 'omit'. `meStatus` is the account check's status (401: the page
 * asks /api/auth/refresh, which answers with `renews` and sets the cookies the same way). `before(path)` runs as the
 * request reaches the server, `after(path)` once its answer (and Set-Cookie) arrived, before the page reads it.
 * POST /sso/sync sets the httpOnly ov_sso cookie to the page cookie the request carried when it left (before `before`
 * ran), or clears it when there was none; it never writes the page cookie. `sync` 'down' makes it answer 503 and
 * 'offline' makes it fail, writing nothing either way.
 */
function harness({ renews = () => null, deletion = null, before = () => {}, after = () => {}, meStatus = 200, isOAuth = true, sync = 'up', revoked = [] } = {}) {
    const calls = [];
    // `net.offline`: every request fails (the browser lost its connection). `revoked`: sessions the server no longer
    // takes (signed out everywhere since the check): /sso/sync clears ov_sso for them and answers signed_in: false.
    const net = { offline: false, sync };
    const listeners = {};
    const loginStatus = [];
    const prefilled = [];
    let sso = '';
    // The ov_sso_unsettled cookie mark the page sets while ov_sso may not follow the page cookie (sent with each request):
    // '' for none, 'p1' the page's, 'b:<token>' the one /sso/sync binds to the ov_sso it writes. `settledMark`: the page's
    // ov_sso_settled cookie, which makes a bound mark of that value stand for nothing. `unsettled()`: whether a mark stands.
    let mark = '';
    let settledMark = '';
    const unsettled = () => !!mark && mark !== settledMark;
    const toasts = [];
    const store = new Map();
    const els = new Map();
    let left = null;
    let wentBack = false;
    const el = (id) => {
        if (!els.has(id)) els.set(id, { id, disabled: false, textContent: '', onclick: null, focus() {}, remove() {} });
        return els.get(id);
    };
    const answer = (status, body, headers = {}) => ({
        ok: status >= 200 && status < 300, status,
        headers: { get: (k) => (Object.prototype.hasOwnProperty.call(headers, k) ? headers[k] : null) },
        json: async () => body,
    });
    const ctx = {
        console, JSON, String, Promise, URLSearchParams, Object, Error, Array, Map, TypeError, Date,
        API_BASE: 'https://openvibe.network',
        location: { origin: 'https://openvibe.network', hostname: 'openvibe.network', protocol: 'https:' },
        params: new URLSearchParams('client_id=app_1&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&scope=profile&state=s1'),
        isOAuth,
        oauthConfirmInFlight: false,
        fetch: async (url, opts = {}) => {
            const p = String(url).replace('https://openvibe.network', '');
            const method = opts.method || 'GET';
            const body = opts.body ? JSON.parse(opts.body) : null;
            const bearer = ((opts.headers && opts.headers.Authorization) || '').replace(/^Bearer /, '') || null;
            const carried = opts.credentials === 'omit' ? '' : (String(ctx.document.cookie).match(/ov_token=([^;]*)/) || [])[1] || '';
            calls.push({ method, path: p, bearer, body, credentials: opts.credentials, cookie: carried, mark: unsettled() });
            if (net.offline) throw new TypeError('Failed to fetch');
            before(p, method);
            if (p === '/sso/sync') {
                if (net.sync === 'offline') throw new TypeError('Failed to fetch');
                if (net.sync === 'down') return answer(503, { error: 'Try again' });
                const live = !!carried && !revoked.includes(carried);
                sso = live ? carried : '';
                // As the real one: its own mark beside the ov_sso it writes (and the page's settling cleared), or none.
                mark = live ? `b:${carried}` : '';
                if (live) settledMark = '';
                after(p, method);
                return answer(200, { ok: true, signed_in: live, mark: live ? `b:${carried}` : null });
            }
            // POST /api/auth/logout clears both session cookies (the page's and the httpOnly ov_sso).
            if (p === '/api/auth/logout') { ctx.document.cookie = ''; sso = ''; return answer(200, { ok: true }); }
            if (p === '/oauth/confirm') return answer(200, { redirect: `https://app.example/cb?code=for_${body.token}&state=s1` });
            if (p === '/api/auth/me' && meStatus !== 200) { after(p, method); return answer(meStatus, { error: 'Session expired' }); }
            const fresh = bearer ? renews(bearer, p, method) : null;
            const headers = {};
            if (fresh) {
                headers['X-OV-Token'] = fresh;
                if (opts.credentials !== 'omit') { ctx.document.cookie = `ov_token=${fresh}`; sso = fresh; }
            }
            after(p, method);
            if (p === '/api/auth/me') return answer(200, { user: { id: 7, username: 'ana' } }, headers);
            if (p === '/api/auth/refresh' && method === 'POST') return fresh ? answer(200, { token: fresh, user: { id: 7, username: 'ana' } }) : answer(401, {});
            if (p === '/api/v1/account/deletion' && method === 'GET') return answer(200, { deletion }, headers);
            if (p === '/api/v1/account/deletion' && method === 'DELETE') return answer(200, { ok: true }, headers);
            return answer(404, {}, headers);
        },
        document: {
            cookie: '', readyState: 'loading', addEventListener() {},
            querySelector: (sel) => (sel === '.form-panel.active' ? { id: 'panel-chooser' } : null),
            getElementById: el,
        },
        localStorage: { setItem: (k, v) => store.set(k, String(v)), getItem: (k) => (store.has(k) ? store.get(k) : null), removeItem: (k) => store.delete(k) },
        setAuthCookie: (t) => { ctx.document.cookie = `ov_token=${t}`; },
        clearAuthCookie: () => { ctx.document.cookie = ''; },
        // The real one writes a new value each time and returns it (the page settles only its own); one value is enough here.
        setSsoMarkCookie: () => { mark = 'p1'; return 'p1'; }, settleSsoMarkCookie: (v) => { settledMark = v; }, ssoMarkCookie: unsettled,
        // The real cookies, run against the real /sso/sync: test/silent-sso-stale-cookie.test.js.
        ssoMarkValue: () => mark,
        // The bound mark names the token its ov_sso is ('b:<token>' here; the real hash in test/silent-sso-stale-cookie.test.js).
        ssoMarkNamesToken: async (m, t) => !!t && m === `b:${t}`,
        saveAccount: (user, token) => {
            const list = JSON.parse(store.get('openvibe_accounts') || '[]').filter((a) => a.id !== user.id);
            const entry = { id: user.id, username: user.username, token };
            store.set('openvibe_accounts', JSON.stringify([...list, entry]));
            store.set('openvibe_active_account', String(user.id));
            return entry;
        },
        addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
        navigator: { login: { setStatus: (status) => loginStatus.push(status) } },
        forgetRegistered() {}, showAuthForm() {}, showChooser() {}, prefillAccount: (account, msg) => prefilled.push({ id: account.id, msg }), clearLocalAuthState() {}, removeAccount() {},
        rememberChoice() {}, goBack: () => { wentBack = true; }, setActivePanel() {},
        askPurposes: async () => null, askEmailAddress: async () => null,
        escapeHtml: (s) => s, toast: (m, kind) => toasts.push(`${kind}: ${m}`),
        isLoginLikeRedirect: (u) => /\/login/.test(u),
        viaFanout: (u) => u, oauthClientId: () => 'app_1',
        setTimeout: (fn) => { fn(); left = ctx.location.href || left; },
    };
    ctx.window = ctx;
    vm.createContext(ctx);
    vm.runInContext(safety, ctx);
    vm.runInContext(`${confirmSrc}\n${chooserSrc}\nthis.selectAccount = selectAccount;`, ctx);
    const saved = { id: 7, username: 'ana', token: 'tok_old' };
    store.set('openvibe_accounts', JSON.stringify([saved]));
    const switchTo = (id, token) => { store.set('ov_token', token); store.set('openvibe_active_account', String(id)); ctx.document.cookie = `ov_token=${token}`; sso = token; };
    // POST /api/auth/logout: both session cookies cleared, the stored token left.
    const logout = () => { ctx.document.cookie = ''; sso = ''; };
    const cookie = () => (String(ctx.document.cookie).match(/ov_token=([^;]*)/) || [])[1] || '';
    const confirmTokens = () => calls.filter((c) => c.path === '/oauth/confirm').map((c) => c.body.token);
    // The browser is back online: the page's 'online' listeners run.
    const online = async () => { net.offline = false; for (const fn of listeners.online || []) fn(); await settle(); };
    return { ctx, calls, toasts, store, el, saved, switchTo, logout, cookie, sso: () => sso, confirmTokens, left: () => left, wentBack: () => wentBack, pick: () => ctx.selectAccount(saved),
        net, online, loginStatus, prefilled, mark: unsettled };
}

(async () => {
    // The server renews the saved token on every request it verifies with it: the account check renews it, and from then
    // on the page holds the fresh one, so the confirm goes as it and the app gets its code.
    {
        let n = 0;
        const h = harness({ renews: (t) => (t === 'tok_old' ? `tok_r${++n}` : null) });
        await h.pick();
        assert.deepStrictEqual(h.toasts.filter((t) => t.startsWith('error')), [], `no error: ${h.toasts.join(' | ')}`);
        assert.deepStrictEqual(h.confirmTokens(), ['tok_r1'], 'confirmed with the renewed token');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=for_tok_r1&state=s1', 'the app gets its code');
        assert.strictEqual(h.store.get('ov_token'), 'tok_r1');
        assert.strictEqual(h.cookie(), 'tok_r1');
        assert.strictEqual(JSON.parse(h.store.get('openvibe_accounts'))[0].token, 'tok_r1', 'the saved account keeps the fresh token');
    }

    // The account check did not renew (the token crossed half its lifetime just after), the deletion-status read does:
    // its Set-Cookie moves the session to the fresh token, which is carried to the confirm.
    {
        const h = harness({ renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null) });
        await h.pick();
        const read = h.calls.find((c) => c.path === '/api/v1/account/deletion');
        assert.strictEqual(read.bearer, 'tok_old', 'the status is read with the saved token');
        assert.deepStrictEqual(h.toasts.filter((t) => t.startsWith('error')), [], `no error: ${h.toasts.join(' | ')}`);
        assert.deepStrictEqual(h.confirmTokens(), ['tok_fresh'], 'the confirm carries the renewal the read made');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=for_tok_fresh&state=s1');
        assert.strictEqual(h.store.get('ov_token'), 'tok_fresh');
        assert.strictEqual(h.cookie(), 'tok_fresh');
    }

    // A deletion is scheduled: "Keep my account" cancels it with the current token, that call renews the session again,
    // and the confirm goes as the newest renewal.
    {
        const h = harness({
            deletion: SCHEDULED,
            renews: (t, p, m) => (t === 'tok_old' && m === 'GET' && p === '/api/v1/account/deletion' ? 'tok_f1'
                : t === 'tok_f1' && m === 'DELETE' ? 'tok_f2' : null),
        });
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), [], 'nothing is confirmed while the keep-my-account choice is open');
        await h.el('keep-account-btn').onclick();
        await settle();
        const cancel = h.calls.find((c) => c.method === 'DELETE');
        assert.strictEqual(cancel.bearer, 'tok_f1', 'the deletion is cancelled with the renewed token');
        assert.deepStrictEqual(h.confirmTokens(), ['tok_f2'], 'and the confirm goes as the newest renewal');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=for_tok_f2&state=s1');
    }

    // The renewal arrives after another account became this browser's session (a switch in another tab while the
    // status was read): it is not taken for the session, and nothing is confirmed as either account.
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null),
            before: (p) => { if (p === '/api/v1/account/deletion') h.switchTo(10, 'tok_B'); },
        });
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), [], 'no code for the account that is no longer signed in');
        assert.strictEqual(h.left(), null);
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
        assert.strictEqual(h.store.get('ov_token'), 'tok_B', 'the other account stays the stored session');
    }

    // A switch while the keep-my-account panel is open, after a renewal: Continue sends nothing.
    {
        const h = harness({ deletion: SCHEDULED, renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null) });
        await h.pick();
        h.switchTo(10, 'tok_B');
        await h.el('keep-continue').onclick({ preventDefault() {} });
        await settle();
        assert.deepStrictEqual(h.confirmTokens(), [], 'not confirmed once another account is the session');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)));
    }

    // A sign-out while the keep-my-account panel is open (the cookie cleared), after a renewal: Continue sends nothing.
    {
        const h = harness({ deletion: SCHEDULED, renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null) });
        await h.pick();
        h.ctx.document.cookie = '';
        await h.el('keep-continue').onclick({ preventDefault() {} });
        await settle();
        assert.deepStrictEqual(h.confirmTokens(), [], 'a signed-out account is not signed back in');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)));
    }

    // A full sign-out in another tab (the sign-out fanout clears the saved accounts, ov_token and the cookie) while the
    // account check of a saved token expired within its grace is out: that check renews it, but its late answer does not
    // save the fresh token, make it active or confirm it. Before, the app got a code (main's expired token got a 401).
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_fresh' : null),
            before: (p) => {
                if (p !== '/api/auth/me') return;
                for (const k of ['ov_token', 'openvibe_accounts', 'openvibe_active_account']) h.store.delete(k);
                h.logout();
            },
        });
        h.switchTo(7, 'tok_old');
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), [], 'no code for the signed-out account');
        // The check's late renewal answer stored no cookie: before, its Set-Cookie restored the httpOnly ov_sso cookie
        // (no script can clear it), so /sso/check told every other OpenVibe site this browser was still signed in.
        assert.strictEqual(h.sso(), '', 'the SSO cookie stays cleared');
        assert.strictEqual(h.cookie(), '', 'the page cookie stays cleared');
        assert.strictEqual(h.calls.find((c) => c.path === '/api/auth/me').credentials, 'omit', 'the check goes without cookies');
        assert.strictEqual(h.left(), null);
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
        assert.strictEqual(h.store.get('ov_token'), undefined, 'the renewed token is not stored');
        assert.strictEqual(h.store.get('openvibe_accounts'), undefined, 'nor saved again');
        assert.strictEqual(h.store.get('openvibe_active_account'), undefined, 'nor made active');
        assert.ok(!h.calls.some((c) => c.path === '/api/v1/account/deletion'), 'the sign-in goes no further');
    }

    // The same with nobody signed in when the account was picked: the sign-out still removed the saved account.
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_fresh' : null),
            before: (p) => { if (p === '/api/auth/me') h.store.delete('openvibe_accounts'); },
        });
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), []);
        assert.strictEqual(h.store.get('ov_token'), undefined);
    }

    // A cookie-only sign-out (POST /api/auth/logout clears the cookies, the stored token stays) that lands after the
    // deletion-status read renewed the session: the renewal is not adopted, the cookie stays cleared, and nothing is
    // confirmed. Before, adoptRenewal wrote the cookie again and the confirm went as the fresh token.
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null),
            after: (p) => { if (p === '/api/v1/account/deletion') h.ctx.document.cookie = ''; },
        });
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), [], 'a signed-out session is not signed back in');
        assert.strictEqual(h.left(), null);
        assert.strictEqual(h.cookie(), '', 'the cleared cookie is not written again');
        assert.strictEqual(h.store.get('ov_token'), 'tok_old', 'the renewal is not stored');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // The same sign-out landing after "Keep my account" renewed the session: the renewal is refused there too.
    {
        let h = null;
        h = harness({
            deletion: SCHEDULED,
            renews: (t, p, m) => (t === 'tok_old' && m === 'DELETE' ? 'tok_fresh' : null),
            after: (p, m) => { if (m === 'DELETE') h.ctx.document.cookie = ''; },
        });
        await h.pick();
        await h.el('keep-account-btn').onclick();
        await settle();
        assert.deepStrictEqual(h.confirmTokens(), []);
        assert.strictEqual(h.cookie(), '');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // A cookie-only sign-out (POST /api/auth/logout) that lands BEFORE the account check's renewal answer, with a saved
    // token expired within its grace: in a browser that answer's Set-Cookie would write the fresh token as the page
    // cookie before the page looks, and the guard took that for this check's own renewal, so the app got a code (main's
    // expired token got a 401). The check now goes without cookies: the cookie stays cleared, nothing is confirmed.
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_fresh' : null),
            before: (p) => { if (p === '/api/auth/me') h.logout(); },
        });
        h.switchTo(7, 'tok_old');
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), [], 'a signed-out session gets no code');
        assert.strictEqual(h.left(), null);
        assert.strictEqual(h.cookie(), '', 'the cleared page cookie is not written again');
        assert.strictEqual(h.sso(), '', 'nor the SSO cookie');
        assert.strictEqual(h.store.get('ov_token'), 'tok_old', 'the renewal is not stored');
        assert.strictEqual(JSON.parse(h.store.get('openvibe_accounts'))[0].token, 'tok_old', 'nor saved');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
        assert.ok(!h.calls.some((c) => c.path === '/api/v1/account/deletion'), 'the sign-in goes no further');
    }

    // The same when the account check answers 401 and the page refreshes the token: the refresh's late answer sets the
    // session cookies just the same, and goes without cookies too.
    {
        let h = null;
        h = harness({
            meStatus: 401,
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/refresh' ? 'tok_fresh' : null),
            before: (p) => { if (p === '/api/auth/refresh') h.logout(); },
        });
        h.switchTo(7, 'tok_old');
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), []);
        assert.strictEqual(h.cookie(), '');
        assert.strictEqual(h.sso(), '');
        assert.strictEqual(h.calls.find((c) => c.path === '/api/auth/refresh').credentials, 'omit');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // A cookie-only sign-out that lands before the deletion-status read's renewal answer: adoptRenewal took a cookie
    // equal to the fresh token for that answer's own Set-Cookie and confirmed as it. Now the read goes without cookies.
    {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_fresh' : null),
            before: (p) => { if (p === '/api/v1/account/deletion') h.logout(); },
        });
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), []);
        assert.strictEqual(h.cookie(), '');
        assert.strictEqual(h.sso(), '');
        assert.strictEqual(h.calls.find((c) => c.path === '/api/v1/account/deletion').credentials, 'omit');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // And before "Keep my account"'s renewal answer.
    {
        let h = null;
        h = harness({
            deletion: SCHEDULED,
            renews: (t, p, m) => (t === 'tok_old' && m === 'DELETE' ? 'tok_fresh' : null),
            before: (p, m) => { if (m === 'DELETE') h.logout(); },
        });
        await h.pick();
        await h.el('keep-account-btn').onclick();
        await settle();
        assert.deepStrictEqual(h.confirmTokens(), []);
        assert.strictEqual(h.cookie(), '');
        assert.strictEqual(h.sso(), '');
        assert.strictEqual(h.calls.find((c) => c.method === 'DELETE').credentials, 'omit');
    }

    // The 401 → refresh path with nobody signing out still reaches the app as the refreshed token.
    {
        const h = harness({ meStatus: 401, renews: (t, p) => (t === 'tok_old' && p === '/api/auth/refresh' ? 'tok_fresh' : null) });
        h.switchTo(7, 'tok_old');
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_fresh']);
        assert.strictEqual(h.cookie(), 'tok_fresh', 'the page writes the cookie itself once the session still stands');
    }

    // No renewal at all: the saved token goes to the confirm as before.
    {
        const h = harness();
        await h.pick();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_old']);
        assert.strictEqual(h.left(), 'https://app.example/cb?code=for_tok_old&state=s1');
    }

    // Outside an app sign-in, a switch from A to a saved B that is due for renewal: the check goes without cookies, so
    // its renewal does not move the httpOnly ov_sso cookie, and the page writes only ov_token. Once the pick stands the
    // page asks POST /sso/sync, whose answer makes ov_sso the page cookie it carried (B's renewal) and writes nothing
    // else: another OpenVibe site's /sso/check sees B, not A.
    {
        const h = harness({ isOAuth: false, renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null) });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.deepStrictEqual(h.toasts.filter((t) => t.startsWith('error')), [], `no error: ${h.toasts.join(' | ')}`);
        assert.strictEqual(h.sso(), 'tok_r1', 'the SSO cookie other sites read is B\'s session now, not A\'s');
        assert.strictEqual(h.cookie(), 'tok_r1');
        assert.strictEqual(h.store.get('ov_token'), 'tok_r1');
        assert.strictEqual(h.store.get('openvibe_active_account'), '7');
        assert.strictEqual(JSON.parse(h.store.get('openvibe_accounts')).find((a) => a.id === 7).token, 'tok_r1');
        const syncs = h.calls.filter((c) => c.path === '/sso/sync');
        assert.strictEqual(syncs.length, 1);
        assert.strictEqual(syncs[0].method, 'POST');
        assert.strictEqual(syncs[0].bearer, null, 'no token goes with it: the server reads the page cookie');
        assert.strictEqual(syncs[0].cookie, 'tok_r1', 'sent once the page cookie is B\'s');
        assert.ok(!h.calls.some((c) => c.path === '/api/auth/refresh'), 'no refresh whose answer writes both cookies');
        assert.ok(h.toasts.includes('success: Switched to ana'), h.toasts.join(' | '));
        assert.ok(h.wentBack(), 'and the page goes back as B');
        assert.deepStrictEqual(h.confirmTokens(), [], 'no app is involved');
    }

    // The same switch with no renewal due on the check: B's session still reaches the SSO cookie.
    {
        const h = harness({ isOAuth: false });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), 'tok_old');
        assert.strictEqual(h.store.get('ov_token'), 'tok_old');
        assert.ok(h.wentBack());
    }

    // B's check renews, then the cookie request gets no answer (the server is down, or the browser offline): ov_sso still
    // names A. Before, the chooser still announced B and went back, and other sites' /sso/check saw A. Now the switch is
    // not announced: the page is put back as it was at the pick (A's token, A active, A's page cookie), matching ov_sso.
    for (const sync of ['down', 'offline']) {
        const h = harness({
            isOAuth: false, sync,
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null),
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.ok(!h.wentBack(), `${sync}: the page does not go back as B`);
        assert.ok(!h.toasts.some((t) => t.startsWith('success')), `${sync}: nothing announces B: ${h.toasts.join(' | ')}`);
        assert.ok(h.toasts.some((t) => /did not answer, so you are still signed in as before/.test(t)), `${sync}: ${h.toasts.join(' | ')}`);
        assert.strictEqual(h.sso(), 'tok_A', `${sync}: other sites still see A`);
        assert.strictEqual(h.cookie(), 'tok_A', `${sync}: and so does this page`);
        assert.strictEqual(h.store.get('ov_token'), 'tok_A');
        assert.strictEqual(h.store.get('openvibe_active_account'), '3');
    }

    // The cookie request's own answer can be late: a sign-out or a switch lands while it is out (the hook runs on the
    // request this page makes to move the cookies, whichever it is). `renews` lets an older page's refresh renew B.
    const lateRenews = (t, p) => (p === '/api/auth/refresh' ? `${t}_r` : null);
    const whileOut = (h, fn) => { let done = false; return (p) => { if (!done && (p === '/sso/sync' || p === '/api/auth/refresh')) { done = true; fn(h); } }; };

    // POST /api/auth/logout alone (both cookies cleared, the stored token left) while it is out. Before, the refresh's
    // late answer wrote both cookies back and the page took that for B's session: signed in again here and on every site.
    {
        let h = null;
        h = harness({ isOAuth: false, renews: lateRenews, before: (p) => hook(p) });
        const hook = whileOut(h, (x) => x.logout());
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), '', 'the SSO cookie stays cleared: other sites see the sign-out');
        assert.strictEqual(h.cookie(), '', 'and the page cookie');
        assert.ok(!h.wentBack(), 'the page does not go on as B');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
        const syncs = h.calls.filter((c) => c.path === '/sso/sync');
        assert.deepStrictEqual(syncs.map((c) => c.cookie), ['tok_old', ''], 'the late answer named B; asked again, ov_sso follows the cleared page cookie');
    }

    // A full sign-out in another tab while it is out (storage and cookies cleared): the same.
    {
        let h = null;
        h = harness({ isOAuth: false, renews: lateRenews, before: (p) => hook(p) });
        const hook = whileOut(h, (x) => {
            for (const k of ['ov_token', 'openvibe_accounts', 'openvibe_active_account']) x.store.delete(k);
            x.logout();
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), '', 'the SSO cookie is cleared');
        assert.strictEqual(h.cookie(), '', 'and the page cookie');
        assert.strictEqual(h.store.get('ov_token'), undefined, 'nothing is stored');
        assert.ok(!h.wentBack(), 'the page does not go on as B');
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // A switch to C in another tab while it is out (C's page cookie and ov_sso). Before, the late answer left ov_sso as
    // B's renewal and the page put back only C's page cookie: this page was C, every other site B. Now both are C.
    {
        let h = null;
        h = harness({ isOAuth: false, renews: lateRenews, before: (p) => hook(p) });
        const hook = whileOut(h, (x) => x.switchTo(9, 'tok_C'));
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), 'tok_C', 'other sites see C, not B');
        assert.strictEqual(h.cookie(), 'tok_C');
        assert.strictEqual(h.store.get('ov_token'), 'tok_C');
        assert.strictEqual(h.store.get('openvibe_active_account'), '9');
        assert.ok(!h.wentBack());
        assert.ok(h.toasts.some((t) => /signed out or switched account/.test(t)), h.toasts.join(' | '));
    }

    // B's session is revoked after the chooser's check (signed out everywhere on another device): POST /sso/sync clears
    // ov_sso and answers 200 with signed_in: false. Before, the chooser took any 200 for done, announced B and went back
    // while every other site saw no one signed in. Now the switch is not announced: the page is put back as at the pick
    // (A), ov_sso is asked to follow A again, and B's password is asked for.
    {
        const h = harness({ isOAuth: false, revoked: ['tok_r1'], renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null) });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.ok(!h.toasts.some((t) => t.startsWith('success')), `nothing announces B: ${h.toasts.join(' | ')}`);
        assert.ok(!h.wentBack(), 'the page does not go back as B');
        assert.deepStrictEqual(h.calls.filter((c) => c.path === '/sso/sync').map((c) => c.cookie), ['tok_r1', 'tok_A'], 'B was refused; ov_sso is asked to follow A');
        assert.strictEqual(h.sso(), 'tok_A', 'other sites see A again, as this page does');
        assert.strictEqual(h.cookie(), 'tok_A');
        assert.strictEqual(h.store.get('ov_token'), 'tok_A');
        assert.strictEqual(h.store.get('openvibe_active_account'), '3');
        assert.deepStrictEqual(h.prefilled.map((x) => x.id), [7], 'B\'s password is asked for');
        assert.ok(/has ended/.test(h.prefilled[0].msg), h.prefilled[0].msg);
        assert.strictEqual(h.store.get('ov_sso_unsettled'), undefined, 'settled');
    }

    // B's late answer lands after a sign-out and the connection drops before the correction: the second /sso/sync and
    // POST /api/auth/logout both fail, so ov_sso still names B. Before, nothing more happened: other sites' /sso/check saw
    // B and a silent sign-in could sign B back in. Now the page tells the browser it is signed out (FedCM login status),
    // remembers that ov_sso is not settled, and asks again once back online: ov_sso follows the cleared page cookie.
    {
        let h = null;
        let first = true;
        h = harness({
            isOAuth: false,
            before: (p) => { if (p === '/sso/sync' && first) h.logout(); },
            after: (p) => { if (p === '/sso/sync' && first) { first = false; h.net.offline = true; } },
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), 'tok_old', 'offline, nothing could move ov_sso off B yet');
        assert.strictEqual(h.cookie(), '', 'the page cookie stays cleared');
        assert.ok(!h.wentBack());
        assert.ok(!h.toasts.some((t) => t.startsWith('success')), h.toasts.join(' | '));
        assert.ok(h.calls.some((c) => c.path === '/api/auth/logout'), 'the logout was tried');
        assert.strictEqual(h.store.get('ov_sso_unsettled'), '1', 'the page remembers ov_sso is not settled');
        assert.deepStrictEqual(h.loginStatus, ['logged-out'], 'the browser is told this site is signed out');
        await h.online();
        assert.strictEqual(h.sso(), '', 'back online: ov_sso follows the cleared page cookie, other sites see the sign-out');
        assert.strictEqual(h.cookie(), '');
        assert.strictEqual(h.store.get('ov_sso_unsettled'), undefined, 'settled');
    }

    // The page cookie keeps moving under every answer (it never settles): both cookies are cleared rather than leave
    // ov_sso naming an account this page no longer is.
    {
        let n = 0;
        let h = null;
        h = harness({ isOAuth: false, before: (p) => { if (p === '/sso/sync') h.ctx.document.cookie = `ov_token=tok_X${++n}`; } });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), '', 'cleared (POST /api/auth/logout)');
        assert.strictEqual(h.cookie(), '');
        assert.ok(!h.wentBack());
        assert.ok(h.calls.filter((c) => c.path === '/sso/sync').length <= 4, 'a bounded number of requests');
    }

    // The sign-in page's deletion banner reads the status of the active account while it is picked, and that read
    // renews the token: before, its answer's Set-Cookie moved the page cookie, and the chooser took the moved cookie for
    // a sign-out and sent the person to the password form. The banner now reads with the Bearer alone.
    {
        let n = 0;
        let h = null;
        let banner = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? `tok_b${++n}` : null),
            before: (p) => { if (p === '/api/auth/me' && !banner) banner = h.ctx.OpenVibeDeletion.refreshBanner().catch(() => null); },
        });
        h.switchTo(7, 'tok_old');
        await h.pick();
        await banner;
        const read = h.calls.find((c) => c.path === '/api/v1/account/deletion');
        assert.strictEqual(read.credentials, 'omit', 'the banner\'s read sends no cookie, so its answer stores none');
        assert.deepStrictEqual(h.toasts.filter((t) => t.startsWith('error')), [], `no error: ${h.toasts.join(' | ')}`);
        assert.strictEqual(h.confirmTokens().length, 1, 'the app sign-in goes on as the picked account');
        assert.strictEqual(h.left(), `https://app.example/cb?code=for_${h.confirmTokens()[0]}&state=s1`);
    }

    // A sign-out while the banner's read is out, on any page: its late renewal answer wrote both cookies back (the
    // httpOnly ov_sso one included, which no script can clear), so other sites saw the browser signed in again.
    for (const full of [false, true]) {
        let h = null;
        h = harness({
            renews: (t, p) => (t === 'tok_old' && p === '/api/v1/account/deletion' ? 'tok_b' : null),
            before: (p) => {
                if (p !== '/api/v1/account/deletion') return;
                if (full) for (const k of ['ov_token', 'openvibe_accounts', 'openvibe_active_account']) h.store.delete(k);
                h.logout();
            },
        });
        h.switchTo(7, 'tok_old');
        await h.ctx.OpenVibeDeletion.refreshBanner().catch(() => null);
        assert.strictEqual(h.sso(), '', 'the SSO cookie stays cleared');
        assert.strictEqual(h.cookie(), '', 'the page cookie stays cleared');
    }

    // The ov_sso_unsettled cookie mark (review point 3): set before each /sso/sync leaves and kept while ov_sso may name an
    // account this page is not, so the server takes ov_sso for no one, even in a hidden frame or a browser without
    // Sec-Fetch-Dest, after the page that could correct it is gone. Before, only localStorage remembered it, which no
    // server request carries.
    {
        // A plain switch: marked while the request is out, settled once its answer matches the page cookie.
        const h = harness({ isOAuth: false, renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null) });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.ok(h.wentBack(), h.toasts.join(' | '));
        assert.deepStrictEqual(h.calls.filter((c) => c.path === '/sso/sync').map((c) => c.mark), [true], 'the request went out marked');
        assert.strictEqual(h.mark(), false, 'and the mark is gone once ov_sso follows the page cookie');
    }
    for (const sync of ['down', 'offline']) {
        // No answer wrote nothing, and the page deletes no mark (another answer may have left its own meanwhile, review
        // 12-28 4c763d82 point 3): its own stands until a later answer settles it, here the next try once it is back.
        const h = harness({ isOAuth: false, sync, renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null) });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.mark(), true, `${sync}: no answer, the page's mark stands`);
        h.net.sync = 'up';
        await h.online();
        assert.strictEqual(h.mark(), false, `${sync}: asked again, settled`);
    }
    {
        // B's late answer after a sign-out, then the connection drops and the tab may close: the mark stays.
        let h = null;
        let first = true;
        h = harness({
            isOAuth: false,
            before: (p) => { if (p === '/sso/sync' && first) h.logout(); },
            after: (p) => { if (p === '/sso/sync' && first) { first = false; h.net.offline = true; } },
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.strictEqual(h.sso(), 'tok_old', 'ov_sso still names B');
        assert.strictEqual(h.calls.find((c) => c.path === '/sso/sync').mark, true, 'the late request was marked before it left');
        assert.strictEqual(h.mark(), true, 'the cookie mark stands beside B\'s ov_sso: no request takes it for a session');
        await h.online();
        assert.strictEqual(h.sso(), '');
        assert.strictEqual(h.mark(), false, 'settled: the mark goes');
    }

    // Review point 5: B is refused (revoked), the page is put back as A and ov_sso is asked to follow A; a switch to C
    // lands while that request is out, and its late answer makes ov_sso A again. Before, the recovery returned with
    // ov_sso naming A and this page C. Now it asks again as the page cookie is: both are C.
    {
        let h = null;
        let n = 0;
        h = harness({
            isOAuth: false, revoked: ['tok_r1'],
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null),
            before: (p) => { if (p === '/sso/sync' && ++n === 2) h.switchTo(9, 'tok_C'); },
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.deepStrictEqual(h.calls.filter((c) => c.path === '/sso/sync').map((c) => c.cookie), ['tok_r1', 'tok_A', 'tok_C'], 'asked again as C');
        assert.strictEqual(h.sso(), 'tok_C', 'other sites see C, as this page does');
        assert.strictEqual(h.cookie(), 'tok_C');
        assert.strictEqual(h.store.get('ov_sso_unsettled'), undefined, 'settled');
        assert.strictEqual(h.mark(), false);
        assert.ok(!h.toasts.some((t) => t.startsWith('success')), h.toasts.join(' | '));
    }
    {
        // The page cookie never stops moving under the recovery: the marks stay (no ov_sso is taken for anyone).
        let h = null;
        let n = 0;
        h = harness({
            isOAuth: false, revoked: ['tok_r1'],
            renews: (t, p) => (t === 'tok_old' && p === '/api/auth/me' ? 'tok_r1' : null),
            before: (p) => { if (p === '/sso/sync' && ++n >= 2) h.ctx.document.cookie = `ov_token=tok_X${n}`; },
        });
        h.switchTo(3, 'tok_A');
        await h.pick();
        assert.ok(h.calls.filter((c) => c.path === '/sso/sync').length <= 6, 'a bounded number of requests');
        assert.strictEqual(h.mark(), true, 'the cookie mark stands');
        assert.strictEqual(h.store.get('ov_sso_unsettled'), '1');
    }

    console.log('login-chooser-renewal: a renewed saved-account session finishes the app sign-in; a switch or sign-out, early or late, still stops it');
})().catch((e) => { console.error(e); process.exit(1); });
