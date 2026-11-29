'use strict';
// Passkey states in plain words (plan §Y.1 A11; 11-29: a cancelled passkey on the sign-in page showed nothing, its
// text went into a hidden message box, and the Security page printed the browser's own "The operation either timed
// out or was not allowed. See: https://www.w3.org/…"). networkPasskeys.explain runs for real here.
//   ov test test/passkey-states.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const ctx = { window: {} };
vm.createContext(ctx);
vm.runInContext(read('public/js/passkeys.js'), ctx);
const { explain } = ctx.window.networkPasskeys;
const err = (name, extra = {}) => Object.assign(new Error(extra.message || 'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sec-assertion-privacy.'), { name }, extra);

// Cancelled, timed out, or no passkey here: one sentence that says what to do, never the browser's text.
const cancelled = explain(err('NotAllowedError', { code: 'ERROR_PASSTHROUGH_SEE_CAUSE_PROPERTY' }), 'login');
assert.match(cancelled, /No passkey was used/);
assert.match(cancelled, /password/);
assert.ok(!/w3\.org|operation/i.test(cancelled));
assert.match(explain(err('NotAllowedError'), 'register'), /No passkey was made/);
// The page's own cancel (the autofill offer giving way to the button) says nothing.
assert.strictEqual(explain(err('AbortError', { code: 'ERROR_CEREMONY_ABORTED', message: 'Authentication ceremony was sent an abort signal' })), null);
assert.match(explain(err('InvalidStateError', { code: 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED' }), 'register'), /already has a passkey/);
assert.match(explain(err('SecurityError', { code: 'ERROR_INVALID_DOMAIN' })), /openvibe\.network only/);
assert.match(explain(err('NotSupportedError')), /phone or a security key/);
// The server's answers.
assert.match(explain(Object.assign(new Error('Passkey or authentication state invalid'), { status: 401 }), 'login'), /not linked to an account here/);
assert.match(explain(Object.assign(new Error('Passkey or authentication state invalid'), { status: 401 }), 'reauth'), /not accepted/);
assert.match(explain(Object.assign(new Error('Passkey service unavailable'), { status: 503 })), /unavailable for a moment/);
assert.match(explain(new TypeError('Failed to fetch')), /could not be reached/);
// A server sentence that already speaks plainly (a wrong password on the Security page) is kept.
assert.strictEqual(explain(Object.assign(new Error('Current password is incorrect'), { status: 403 }), 'register'), 'Current password is incorrect');

// The sign-in page shows it where messages show (a visible message, not a hidden box), and waits visibly.
const login = read('public/js/login.js');
const fn = login.slice(login.indexOf('async function signInWithPasskey('), login.indexOf('if (window.PublicKeyCredential) {'));
assert.match(fn, /showMsg\('login-msg', text, 'error'\)/);
assert.ok(!/getElementById\('login-msg'\)\.textContent/.test(fn), 'no write into the hidden box');
assert.match(fn, /Waiting for your passkey/);
assert.match(fn, /aria-busy/);
// The Security page too.
const my = read('public/js/my/passkeys.js');
assert.ok(!/status\.textContent = err\.message/.test(my), 'no raw browser text on the Security page');
assert.match(my, /networkPasskeys\.explain\(err, purpose\)/);
console.log('passkey-states: plain words for every outcome');
