'use strict';
// Creating an account from an app's sign-in (public/js/login.js handleRegister) finishes the way a sign-in does: when
// the app asks permission (consent:<purpose>), /oauth/confirm answers { consent } first, the person answers on this
// page, and the confirm is sent again with that answer and returns the app's redirect. A second press of Create
// Account after a failed confirm continues as the account just made, without registering it again, but only while that
// account is still this browser's session: after a sign-out or a switch to another account the retry registers again
// (and the server says the name is taken) instead of confirming with the kept token. A connection that drops after the
// person answered the permissions (or after the 200 headers), or an answer without a redirect, brings the registration
// form back, with the error on it. A sign-out or a switch while the permissions panel is open sends nothing as the old
// account.
// Runs the page's own functions with stand-ins for the network and the page.
//   node test/login-register-app-permissions.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');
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
const registerSrc = block('// ── Register Handler', 'handleRegister');

const CONSENT = { consent: { ask: [{ purpose: 'ai_training', text: 'Use my posts to train' }], granted: [] } };
const ANSWER = { shown: ['ai_training'], allow: [], adult: false, text_version: 1 };
// A 200 whose body never arrives: the connection dropped after the headers, so reading the JSON fails.
const DROPPED = Symbol('dropped body');

function harness({ confirm, onAsk }) {
    const calls = [];
    const msgs = [];
    const asked = [];
    const panels = [];
    const store = new Map();
    let left = null;
    const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body === DROPPED) throw new TypeError('network error'); return body; } });
    const ctx = {
        console, JSON, String, Promise, URLSearchParams, Object, Error,
        API_BASE: 'https://openvibe.network',
        params: new URLSearchParams('client_id=app_1&redirect_uri=https%3A%2F%2Fapp.example%2Fcb&scope=profile%20consent%3Aai_training&state=s1'),
        isOAuth: true,
        registrationPolicy: {},
        usernameInput: { problem: () => '' },
        oauthConfirmInFlight: false,
        clientName: 'App',
        fetch: async (url, opts = {}) => {
            const body = opts.body ? JSON.parse(opts.body) : null;
            calls.push([String(url).replace('https://openvibe.network', ''), body]);
            if (/\/api\/auth\/register$/.test(url)) {
                if (calls.filter((c) => c[0] === '/api/auth/register').length > 1) return json(409, { error: 'That username is taken' });
                return json(201, { token: 'tok_new', user: { id: 9, username: body.username } });
            }
            if (/\/oauth\/confirm$/.test(url)) {
                const out = confirm(body, calls);
                if (out instanceof Error) throw out;
                return json(...out);
            }
            return json(404, {});
        },
        // The permissions panel: shown, and (onAsk) whatever happens in the browser while it is open, then Continue.
        askPurposes: async (step) => { asked.push(step); panels.push('panel-purposes'); if (onAsk) onAsk(); return ANSWER; },
        askEmailAddress: async () => null,
        setActivePanel: (id) => panels.push(id),
        document: {
            cookie: '',
            querySelector: (sel) => (sel === '.form-panel.active' ? { id: panels.length ? panels[panels.length - 1] : 'panel-register' } : null),
            getElementById: () => ({ classList: { add() {}, remove() {} }, textContent: '', innerHTML: '' }),
        },
        FormData: class { constructor(f) { this.f = f; } get(k) { return this.f[k]; } },
        localStorage: { setItem: (k, v) => store.set(k, String(v)), getItem: (k) => (store.has(k) ? store.get(k) : null), removeItem: (k) => store.delete(k) },
        // The page's own cookie and saved-account writes, on this test's memory (one cookie: ov_token).
        setAuthCookie: (t) => { ctx.document.cookie = `ov_token=${t}`; },
        saveAccount: (user) => store.set('openvibe_active_account', String(user.id)),
        clearLocalAuthState() {}, ripple() {}, toast() {},
        showMsg: (id, text) => msgs.push([id, text].join(': ')),
        isLoginLikeRedirect: (u) => /\/login/.test(u),
        viaFanout: (u) => u, oauthClientId: () => 'app_1', getReturnUrl: () => '/',
        window: { location: { href: '' } },
        setTimeout: (fn) => { fn(); left = ctx.window.location.href; },
    };
    vm.createContext(ctx);
    vm.runInContext(`${confirmSrc}\n${registerSrc}\nthis.handleRegister = handleRegister; this.confirmWithPurposes = confirmWithPurposes;`, ctx);
    const press = (f = { username: 'newbie', password: 'pw-long-enough', password_confirm: 'pw-long-enough' }) =>
        ctx.handleRegister({ preventDefault() {}, target: f });
    // Another account becomes this browser's session (a switch here or in another tab), or a sign-out clears it.
    const switchTo = (id, token) => { store.set('ov_token', token); store.set('openvibe_active_account', String(id)); ctx.document.cookie = `ov_token=${token}`; };
    const signOut = () => { ctx.document.cookie = ''; };
    const confirmTokens = () => calls.filter((c) => c[0] === '/oauth/confirm').map((c) => c[1].token);
    return { ctx, calls, msgs, asked, panels, store, press, switchTo, signOut, confirmTokens, left: () => left };
}

