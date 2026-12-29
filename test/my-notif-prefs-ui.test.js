'use strict';
// /my → Notification Preferences, run for real in a VM (the code between "Notification preferences" and "Ways
// to sign in" in public/js/my/security.js), after the review of 6bcf1098:
//   - every switch is a named switch with its state (role="switch", aria-checked, "<Category>: <channel>"), and
//     a tap updates the state a screen reader hears, not only the colour;
//   - quick taps on one switch reach the server one after another, in order, each with the value it showed;
//   - a failed save puts back the value the server still has and says so; an older failure never undoes a
//     newer tap;
//   - the help text says what Push off does without claiming email stops too.
// and after the review of acf0b9b2 (lost response, read-back, remount and order):
//   - a save whose answer is lost or refused is read back: the switch shows what the server holds now, "Not
//     saved" only when the server truly kept the other value, and "not confirmed" (marked) when it can't be read;
//   - the outcome lands on the switch on the page now, after a fresh render replaced the one tapped;
//   - a fresh render while a save is on its way shows the tap, marked as saving, never the older value;
//   - an older read never paints over a newer render or over a save that settled after it began.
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
    const gets = [];
    const toasts = [];
    let gridHtml = '';
    let rows = [];   // the switches on the page now, parsed from what was rendered
    const grid = {
        querySelectorAll: (sel) => (sel === '.pref-row' ? rows.map((r) => ({ remove: () => { rows = rows.filter((x) => x !== r); } })) : []),
        querySelector: (sel) => {
            const m = sel.match(/\[data-cat="([^"]+)"\]\[data-field="([^"]+)"\]/);
            return (m && rows.find((r) => r.dataset.cat === m[1] && r.dataset.field === m[2])) || null;
        },
        insertAdjacentHTML: (_where, h) => { gridHtml += h; for (const tag of h.match(/<button[^>]*>/g) || []) rows.push(buttonFromHtml(tag)); },
    };
    const ctx = {
        console, Promise, JSON, Map, Number, setTimeout,
        isAnonSession: () => false,
        // The page's account (the header's) is the active one: these saves go with its token.
        myPageAccount: { active: '1', token: 'tokA', userId: '1' },
        localStorage: { getItem: (k) => (k === 'openvibe_active_account' ? '1' : null) },
        getAuthToken: () => 'tokA',
        toast: (msg, kind) => toasts.push({ msg, kind }),
        document: { getElementById: (id) => (id === 'notif-prefs' ? grid : null) },
        apiFetch: (url, opts) => new Promise((resolve, reject) => {
            if (opts && opts.method && opts.token !== 'tokA') { reject(new Error('saved with another account\'s token')); return; }
            if (!opts || !opts.method) {
                if (ctx.holdGets) { gets.push({ url, resolve, reject }); return; }
                if (ctx.prefsAnswer instanceof Error) reject(ctx.prefsAnswer);
                else resolve(JSON.parse(JSON.stringify(ctx.prefsAnswer)));
                return;
            }
            calls.push({ url, body: JSON.parse(opts.body), resolve, reject });
        }),
        prefsAnswer: { preferences: [] },
        holdGets: false,
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(start, end), ctx);
    const live = (cat, field) => grid.querySelector(`.toggle[data-cat="${cat}"][data-field="${field}"]`);
    return { ctx, calls, gets, toasts, html: () => gridHtml, live };
}

