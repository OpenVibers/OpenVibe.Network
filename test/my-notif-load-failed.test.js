'use strict';
// /my → Notification Preferences and Quiet hours when a read or a save fails (recheck of #1613), run for real in a
// VM (the code between "Notification preferences" and "Ways to sign in" in public/js/my/security.js):
//   - a failed read of the preferences says so and offers Try again, instead of column names over no rows;
//   - a failed read of the quiet hours hides the form (it showed "Off" with the default hours, and saving it
//     replaced the person's window) until Try again reads them;
//   - a failed digest save is read back: the menu shows what the server holds, and says so when that is not the
//     choice, or that it could not be confirmed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'security.js'), 'utf8');
const start = src.indexOf('// Notification preferences');
const end = src.indexOf('// ── Ways to sign in');
assert.ok(start > 0 && end > start, 'the preferences code is where this test looks');

function el(extra = {}) {
    return { dataset: {}, style: {}, children: [], textContent: '', value: '', checked: false, listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
        appendChild(c) { this.children.push(c); return c; },
        after(c) { this.next = c; c.removed = false; },
        remove() { this.removed = true; },
        ...extra };
}

function makePage() {
    const failed = [];   // showLoadFailed calls: { box, what, retry }
    const toasts = [];
    const answers = {};  // url -> object, Error, or a function returning either
    const puts = [];
    let rows = [];       // what the preferences grid holds below its column names
    const grid = {
        querySelectorAll: (sel) => rows.filter((r) => r.classes.includes(sel.slice(1))).map((r) => ({ remove: () => { rows = rows.filter((x) => x !== r); } })),
        querySelector: (sel) => rows.find((r) => r.classes.includes(sel.slice(1))) || null,
        insertAdjacentHTML: (_w, h) => {
            for (const m of h.matchAll(/<(div|button|label)[^>]*class="([^"]*)"[^>]*>/g)) rows.push({ tag: m[1], classes: m[2].split(/\s+/), html: m[0] });
        },
    };
    const form = el();
    const byId = { 'notif-prefs': grid, 'quiet-form': form, 'quiet-tz': el(), 'quiet-on': el(), 'quiet-start': el({ value: '22:00' }), 'quiet-end': el({ value: '07:00' }), 'quiet-status': el() };
    // The browser's accounts: the page (its header) is account 1; another tab may switch the active one to 2.
    const store = { openvibe_active_account: '1', ov_token: 'tokA' };
    const sent = [];   // every request: { method, url, token }
    const ctx = {
        console: { error() {} }, Promise, JSON, Map, Number, Intl, setTimeout, String,
        isAnonSession: () => false,
        myPageAccount: { active: '1', token: 'tokA', userId: '1' },
        localStorage: { getItem: (k) => (k in store ? store[k] : null) },
        getAuthToken: () => store.ov_token,
        toast: (msg, kind) => toasts.push({ msg, kind }),
        showLoadFailed: (box, what, err, retry) => failed.push({ box, what, retry }),
        document: {
            getElementById: (id) => (id === 'quiet-load' ? (form.next && !form.next.removed ? form.next : null) : byId[id] || null),
            createElement: () => el(),
        },
        apiFetch: async (url, opts) => {
            // apiFetch sends options.token when given, otherwise whichever account is active as the request leaves.
            sent.push({ method: (opts && opts.method) || 'GET', url, token: opts && opts.token !== undefined ? opts.token : store.ov_token });
            if (opts && opts.method === 'PUT') { puts.push(JSON.parse(opts.body)); }
            const key = (opts && opts.method ? opts.method + ' ' : '') + url;
            let a = answers[key];
            if (typeof a === 'function') a = a();
            a = await a;   // an answer may be a promise the test settles when it chooses (a slow server)
            if (a instanceof Error) throw a;
            return JSON.parse(JSON.stringify(a === undefined ? { ok: true } : a));
        },
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(start, end), ctx);
    const switchTo = (active, token) => { store.openvibe_active_account = active; store.ov_token = token; };
    return { ctx, failed, toasts, answers, puts, grid, form, byId, rows: () => rows, sent, switchTo };
}

const lost = () => Object.assign(new Error('Failed to fetch'), { network: true });
function later() { let settle; const p = new Promise((r) => { settle = r; }); return { p, settle }; }

