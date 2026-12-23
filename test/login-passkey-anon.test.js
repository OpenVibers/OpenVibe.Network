'use strict';
// The login page's passkey button wears the page's own secondary-button look, and Continue Anonymously
// hides when the return address is a page that only makes sense signed in (the machines hub, the Wallet, a Vibes Pay
// link, Saved: public/js/wallet/common.js sends a guest on those straight back to sign in).
//   ov test test/login-passkey-anon.test.js   (or: node test/login-passkey-anon.test.js)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const LOGIN = fs.readFileSync(path.join(__dirname, '..', 'public/js/login.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public/login.html'), 'utf8');

function block(from, fnName) {
    const start = LOGIN.indexOf(from);
    const fnStart = LOGIN.indexOf(`function ${fnName}(`, start);
    assert.ok(start >= 0 && fnStart > start, `${fnName} exists`);
    let depth = 0;
    for (let i = LOGIN.indexOf('{', fnStart); i < LOGIN.length; i++) {
        if (LOGIN[i] === '{') depth++;
        else if (LOGIN[i] === '}' && --depth === 0) return LOGIN.slice(start, i + 1);
    }
    throw new Error(`unbalanced ${fnName}`);
}

// The passkey button: the page's secondary look, addressable, and no kit classes the page never loads.
const at = LOGIN.indexOf('Sign in with a passkey');
assert.ok(at >= 0, 'the passkey button exists');
const passkeyBlock = LOGIN.slice(Math.max(0, at - 600), at + 100);
assert.match(passkeyBlock, /button\.className = '[^']*\banon-btn\b[^']*'/, 'the passkey button wears anon-btn');
assert.ok(!/ovk-btn/.test(passkeyBlock), 'no kit classes the login page never loads');
assert.match(passkeyBlock, /button\.id = 'passkey-btn'/, 'the passkey button has an id');
assert.ok(HTML.includes('id="anon-btn"'), 'Continue Anonymously has an id');

// The signed-in-only rule, run for real.
const sandbox = { URL, location: { origin: 'https://openvibe.network' } };
vm.createContext(sandbox);
const src = block('// Pages that only make sense signed in', 'isSignedInOnlyReturn');
const landing = block('/**\n * The page a local return really opens', 'landingPath');
const isSignedInOnlyReturn = vm.runInContext(`${landing}\n${src}\nisSignedInOnlyReturn;`, sandbox);
for (const yes of ['https://openvibe.link/machines', 'https://openvibe.link/machines#pair', 'https://openvibe.link/machines?pair=1', '/machines', '/machines?pair=1', '/machines#pair',
    '/pay/vch_01JABCDEFGHJKMNPQRSTVWXYZ0', '/pay/vch_1/', '/pay/vch_1?from=shop', '/wallet', '/wallet/', '/wallet?tab=history', '/saved', '/saved#top',
    'https://openvibe.network/pay/vch_1', 'https://openvibe.network/wallet',
    // landing-path (review of f72d41fc): judged by the page the browser really opens once dot segments are applied.
    '/x/../pay/vch_1', '/my/%2e%2e/wallet']) {
    assert.strictEqual(isSignedInOnlyReturn(yes), true, `signed-in-only: ${yes}`);
}
for (const no of ['', '/', '/login', 'https://openvibe.link/', 'https://openvibe.link/pair', 'https://openvibe.my/', 'https://evil.example/machines', '//evil.example/machines', 'javascript:alert(1)',
    '/pay', '/pay/', '/payments', '/pay/vch_1/extra', '/wallet-export', '/wallet/withdraw', '/savedsearch', '/my', '//evil.example/pay/vch_1',
    'https://evil.example/pay/vch_1', 'https://openvibe.live/wallet',
    // landing-path: these open the home page, /pay/ or /my, so a guest is not sent back to a sign-in wall.
    '/pay/..', '/pay/%2e%2e', '/pay/.%2E/', '/pay/vch_1/..', '/wallet/%2e%2e/my', '/machines/..', '/saved/./..']) {
    assert.strictEqual(isSignedInOnlyReturn(no), false, `not signed-in-only: ${no}`);
}

// init hides the button and its divider on a machines return.
// It reads the one validated target (?return=, else ?next=), the place the sign-in really goes back to.
assert.match(LOGIN, /isSignedInOnlyReturn\(safeReturnUrl\(requestedReturn\(\)\)\)/, 'init consults the rule on the validated target');
assert.match(LOGIN, /getElementById\('anon-btn'\)/, 'init hides Continue Anonymously');

console.log('login-passkey-anon.test.js: all assertions passed');