function fakeButton(cat, field, on, extra = {}) {
    const classes = new Set(['toggle', 'pref-row', on ? 'on' : 'off']);
    const attrs = { 'aria-checked': on ? 'true' : 'false', ...extra };
    return {
        dataset: { cat, field },
        classList: {
            contains: (c) => classes.has(c),
            toggle: (c, force) => { const want = force === undefined ? !classes.has(c) : !!force; if (want) classes.add(c); else classes.delete(c); return want; },
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => attrs[k],
        removeAttribute: (k) => { delete attrs[k]; },
        shows: () => ({ on: classes.has('on'), off: classes.has('off'), checked: attrs['aria-checked'] }),
        state: () => attrs['data-state'] || '',
    };
}

function buttonFromHtml(tag) {
    const attr = (n) => (tag.match(new RegExp(`${n}="([^"]*)"`)) || [])[1];
    const extra = {};
    if (attr('data-state')) extra['data-state'] = attr('data-state');
    return fakeButton(attr('data-cat'), attr('data-field'), /class="[^"]* on"/.test(tag), extra);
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

    // ── 5. Lost answer, read-back, remount and order (review of acf0b9b2) ───────────────────────────
    // 5a. The answer is lost but the server kept the tap; meanwhile the section is opened again.
    {
        const t = makeContext();
        await t.ctx.loadNotifPrefs();
        const tapped = t.live('social', 'push');
        assert.deepStrictEqual(tapped.shows(), { on: true, off: false, checked: 'true' }, 'no choice: push on');
        t.ctx.togglePref(tapped);                         // off
        assert.strictEqual(tapped.state(), 'pending', 'the tap is marked as saving until the server answers');
        await t.ctx.loadNotifPrefs();                     // fresh render: the server has not written it yet
        const now = t.live('social', 'push');
        assert.notStrictEqual(now, tapped, 'the render replaced the switch');
        assert.deepStrictEqual(now.shows(), { on: false, off: true, checked: 'false' }, 'a fresh render shows the tap still on its way, not the older value');
        assert.strictEqual(now.state(), 'pending');
        await flush();
        t.ctx.prefsAnswer = { preferences: [{ category: 'social', enabled: 1, sound: 1, toasts: 1, email: null, push: 0, digest: null }] };
        t.calls[0].reject(Object.assign(new Error('Network error — check your connection'), { network: true }));
        await flush();
        assert.deepStrictEqual(now.shows(), { on: false, off: true, checked: 'false' }, 'read back: the server kept off, and the switch on the page says so');
        assert.strictEqual(now.state(), '', 'confirmed, no longer marked');
        assert.strictEqual(t.toasts.length, 0, 'never "Not saved" for a save the server kept');
    }

    // 5b. Refused after another tab changed it and the section was opened again: the current value comes back.
    {
        const t = makeContext();
        t.ctx.prefsAnswer = { preferences: [{ category: 'game', enabled: 1, sound: 1, toasts: 1, email: null, push: null, digest: null }] };
        await t.ctx.loadNotifPrefs();
        t.ctx.togglePref(t.live('game', 'sound'));          // off, saved
        await flush();
        t.calls[0].resolve({ ok: true });
        await flush();
        assert.deepStrictEqual(t.live('game', 'sound').shows(), { on: false, off: true, checked: 'false' });
        // Another tab turned it back on (the server holds sound 1 again), then the section is opened again.
        await t.ctx.loadNotifPrefs();
        const now = t.live('game', 'sound');
        assert.deepStrictEqual(now.shows(), { on: true, off: false, checked: 'true' }, 'the fresh render shows the current value');
        t.ctx.togglePref(now);                               // off again
        await flush();
        const refusal = new Error('Too many changes, try again in a minute'); refusal.status = 429;
        t.calls[1].reject(refusal);
        await flush();
        assert.deepStrictEqual(now.shows(), { on: true, off: false, checked: 'true' }, 'refused: back to what the server holds now (on), not the older saved off');
        assert.strictEqual(now.state(), '');
        assert.strictEqual(t.toasts.length, 1);
        assert.strictEqual(t.toasts[0].msg, 'Not saved: Too many changes, try again in a minute');
    }

    // 5c. The answer is lost and the read-back fails too: not known, and said so, never "Not saved".
    {
        const t = makeContext();
        await t.ctx.loadNotifPrefs();
        t.ctx.togglePref(t.live('chat', 'email'));          // on
        await flush();
        t.ctx.prefsAnswer = new Error('Network error — check your connection');
        t.calls[0].reject(new Error('Request timed out — check your connection'));
        await flush();
        const now = t.live('chat', 'email');
        assert.deepStrictEqual(now.shows(), { on: true, off: false, checked: 'true' }, 'still shows the tap');
        assert.strictEqual(now.state(), 'unknown', 'marked as not confirmed');
        assert.strictEqual(t.toasts.length, 1);
        assert.ok(/^Not confirmed/.test(t.toasts[0].msg), `says it is not known: ${t.toasts[0].msg}`);
        assert.ok(!/Not saved/.test(t.toasts[0].msg));
        // A later render that began before it settled keeps the mark; one after reads the server and clears it.
        t.ctx.prefsAnswer = { preferences: [{ category: 'chat', enabled: 1, sound: 1, toasts: 1, email: 1, push: null, digest: null }] };
        await t.ctx.loadNotifPrefs();
        assert.deepStrictEqual(t.live('chat', 'email').shows(), { on: true, off: false, checked: 'true' });
        assert.strictEqual(t.live('chat', 'email').state(), '', 'a fresh read is the server word');
    }

    // 5d. Order: an older read answering last never paints over a newer render, nor over a save that settled after it began.
    {
        const t = makeContext();
        t.ctx.holdGets = true;
        const pushOn = { preferences: [{ category: 'social', enabled: 1, sound: 1, toasts: 1, email: null, push: 1, digest: null }] };
        const pushOff = { preferences: [{ category: 'social', enabled: 1, sound: 1, toasts: 1, email: null, push: 0, digest: null }] };
        const older = t.ctx.loadNotifPrefs();
        const newer = t.ctx.loadNotifPrefs();
        t.gets[1].resolve(pushOff);
        await newer;
        t.gets[0].resolve(pushOn);
        await older;
        assert.deepStrictEqual(t.live('social', 'push').shows(), { on: false, off: true, checked: 'false' }, 'the newer render stands');

        t.ctx.togglePref(t.live('social', 'push'));          // on
        await flush();
        const during = t.ctx.loadNotifPrefs();                // reads before the server writes it
        t.calls[0].resolve({ ok: true });
        await flush();
        t.gets[2].resolve(pushOff);                           // that read answers after the save was confirmed
        await during;
        assert.deepStrictEqual(t.live('social', 'push').shows(), { on: true, off: false, checked: 'true' }, 'the confirmed save stands over the older read');
        assert.strictEqual(t.live('social', 'push').state(), '');
        assert.strictEqual(t.toasts.length, 0);
    }

    // ── 3b. The Email switch shows what the server mails (review of cb39550b) ──────────────────────
    // runDigests() mails a digest unless Email is explicitly off: with no choice of its own (NULL), picking a digest
    // is the opt-in. The page used to show that Email switch off, the same as an explicit off that stops the digest,
    // so "Email off" looked set while the daily email kept coming.
    {
        const t = makeContext();
        t.ctx.prefsAnswer = { preferences: [
            { category: 'chat', enabled: 1, sound: 1, toasts: 1, email: null, push: null, digest: 'daily', digest_tz: 'Europe/Berlin' },
            { category: 'social', enabled: 1, sound: 1, toasts: 1, email: '0', push: null, digest: 'daily', digest_tz: 'Europe/Berlin' },
            { category: 'game', enabled: 1, sound: 1, toasts: 1, email: null, push: null, digest: 'off' },
        ] };
        await t.ctx.loadNotifPrefs();
        assert.deepStrictEqual(t.live('chat', 'email').shows(), { on: true, off: false, checked: 'true' }, 'a digest with no Email choice is mailed: the switch shows on');
        assert.deepStrictEqual(t.live('social', 'email').shows(), { on: false, off: true, checked: 'false' }, 'Email turned off stops the digest: off');
        assert.deepStrictEqual(t.live('game', 'email').shows(), { on: false, off: true, checked: 'false' }, 'no digest, no choice: one by one is not mailed');
        assert.deepStrictEqual(t.live('stream', 'email').shows(), { on: true, off: false, checked: 'true' }, 'go-live mail is on by default');

        // Tapping the shown-on switch saves Email off, which is what stops that digest on the server.
        t.ctx.togglePref(t.live('chat', 'email'));
        await flush();
        assert.deepStrictEqual(t.calls[0].body, { category: 'chat', email: false });
        t.calls[0].resolve({ ok: true });
        await flush();

        // Picking a digest changes what Game's Email switch means; the grid is read again and shows it.
        t.ctx.prefsAnswer.preferences[2].digest = 'weekly';
        const pick = t.ctx.setDigest({ dataset: { cat: 'game', was: 'off' }, value: 'weekly' });
        await flush();
        // (A weekly choice also carries the device's zone, for its 08:00.)
        assert.deepStrictEqual({ category: t.calls[1].body.category, digest: t.calls[1].body.digest }, { category: 'game', digest: 'weekly' });
        t.calls[1].resolve({ ok: true });
        await pick;
        assert.deepStrictEqual(t.live('game', 'email').shows(), { on: true, off: false, checked: 'true' }, 'after picking Weekly, Game\'s Email shows on');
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