(async () => {
    // The app asks permission: the person answers, the confirm carries the answer, and the app's redirect is followed.
    {
        const h = harness({ confirm: (body) => (body.consent ? [200, { redirect: 'https://app.example/cb?code=c1&state=s1' }] : [200, CONSENT]) });
        await h.press();
        assert.deepStrictEqual(h.msgs, [], `no error after the account is made: ${h.msgs.join(' | ')}`);
        assert.strictEqual(h.asked.length, 1, 'the permission step is shown');
        assert.deepStrictEqual(h.asked[0], CONSENT.consent);
        const confirms = h.calls.filter((c) => c[0] === '/oauth/confirm');
        assert.strictEqual(confirms.length, 2, 'asked, then answered');
        assert.strictEqual(confirms[0][1].token, 'tok_new', 'confirmed as the new account');
        assert.deepStrictEqual(confirms[1][1].consent, ANSWER, 'the second confirm carries the person\'s answer');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=c1&state=s1', 'back to the app');
    }

    // The confirm fails, and the person corrects the email (or picks another password) before pressing again: the
    // account was made with the first ones, so the page says so instead of going on as it with the typo'd address.
    {
        let n = 0;
        const h = harness({ confirm: () => (++n === 1 ? [500, { error: 'server_error', error_description: 'Try again' }] : [200, { redirect: 'https://app.example/cb?code=c4' }]) });
        const first = { username: 'newbie', email: 'typo@exmaple.com', password: 'pw-long-enough', password_confirm: 'pw-long-enough' };
        await h.press(first);
        await h.press({ ...first, email: 'me@mail.openvibe.network' });
        assert.strictEqual(h.left(), null, 'a corrected email does not go on as the account made with the typo');
        assert.match(h.msgs[h.msgs.length - 1], /@newbie was made a moment ago with the email and password you typed first/);
        await h.press({ ...first, password: 'another-password', password_confirm: 'another-password' });
        assert.strictEqual(h.left(), null, 'nor does another password');
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'the kept token is not confirmed for changed details');
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 1, 'and nothing is registered again');
        // The first details again: it continues as the account just made.
        await h.press(first);
        assert.strictEqual(h.left(), 'https://app.example/cb?code=c4');
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 1);
    }

    // The confirm fails once after the account exists: pressing again continues as it, not "username taken".
    {
        let n = 0;
        const h = harness({ confirm: () => (++n === 1 ? [500, { error: 'server_error', error_description: 'Try again' }] : [200, { redirect: 'https://app.example/cb?code=c2' }]) });
        await h.press();
        assert.deepStrictEqual(h.msgs, ['register-msg: Try again']);
        await h.press();
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 1, 'the account is made once');
        assert.deepStrictEqual(h.msgs, ['register-msg: Try again'], 'no "username is taken" on the second press');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=c2');
        // A different username is a new account.
        await h.press({ username: 'other', password: 'pw-long-enough', password_confirm: 'pw-long-enough' });
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 2);
    }

    // A refused session drops the kept account: the next press registers (and the server decides).
    {
        const h = harness({ confirm: () => [401, { error: 'invalid_token' }] });
        await h.press();
        assert.match(h.msgs[0], /sign in again/);
        await h.press();
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 2, 'not continued with a refused token');
    }

    // The confirm failed, then another account became the session: the retry is not continued as the kept account, so
    // its token never reaches /oauth/confirm (which would set its session cookie again).
    {
        const h = harness({ confirm: () => [500, { error: 'server_error', error_description: 'Try again' }] });
        await h.press();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new']);
        h.switchTo(10, 'tok_B');
        await h.press();
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 2, 'the retry asks the server again');
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'the kept token is not confirmed once another account is active');
        assert.strictEqual(h.msgs[h.msgs.length - 1], 'register-msg: That username is taken');
        // Back to the first account later: still not continued, the kept one was dropped.
        h.switchTo(9, 'tok_new');
        await h.press();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'a dropped retry stays dropped');
    }

    // The confirm failed, then a sign-out cleared the session cookie (POST /api/auth/logout): the retry registers again.
    {
        const h = harness({ confirm: () => [500, { error: 'server_error', error_description: 'Try again' }] });
        await h.press();
        h.signOut();
        await h.press();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'a signed-out account is not signed back in by a retry');
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 2);
    }

    // The connection drops after the person answered the permissions: the registration form comes back with the error,
    // and pressing again finishes as the account just made.
    {
        let n = 0;
        const h = harness({ confirm: (body) => {
            n++;
            if (n === 1) return [200, CONSENT];
            if (n === 2) return new TypeError('Failed to fetch');
            return body.consent ? [200, { redirect: 'https://app.example/cb?code=c3' }] : [200, CONSENT];
        } });
        await h.press();
        assert.deepStrictEqual(h.msgs, ['register-msg: Failed to fetch'], 'the error is shown');
        assert.strictEqual(h.panels[h.panels.length - 1], 'panel-register', 'on the registration form, not the spent permissions panel');
        assert.strictEqual(h.ctx.oauthConfirmInFlight, false, 'the page takes a new press');
        await h.press();
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 1, 'the account is made once');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=c3', 'and the retry reaches the app');
    }

    // Another account becomes this browser's session while the permissions panel is open (a switch in another tab):
    // Continue does not post the answer with the new account's token, so the app gets no code for it and its session
    // cookies are not set again. The registration form comes back with the reason.
    {
        let h = null;
        h = harness({ confirm: (body) => (body.consent ? [200, { redirect: 'https://app.example/cb?code=bad' }] : [200, CONSENT]), onAsk: () => h.switchTo(10, 'tok_B') });
        await h.press();
        assert.strictEqual(h.asked.length, 1, 'the permissions were asked');
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'the answer is not posted as the account that is no longer signed in');
        assert.strictEqual(h.left(), null, 'nothing reaches the app');
        assert.match(h.msgs[h.msgs.length - 1], /^register-msg: You signed out or switched account while this was open/);
        assert.strictEqual(h.panels[h.panels.length - 1], 'panel-register', 'back on the registration form, where the message is');
        assert.strictEqual(h.ctx.oauthConfirmInFlight, false);
        // A retry does not continue as the kept account either: another one is the session now.
        await h.press();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new']);
    }

    // A sign-out while the permissions panel is open (POST /api/auth/logout clears the cookie, the token stays valid):
    // Continue does not sign the account back in through /oauth/confirm.
    {
        let h = null;
        h = harness({ confirm: (body) => (body.consent ? [200, { redirect: 'https://app.example/cb?code=bad' }] : [200, CONSENT]), onAsk: () => h.signOut() });
        await h.press();
        assert.deepStrictEqual(h.confirmTokens(), ['tok_new'], 'a signed-out account is not confirmed after the panel');
        assert.strictEqual(h.left(), null);
        assert.match(h.msgs[h.msgs.length - 1], /signed out or switched account/);
    }

    // The same check on a sign-in (password, passkey or saved account all call confirmWithPurposes with their token).
    {
        let h = null;
        h = harness({ confirm: (body) => (body.consent ? [200, { redirect: 'https://app.example/cb?code=bad' }] : [200, CONSENT]), onAsk: () => h.switchTo(10, 'tok_B') });
        h.switchTo(7, 'tok_A');
        await assert.rejects(h.ctx.confirmWithPurposes('tok_A'), /signed out or switched account/);
        assert.deepStrictEqual(h.confirmTokens(), ['tok_A'], 'asked once, the answer not posted as A once B is the session');
        // Unchanged session: the answer goes as A.
        const k = harness({ confirm: (body) => (body.consent ? [200, { redirect: 'https://app.example/cb?code=a1' }] : [200, CONSENT]) });
        k.switchTo(7, 'tok_A');
        const out = await k.ctx.confirmWithPurposes('tok_A');
        assert.strictEqual(out.data.redirect, 'https://app.example/cb?code=a1');
        assert.deepStrictEqual(k.confirmTokens(), ['tok_A', 'tok_A']);
    }

    // The connection drops after the 200 headers of the answered confirm: the JSON read error is said, on the
    // registration form, instead of an empty success turning into "Invalid redirect" on the hidden permissions panel.
    {
        let n = 0;
        const h = harness({ confirm: (body) => {
            n++;
            if (n === 2) return [200, DROPPED];
            return body.consent ? [200, { redirect: 'https://app.example/cb?code=c5' }] : [200, CONSENT];
        } });
        await h.press();
        assert.deepStrictEqual(h.msgs, ['register-msg: The connection dropped before the answer arrived. Please try again.']);
        assert.strictEqual(h.panels[h.panels.length - 1], 'panel-register', 'the form with the message is the one shown');
        assert.strictEqual(h.left(), null);
        await h.press();
        assert.strictEqual(h.calls.filter((c) => c[0] === '/api/auth/register').length, 1, 'the account is made once');
        assert.strictEqual(h.left(), 'https://app.example/cb?code=c5', 'and the retry reaches the app');
    }

    // The answered confirm returns 200 without a redirect: the error is shown on the registration form, not on the
    // hidden one behind the permissions panel.
    {
        const h = harness({ confirm: (body) => (body.consent ? [200, {}] : [200, CONSENT]) });
        await h.press();
        assert.deepStrictEqual(h.msgs, ['register-msg: Invalid redirect target returned by OAuth server']);
        assert.strictEqual(h.panels[h.panels.length - 1], 'panel-register', 'the form with the message is the one shown');
    }

    console.log('login-register-app-permissions: a new account answers the app\'s permission step and returns to the app');
})().catch((e) => { console.error(e); process.exit(1); });
