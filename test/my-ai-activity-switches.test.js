'use strict';
// The two AI activity consent switches on /my (public/js/my/tools.js). A quick on then off must end off on the account
// even when the first save answers last; a switch saves only itself, so one that could not load is never written by
// the other; and both stay disabled until the account's choices have loaded.
//   node test/my-ai-activity-switches.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'tools.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'my.css'), 'utf8');

for (const id of ['pref-show-ai-activity', 'pref-show-me-as-lender']) {
    assert.ok(html.includes(`<input type="checkbox" id="${id}" disabled onchange="saveAiActivityPrefs(this)">`), `${id}: disabled until loaded, saves itself`);
}
assert.ok(/@media \(pointer:coarse\)\{#ai-activity-card \.data-check\{min-height:44px/.test(css), '44 px rows on touch');

function page() {
    const els = {};
    for (const id of ['pref-show-ai-activity', 'pref-show-me-as-lender']) els[id] = { id, checked: false, disabled: true };
    els['ai-activity-prefs-status'] = { textContent: '' };
    const sent = [], stored = { show_ai_activity: false, show_me_as_lender: false };
    const ctx = {
        document: { getElementById: (id) => els[id] || null },
        setTimeout: () => 0, console,
        meAnswer: null, putDelay: [], putFail: [],
        apiFetch: async (p, opts) => {
            if (p === '/api/auth/me') { if (ctx.meAnswer instanceof Error) throw ctx.meAnswer; return { preferences: { ai_activity: { ...stored } } }; }
            if (p === '/api/auth/me/preferences') {
                const body = JSON.parse(opts.body);
                sent.push(body.ai_activity);
                const wait = ctx.putDelay.shift() || 0;   // a slow first answer
                await new Promise((r) => setImmediate(r));
                for (let i = 0; i < wait; i++) await new Promise((r) => setImmediate(r));
                if (ctx.putFail.shift()) throw new Error('Server error');   // a 5xx: nothing stored
                Object.assign(stored, body.ai_activity);   // the server applies it when it arrives
                return { ok: true, ai_activity: { ...stored } };
            }
            return {};
        },
    };
    vm.createContext(ctx);
    vm.runInContext(js, ctx);
    return { ctx, els, sent, stored };
}

(async () => {
    // Load: both switches start disabled and are enabled with the account's values.
    {
        const { ctx, els, stored } = page();
        stored.show_me_as_lender = true;
        await ctx.loadAiActivityPrefs();
        assert.deepStrictEqual([els['pref-show-ai-activity'].checked, els['pref-show-me-as-lender'].checked], [false, true]);
        assert.deepStrictEqual([els['pref-show-ai-activity'].disabled, els['pref-show-me-as-lender'].disabled], [false, false], 'enabled once loaded');
    }
    // A load that fails keeps them disabled, so nothing is written over choices the page never saw.
    {
        const { ctx, els } = page();
        ctx.meAnswer = new Error('down');
        await ctx.loadAiActivityPrefs();
        assert.strictEqual(els['pref-show-me-as-lender'].disabled, true, 'not usable after a failed load');
        assert.strictEqual(els['ai-activity-prefs-status'].textContent, 'Could not load your AI activity choices.');
    }
    // On then off, the first save answering slowly: the account ends off, and each save named only its own switch.
    {
        const { ctx, els, sent, stored } = page();
        stored.show_me_as_lender = true;
        await ctx.loadAiActivityPrefs();
        const a = els['pref-show-ai-activity'];
        ctx.putDelay = [20, 0];
        a.checked = true; const first = ctx.saveAiActivityPrefs(a);
        a.checked = false; const second = ctx.saveAiActivityPrefs(a);
        await Promise.all([first, second]);
        assert.deepStrictEqual(sent, [{ show_ai_activity: true }, { show_ai_activity: false }], 'one switch per save, in order');
        assert.deepStrictEqual({ ...stored }, { show_ai_activity: false, show_me_as_lender: true }, 'the last choice wins and the lender choice is untouched');
        assert.strictEqual(els['ai-activity-prefs-status'].textContent, 'Saved.');
    }
    // A save that fails reloads the account's choices while the other switch's save still waits: that box keeps the
    // choice being saved, so it never shows off while its save turns it on (and "Saved." is true of every box).
    {
        const { ctx, els, sent, stored } = page();
        await ctx.loadAiActivityPrefs();
        const a = els['pref-show-ai-activity'], l = els['pref-show-me-as-lender'];
        ctx.putFail = [true, false];
        a.checked = true; const first = ctx.saveAiActivityPrefs(a);
        l.checked = true; const second = ctx.saveAiActivityPrefs(l);
        await Promise.all([first, second]);
        assert.deepStrictEqual(sent, [{ show_ai_activity: true }, { show_me_as_lender: true }]);
        assert.deepStrictEqual({ ...stored }, { show_ai_activity: false, show_me_as_lender: true });
        assert.deepStrictEqual([a.checked, l.checked], [stored.show_ai_activity, stored.show_me_as_lender], 'each box shows what the account has');
        assert.strictEqual(els['ai-activity-prefs-status'].textContent, 'Saved.');
    }
    console.log('my-ai-activity-switches: all passed');
})().catch((error) => { console.error(error); process.exit(1); });