(async () => {
    // 1. The preferences read fails: the card says so and offers Try again; Try again draws the switches.
    {
        const page = makePage();
        page.answers['/api/notifications/preferences'] = lost();
        await page.ctx.loadNotifPrefs();
        assert.strictEqual(page.failed.length, 1, 'a failed read of the preferences says so');
        assert.strictEqual(page.failed[0].what, 'your notification settings');
        assert.ok(page.failed[0].box && page.failed[0].box.classes.includes('notif-load'), 'the message has a place in the grid');
        assert.ok(/grid-column:1\/-1/.test(page.failed[0].box.html), 'the message spans the whole grid, on a phone too');
        assert.strictEqual(page.rows().filter((r) => r.tag === 'button').length, 0, 'no switch is drawn from nothing');

        await page.ctx.loadNotifPrefs();
        assert.strictEqual(page.rows().filter((r) => r.classes.includes('notif-load')).length, 1, 'a second failure replaces the message');

        page.answers['/api/notifications/preferences'] = { preferences: [{ category: 'chat', enabled: 1, sound: 1, toasts: 1, email: 0, push: 0, digest: 'off' }] };
        await page.failed[1].retry();
        assert.strictEqual(page.rows().filter((r) => r.classes.includes('notif-load')).length, 0, 'Try again clears the message');
        assert.strictEqual(page.rows().filter((r) => r.tag === 'button').length, 50, 'Try again draws the five switches of all ten categories');
        const chatPush = page.rows().find((r) => /data-cat="chat"/.test(r.html) && /data-field="push"/.test(r.html));
        assert.ok(/aria-checked="false"/.test(chatPush.html), 'the switches show what the server holds');
    }

    // 2. The quiet-hours read fails: no "Off", no form to save over the person's window; Try again fills it.
    {
        const page = makePage();
        page.answers['/api/notifications/quiet-hours'] = lost();
        await page.ctx.loadQuietHours();
        assert.strictEqual(page.form.style.display, 'none', 'the form is hidden while the quiet hours are not known');
        assert.ok(!page.form.listeners.submit, 'there is nothing to save');
        assert.ok(!/Off/.test(page.byId['quiet-status'].textContent), 'a failed read is not shown as "Off"');
        assert.strictEqual(page.failed.length, 1);
        assert.strictEqual(page.failed[0].what, 'your quiet hours');
        assert.strictEqual(page.failed[0].box, page.form.next, 'the message sits where the form was');

        page.answers['/api/notifications/quiet-hours'] = { ok: true, enabled: true, start: '23:00', end: '06:30', tz: 'Asia/Tokyo', in_quiet: false };
        await page.failed[0].retry();
        assert.strictEqual(page.form.style.display, '', 'Try again shows the form');
        assert.strictEqual(page.form.next.removed, true, 'Try again removes the message');
        assert.strictEqual(page.byId['quiet-on'].checked, true);
        assert.strictEqual(page.byId['quiet-start'].value, '23:00');
        assert.strictEqual(page.byId['quiet-end'].value, '06:30');
        assert.ok(/Quiet from 23:00 to 06:30 \(Asia\/Tokyo\)/.test(page.byId['quiet-status'].textContent));
        assert.strictEqual(typeof page.form.listeners.submit, 'function', 'the form saves once it is known');
    }

    // 3. A digest save fails: the menu is read back and says what happened.
    {
        const sel = (value, was) => el({ value, dataset: { cat: 'social', was } });
        // Refused, the server kept "Each one".
        let page = makePage();
        page.answers['PUT /api/notifications/preferences'] = Object.assign(new Error('Too many changes'), { status: 429 });
        page.answers['/api/notifications/preferences'] = { preferences: [{ category: 'social', digest: 'off' }] };
        let s = sel('daily', 'off');
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'off', 'the menu shows what the server kept');
        assert.deepStrictEqual(page.toasts, [{ msg: 'Not saved: Too many changes', kind: 'error' }], 'and says it was not saved');

        // The answer was lost, but the server kept the choice: no false "Not saved".
        page = makePage();
        page.answers['PUT /api/notifications/preferences'] = lost();
        page.answers['/api/notifications/preferences'] = { preferences: [{ category: 'social', digest: 'daily' }] };
        s = sel('daily', 'off');
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'daily');
        assert.strictEqual(s.dataset.was, 'daily', 'a later failure falls back to what the server holds');
        assert.deepStrictEqual(page.toasts, []);

        // Neither the save's answer nor a read-back came.
        page = makePage();
        page.answers['PUT /api/notifications/preferences'] = lost();
        page.answers['/api/notifications/preferences'] = lost();
        s = sel('weekly', 'hourly');
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'hourly');
        assert.strictEqual(page.toasts.length, 1);
        assert.ok(/^Not confirmed/.test(page.toasts[0].msg), 'it says the choice is not confirmed');

        // A save that works says nothing.
        page = makePage();
        s = sel('hourly', 'off');
        await page.ctx.setDigest(s);
        // The choice carries this device's zone, so a daily or weekly digest comes around 08:00 on its clock (#1647).
        const deviceTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        assert.ok(deviceTz, 'the test machine names its zone');
        assert.deepStrictEqual(page.puts, [{ category: 'social', digest: 'hourly', tz: deviceTz }]);
        assert.strictEqual(s.dataset.was, 'hourly');
        assert.deepStrictEqual(page.toasts, []);

        // "Each one" (off) sends no zone: the server forgets it.
        page = makePage();
        s = sel('off', 'daily');
        await page.ctx.setDigest(s);
        assert.deepStrictEqual(page.puts, [{ category: 'social', digest: 'off' }]);
        assert.strictEqual(s.dataset.was, 'off');
    }

    // 4. Two digest choices close together, the first one's save failing: only the newest choice speaks, the saves
    //    reach the server one after another, and the menu ends on what the server holds.
    {
        const sel = (value, was) => el({ value, dataset: { cat: 'social', was } });
        // The first save fails at once; its read-back is slow and answers after the second choice went out.
        let page = makePage();
        let held = 'off';
        const read = later();
        const put2 = later();
        let putCalls = 0;
        page.answers['PUT /api/notifications/preferences'] = () => (++putCalls === 1 ? lost() : put2.p.then(() => { held = 'weekly'; return { ok: true }; }));
        page.answers['/api/notifications/preferences'] = () => read.p.then(() => ({ preferences: [{ category: 'social', digest: held }] }));
        let s = sel('daily', 'off');
        const first = page.ctx.setDigest(s);
        s.value = 'weekly';
        const second = page.ctx.setDigest(s);
        read.settle();
        await first;
        put2.settle();
        await second;
        assert.strictEqual(held, 'weekly', 'the server holds the newest choice');
        assert.strictEqual(s.value, 'weekly', 'the menu shows what the server holds, not an older read-back');
        assert.strictEqual(s.dataset.was, 'weekly');
        assert.deepStrictEqual(page.toasts, [], 'the newest choice was saved: no message');

        // The first save is slow and then fails; the second choice was made meanwhile.
        page = makePage();
        held = 'off';
        const put1 = later();
        putCalls = 0;
        page.answers['PUT /api/notifications/preferences'] = () => (++putCalls === 1 ? put1.p.then(() => lost()) : (held = 'weekly', { ok: true }));
        page.answers['/api/notifications/preferences'] = () => ({ preferences: [{ category: 'social', digest: held }] });
        s = sel('daily', 'off');
        const a = page.ctx.setDigest(s);
        s.value = 'weekly';
        const b = page.ctx.setDigest(s);
        await Promise.resolve();
        assert.strictEqual(page.puts.length, 1, 'the second save waits for the first: they cannot reach the server out of order');
        put1.settle();
        await a; await b;
        assert.deepStrictEqual(page.puts.map((x) => x.digest), ['daily', 'weekly']);
        assert.strictEqual(s.value, 'weekly');
        assert.deepStrictEqual(page.toasts, [], 'no "Not saved" for a choice the person already replaced');

        // The newest choice fails and nothing can be read: it falls back to what the server last confirmed.
        page = makePage();
        page.answers['PUT /api/notifications/preferences'] = () => lost();
        page.answers['/api/notifications/preferences'] = () => lost();
        s = sel('hourly', 'daily');
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'daily');
        assert.ok(/^Not confirmed/.test(page.toasts[0].msg));
    }

    // 5. A read that answers 200 with something else (a captive portal's or a proxy's page: apiFetch hands back {})
    //    is not the person's settings: quiet hours stay hidden, a digest read-back is "Not confirmed", not "Each one".
    {
        let page = makePage();
        page.answers['/api/notifications/quiet-hours'] = {};
        await page.ctx.loadQuietHours();
        assert.strictEqual(page.form.style.display, 'none', 'an answer that is not the quiet hours does not show the form');
        assert.ok(!page.form.listeners.submit, 'nothing to save over the person\'s window');
        assert.ok(!/Off/.test(page.byId['quiet-status'].textContent));
        assert.strictEqual(page.failed.length, 1);

        page = makePage();
        page.answers['PUT /api/notifications/preferences'] = lost();
        page.answers['/api/notifications/preferences'] = {};
        const s = el({ value: 'daily', dataset: { cat: 'social', was: 'weekly' } });
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'weekly', 'the menu keeps what the server last confirmed');
        assert.strictEqual(s.dataset.was, 'weekly');
        assert.ok(page.toasts.length === 1 && /^Not confirmed/.test(page.toasts[0].msg), 'it says the choice is not confirmed');
    }

    // 6. Another tab switches the browser from account A (the page's header) to B while this page waits. Every read and
    //    save goes with A's token, taken when the choice was made: A's queued choice is never saved on B, B's settings
    //    are never read into A's page, and a choice made after the switch is not sent anywhere.
    {
        const toggle = (cat, field, on) => {
            const classes = new Set(['toggle', on ? 'on' : 'off']);
            return { dataset: { cat, field }, attrs: {},
                classList: { contains: (c) => classes.has(c), toggle: (c, f) => { if (f) classes.add(c); else classes.delete(c); } },
                setAttribute(k, v) { this.attrs[k] = String(v); }, removeAttribute(k) { delete this.attrs[k]; }, isOn: () => classes.has('on') };
        };
        const tokens = (page, method) => page.sent.filter((x) => x.method === method).map((x) => x.token);

        // A digest save waits behind a slow one; the switch to B comes before it leaves, and the slow one then fails.
        let page = makePage();
        const put1 = later();
        let putCalls = 0;
        page.answers['PUT /api/notifications/preferences'] = () => (++putCalls === 1 ? put1.p.then(() => lost()) : { ok: true });
        page.answers['/api/notifications/preferences'] = { ok: true, preferences: [{ category: 'social', digest: 'off' }] };
        let s = el({ value: 'daily', dataset: { cat: 'social', was: 'off' } });
        const first = page.ctx.setDigest(s);
        s.value = 'weekly';
        const second = page.ctx.setDigest(s);
        await Promise.resolve();
        page.switchTo('2', 'tokB');
        put1.settle();
        await first; await second;
        assert.deepStrictEqual(page.puts.map((x) => x.digest), ['daily', 'weekly']);
        assert.deepStrictEqual(tokens(page, 'PUT'), ['tokA', 'tokA'], 'both of A\'s choices are saved on A, none on B');
        assert.deepStrictEqual(tokens(page, 'GET'), ['tokA'], 'the read-back asks A, not B');

        // A digest choice made after the switch: nothing is sent, the menu goes back, the page asks for a reload.
        page = makePage();
        page.switchTo('2', 'tokB');
        s = el({ value: 'daily', dataset: { cat: 'social', was: 'weekly' } });
        await page.ctx.setDigest(s);
        assert.deepStrictEqual(page.sent, [], 'a choice made under A\'s header is not sent to B');
        assert.strictEqual(s.value, 'weekly');
        assert.ok(page.toasts.length === 1 && /switched accounts in another tab/.test(page.toasts[0].msg));

        // A switch tap queued behind a slow one, the switch to B in between: saved on A, read back from A.
        page = makePage();
        const tap1 = later();
        putCalls = 0;
        page.answers['PUT /api/notifications/preferences'] = () => (++putCalls === 1 ? tap1.p.then(() => ({ ok: true })) : lost());
        page.answers['/api/notifications/preferences'] = { ok: true, preferences: [{ category: 'chat', push: 1 }] };
        const b = toggle('chat', 'push', true);
        const t1 = page.ctx.togglePref(b);
        const t2 = page.ctx.togglePref(b);
        await Promise.resolve();
        page.switchTo('2', 'tokB');
        tap1.settle();
        await t1; await t2;
        assert.strictEqual(page.puts.length, 2);
        assert.deepStrictEqual(tokens(page, 'PUT'), ['tokA', 'tokA'], 'A\'s taps are saved on A');
        assert.deepStrictEqual(tokens(page, 'GET'), ['tokA'], 'the read-back asks A');

        // A tap after the switch: nothing is sent, the switch stays, the page asks for a reload.
        page = makePage();
        page.switchTo('2', 'tokB');
        const c = toggle('chat', 'push', true);
        await page.ctx.togglePref(c);
        assert.deepStrictEqual(page.sent, []);
        assert.strictEqual(c.isOn(), true);
        assert.ok(/switched accounts in another tab/.test(page.toasts[0].msg));

        // Try again on the preferences after the switch: B's settings are not drawn under A's header.
        page = makePage();
        page.answers['/api/notifications/preferences'] = lost();
        await page.ctx.loadNotifPrefs();
        page.switchTo('2', 'tokB');
        page.answers['/api/notifications/preferences'] = { ok: true, preferences: [{ category: 'chat', push: 0 }] };
        await page.failed[0].retry();
        assert.deepStrictEqual(page.sent.map((x) => x.token), ['tokA'], 'nothing is read from B');
        assert.strictEqual(page.rows().filter((r) => r.tag === 'button').length, 0, 'no switch shows B\'s settings');
        const note = page.rows().find((r) => r.classes.includes('notif-load'));
        assert.ok(note && /switched accounts in another tab/.test(note.textContent), 'the card asks for a reload');

        // Try again on the quiet hours after the switch: no read of B, no form to save over B's window.
        page = makePage();
        page.answers['/api/notifications/quiet-hours'] = lost();
        await page.ctx.loadQuietHours();
        page.switchTo('2', 'tokB');
        page.answers['/api/notifications/quiet-hours'] = { ok: true, enabled: true, start: '23:00', end: '06:30', tz: 'UTC', in_quiet: false };
        await page.failed[0].retry();
        assert.deepStrictEqual(page.sent.map((x) => x.token), ['tokA']);
        assert.strictEqual(page.form.style.display, 'none');
        assert.ok(!page.form.listeners.submit);
        assert.ok(/switched accounts in another tab/.test(page.form.next.textContent));

        // The quiet-hours form loaded for A, then the switch: Save sends nothing and says why.
        page = makePage();
        page.answers['/api/notifications/quiet-hours'] = { ok: true, enabled: false, start: '22:00', end: '07:00', tz: 'UTC', in_quiet: false };
        await page.ctx.loadQuietHours();
        assert.deepStrictEqual(page.sent.map((x) => x.token), ['tokA'], 'the quiet hours are read with A\'s token');
        page.switchTo('2', 'tokB');
        await page.form.listeners.submit({ preventDefault() {} });
        assert.strictEqual(page.puts.length, 0, 'A\'s window is not saved on B');
        assert.ok(/switched accounts in another tab/.test(page.byId['quiet-status'].textContent));
    }

    // 7. A save answered 200 without ok (a proxy's page: apiFetch hands back {}) is no save: it is read back, or says
    //    it was not saved, instead of keeping the choice as if the server had it.
    {
        let page = makePage();
        page.answers['PUT /api/notifications/preferences'] = {};
        page.answers['/api/notifications/preferences'] = { ok: true, preferences: [{ category: 'social', digest: 'off' }] };
        const s = el({ value: 'daily', dataset: { cat: 'social', was: 'off' } });
        await page.ctx.setDigest(s);
        assert.strictEqual(s.value, 'off', 'the menu shows what the server holds');
        assert.strictEqual(s.dataset.was, 'off');
        assert.ok(page.toasts.length === 1 && /^Not saved/.test(page.toasts[0].msg));

        page = makePage();
        page.answers['PUT /api/notifications/preferences'] = {};
        page.answers['/api/notifications/preferences'] = { ok: true, preferences: [{ category: 'chat', push: 1 }] };
        const classes = new Set(['toggle', 'on']);
        const b = { dataset: { cat: 'chat', field: 'push' }, classList: { contains: (c) => classes.has(c), toggle: (c, f) => { if (f) classes.add(c); else classes.delete(c); } }, setAttribute() {}, removeAttribute() {} };
        await page.ctx.togglePref(b);
        assert.strictEqual(classes.has('on'), true, 'the switch shows what the server holds (push on)');
        assert.ok(page.toasts.length === 1 && /^Not saved/.test(page.toasts[0].msg));

        page = makePage();
        page.answers['/api/notifications/quiet-hours'] = { ok: true, enabled: false, start: '22:00', end: '07:00', tz: 'UTC', in_quiet: false };
        await page.ctx.loadQuietHours();
        page.answers['PUT /api/notifications/quiet-hours'] = {};
        await page.form.listeners.submit({ preventDefault() {} });
        assert.ok(/^Not saved/.test(page.byId['quiet-status'].textContent), 'not "Saved. Off"');
    }

    console.log('my notification load and save failures: ok');
})().catch((err) => { console.error(err); process.exit(1); });
