'use strict';
// /my → Notification Preferences, run for real in a VM (the code between "Notification preferences" and "Ways
// to sign in" in public/js/my/security.js), after the review of 6bcf1098:
//   - every switch is a named switch with its state (role="switch", aria-checked, "<Category>: <channel>"), and
//     a tap updates the state a screen reader hears, not only the colour;
//   - quick taps on one switch reach the server one after another, in order, each with the value it showed;
//   - a failed save puts back the value the server still has and says so; an older failure never undoes a
//     newer tap;
//   - the help text says what Push off does without claiming email stops too.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'security.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const start = src.indexOf('// Notification preferences');
const end = src.indexOf('// ── Ways to sign in');
assert.ok(start > 0 && end > start, 'the preferences code is where this test looks');

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };

function makeContext() {
    const calls = [];
    const toasts = [];
    let gridHtml = '';
    const grid = { querySelectorAll: () => [], insertAdjacentHTML: (_where, h) => { gridHtml += h; } };
    const ctx = {
        console, Promise, JSON, Map, Number, setTimeout,
        isAnonSession: () => false,
        toast: (msg, kind) => toasts.push({ msg, kind }),
        document: { getElementById: (id) => (id === 'notif-prefs' ? grid : null) },
        apiFetch: (url, opts) => new Promise((resolve, reject) => {
            if (!opts) { resolve(ctx.prefsAnswer); return; }
            calls.push({ url, body: JSON.parse(opts.body), resolve, reject });
        }),
        prefsAnswer: { preferences: [] },
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(start, end), ctx);
    return { ctx, calls, toasts, html: () => gridHtml };
}

function fakeButton(cat, field, on) {
    const classes = new Set(['toggle', 'pref-row', on ? 'on' : 'off']);
    const attrs = { 'aria-checked': on ? 'true' : 'false' };
    return {
        dataset: { cat, field },
        classList: {
            contains: (c) => classes.has(c),
            toggle: (c, force) => { const want = force === undefined ? !classes.has(c) : !!force; if (want) classes.add(c); else classes.delete(c); return want; },
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => attrs[k],
        shows: () => ({ on: classes.has('on'), off: classes.has('off'), checked: attrs['aria-checked'] }),
    };
}

(async () => {
    // ── 1. The rendered switches name themselves and carry their state ─────────────────────────────
    {
        const t = makeContext();
        // Values as the database may hand them back: numbers or numeric strings.
        t.ctx.prefsAnswer = { preferences: [{ category: 'social', enabled: 1, sound: '0', toasts: 1, email: '0', push: 0, digest: 'off' }] };
        await t.ctx.loadNotifPrefs();
        const out = t.html();
        const buttons = out.match(/<button[^>]*>/g) || [];
        assert.strictEqual(buttons.length, 10 * 5, 'five switches for each of the ten categories');
        for (const b of buttons) {
            assert.ok(/role="switch"/.test(b), `a switch: ${b}`);
            assert.ok(/type="button"/.test(b), `never a submit: ${b}`);
            assert.ok(/aria-checked="(true|false)"/.test(b), `its state: ${b}`);
            assert.ok(/aria-label="[^"]+: (enabled|sound|push|toast|email)"/.test(b), `its name: ${b}`);
            const checked = /aria-checked="true"/.test(b);
            assert.strictEqual(/class="[^"]* on"/.test(b), checked, `colour and state agree: ${b}`);
        }
        const sw = (cat, field) => buttons.find((b) => b.includes(`data-cat="${cat}"`) && b.includes(`data-field="${field}"`));
        assert.ok(/aria-checked="false"/.test(sw('social', 'push')), 'Social push off reads as off');
        assert.ok(/aria-checked="false"/.test(sw('social', 'email')), 'email "0" reads as off');
        assert.ok(/aria-checked="false"/.test(sw('social', 'sound')), 'sound "0" reads as off');
        assert.ok(/aria-checked="true"/.test(sw('chat', 'push')), 'no choice: push on');
        assert.ok(/aria-checked="true"/.test(sw('stream', 'email')), 'go-live email on by default');
        assert.ok(/aria-label="Social: push"/.test(sw('social', 'push')));
    }

    // ── 2. Quick taps go out one after another, in order ─────────────────────────────────────────
    {
        const t = makeContext();
        const btn = fakeButton('social', 'push', true);
        t.ctx.togglePref(btn);
        assert.deepStrictEqual(btn.shows(), { on: false, off: true, checked: 'false' }, 'a tap shows off at once, for the eye and the ear');
        t.ctx.togglePref(btn);
        assert.deepStrictEqual(btn.shows(), { on: true, off: false, checked: 'true' });
        await flush();
        assert.strictEqual(t.calls.length, 1, 'the second save waits for the first');
        assert.deepStrictEqual(t.calls[0].body, { category: 'social', push: false });
        t.calls[0].resolve({ ok: true });
        await flush();
        assert.strictEqual(t.calls.length, 2, 'then the second goes');
        assert.deepStrictEqual(t.calls[1].body, { category: 'social', push: true });
        t.calls[1].resolve({ ok: true });
        await flush();
        assert.deepStrictEqual(btn.shows(), { on: true, off: false, checked: 'true' }, 'the switch shows what the server kept');
        assert.strictEqual(t.toasts.length, 0);
    }

    // ── 3. A failed save puts back what the server has, and says so ──────────────────────────────
    {
        const t = makeContext();
        const btn = fakeButton('chat', 'email', false);
        t.ctx.togglePref(btn);
        await flush();
        t.calls[0].reject(new Error('Offline'));
        await flush();
        assert.deepStrictEqual(btn.shows(), { on: false, off: true, checked: 'false' }, 'back to off, aria-checked too');
        assert.strictEqual(t.toasts.length, 1);
        assert.strictEqual(t.toasts[0].kind, 'error');
        assert.ok(/Not saved/.test(t.toasts[0].msg), 'the failure is said, not silent');

        // An older failure never undoes a newer tap.
        const b2 = fakeButton('game', 'push', true);
        t.ctx.togglePref(b2);   // off
        t.ctx.togglePref(b2);   // on again
        await flush();
        t.calls[1].reject(new Error('Offline'));
        await flush();
        assert.deepStrictEqual(b2.shows(), { on: true, off: false, checked: 'true' }, 'the newer tap stays shown');
        assert.deepStrictEqual(t.calls[2].body, { category: 'game', push: true }, 'and is sent');
        t.calls[2].resolve({ ok: true });
        await flush();
        assert.deepStrictEqual(b2.shows(), { on: true, off: false, checked: 'true' });
    }

    // ── 4. The help text says what each switch does ────────────────────────────────────────────────
    assert.ok(!html.includes('Off keeps it in the bell only'), 'the old line said Push off kept a notice to the bell, though email still goes');
    const help = (html.match(/<p[^>]*id="notif-prefs-help"[^>]*>([\s\S]*?)<\/p>/) || [])[1] || '';
    assert.ok(help, 'the preferences help text');
    assert.ok(!/bell only/i.test(help), 'Push off does not claim the notice stays in the bell only (email may still go)');
    assert.ok(/Email keeps its own switch/.test(help), 'says email is its own choice');
    assert.ok(/never a Push or Email switch you turned off/.test(help), 'urgent notices respect a switch turned off');
    assert.ok(/Urgent notices about your account still come through, except on a Push or Email switch you turned off\./.test(html),
        'the quiet-hours card says the same');

    console.log('my notification preferences UI: ok');
})().catch((err) => { console.error(err); process.exit(1); });
