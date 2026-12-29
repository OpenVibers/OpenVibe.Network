'use strict';
// The Authenticator card's "Forget" for a remembered browser: one press, one request. While the request runs the
// button is disabled and says so, so a double press sends nothing more and shows no error; a failed request gives
// the button back so it can be pressed again; a late answer for a card that was redrawn changes nothing on screen.
//   node test/mfa-forget-browser.test.js (or npm test -- mfa-forget-browser)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function page() {
    const { document } = parseHTML(read('public/my.html'));
    const posts = [];   // each POST: { path, body, answer(), fail(err) }
    let state;
    const ctx = {
        document, console, Date, Number, JSON,
        isAnonSession: () => false,
        securityReadToken: () => 'tok',   // the header's account (security-section-on-open.test.js tests the check)
        isRetryableLoadError: () => false,
        showLoadFailed: () => { throw new Error('not expected'); },
        apiFetch: (p, opts) => {
            if (!opts.method) { assert.strictEqual(p, '/api/auth/mfa'); return Promise.resolve(state); }
            return new Promise((resolve, reject) => posts.push({ path: p, body: JSON.parse(opts.body), answer: () => resolve({ ok: true }), fail: reject }));
        },
    };
    vm.createContext(ctx);
    vm.runInContext(read('public/js/my/mfa.js') + '\nthis.loadMfaSettings = loadMfaSettings;', ctx);
    const card = document.getElementById('mfa-settings');
    const forgets = () => [...card.querySelectorAll('[data-devices] button')];
    return { ctx, card, posts, forgets, set: (s) => { state = s; } };
}

const tick = () => new Promise((r) => setImmediate(r));
const DEVICES = [{ id: 'dev-a', created_at: Date.UTC(2026, 11, 1) }, { id: 'dev-b', created_at: Date.UTC(2026, 11, 2) }];

(async () => {
    const p = page();
    p.set({ available: true, enabled: true, devices: DEVICES });
    await p.ctx.loadMfaSettings();
    const status = p.card.querySelector('[role="status"]');
    assert.strictEqual(p.forgets().length, 2);
    const [first, second] = p.forgets();
    assert.strictEqual(first.getAttribute('type'), 'button', 'Forget never submits a form');

    // A double press: one request, and the button waits for it.
    first.click(); first.click();
    await tick();
    assert.strictEqual(p.posts.length, 1, 'a double press sends one request');
    assert.deepStrictEqual([p.posts[0].path, p.posts[0].body], ['/api/auth/mfa/devices/revoke', { id: 'dev-a' }]);
    assert.strictEqual(first.disabled, true, 'disabled while the request runs');
    assert.strictEqual(first.getAttribute('aria-busy'), 'true');
    assert.strictEqual(first.textContent, 'Forgetting…');
    assert.strictEqual(second.disabled, false, 'the other browser can still be forgotten');

    // The answer: the row goes, no error, and no second request was waiting behind it.
    p.posts[0].answer(); await tick();
    assert.strictEqual(p.forgets().length, 1, 'the forgotten browser is gone');
    assert.strictEqual(status.textContent, 'Authenticator is enabled.', 'no error after a double press');
    first.click(); await tick();
    assert.strictEqual(p.posts.length, 1, 'a press on the removed row sends nothing');

    // A failure: the error shows and the button comes back, so a second try is one more request.
    second.click(); second.click(); await tick();
    assert.strictEqual(p.posts.length, 2);
    p.posts[1].fail(new Error('Authenticator service unavailable')); await tick();
    assert.strictEqual(status.textContent, 'Authenticator service unavailable');
    assert.strictEqual(second.disabled, false, 'pressable again after a failure');
    assert.strictEqual(second.getAttribute('aria-busy'), null);
    assert.strictEqual(second.textContent, 'Forget');
    second.click(); second.click(); await tick();
    assert.strictEqual(p.posts.length, 3, 'the retry is one request too');
    assert.strictEqual(p.posts[2].body.id, 'dev-b');

    // The card is redrawn (another change reloaded it) while that request still runs: the new card's button is
    // fresh, and the late answer for the old one leaves the new card alone.
    p.set({ available: true, enabled: true, devices: [DEVICES[1]] });
    await p.ctx.loadMfaSettings();
    const fresh = p.forgets();
    assert.strictEqual(fresh.length, 1);
    assert.strictEqual(fresh[0].disabled, false);
    p.posts[2].answer(); await tick();
    assert.strictEqual(p.forgets().length, 1, 'a late answer does not touch the redrawn card');
    assert.strictEqual(p.card.querySelector('[role="status"]').textContent, 'Authenticator is enabled.');

    console.log('mfa-forget-browser: ok');
})().catch((err) => { console.error(err); process.exit(1); });
