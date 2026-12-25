'use strict';
// /my → Notification Preferences on a phone (plan 193): at 600 px and narrower every channel stays reachable.
// The grid used to hide the Toast, Email and Emails (digest) columns there, so a phone could not choose them.
//   - no phone rule hides a channel switch or the digest choice;
//   - the phone grid has one column per switch, and each category renders exactly that many switches;
//   - the digest choice is named on the page ("Emails"), not only by a column header a phone does not show;
//   - on a phone it is a 44 px touch target at 16 px (no zoom on focus); on a wide screen it looks as before.
//   node test/my-notif-prefs-phone.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'my.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const src = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'security.js'), 'utf8');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');

// The rules ({ selectors, decls }) of a CSS text, flat (one level of @media is opened by the caller).
function rules(text) {
    const out = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m;
    while ((m = re.exec(text))) out.push({ selectors: m[1].split(',').map((s) => s.trim()), decls: m[2] });
    return out;
}

// The bodies of the @media blocks whose max-width is 600 px or less, and the CSS outside every @media.
const phone = [];
let outside = '';
{
    let i = 0;
    while (i < css.length) {
        const at = css.indexOf('@media', i);
        if (at < 0) { outside += css.slice(i); break; }
        outside += css.slice(i, at);
        const open = css.indexOf('{', at);
        let depth = 1;
        let j = open + 1;
        while (depth > 0 && j < css.length) { if (css[j] === '{') depth++; else if (css[j] === '}') depth--; j++; }
        const cond = css.slice(at, open);
        const max = cond.match(/max-width\s*:\s*(\d+)px/);
        if (max && Number(max[1]) <= 600) phone.push(css.slice(open + 1, j - 1));
        i = j;
    }
}
assert.ok(phone.length > 0, 'my.css has phone rules');
const phoneRules = phone.flatMap(rules);
const baseRules = rules(outside);
const decl = (list, selector, prop) => {
    let v = null;
    for (const r of list) {
        if (!r.selectors.includes(selector)) continue;
        const m = r.decls.match(new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`));
        if (m) v = m[1].trim();
    }
    return v;
};

// ── 1. No phone rule hides a channel ─────────────────────────────────────────────────────────────
for (const r of phoneRules) {
    if (!/display\s*:\s*none/.test(r.decls)) continue;
    for (const s of r.selectors) {
        if (!s.includes('notif-grid')) continue;
        const channel = /\.col-(email|toast|push|digest)\b|\.toggle\b|\.digest\b|\.digest-cell\b|\.pref-row\b/.test(s);
        assert.ok(!channel || s.includes('.notif-head'), `a phone rule hides a notification channel: ${s}`);
    }
}

// ── 2. The phone grid has a column for each switch a category renders ────────────────────────────
const cols = decl(phoneRules, '.notif-grid', 'grid-template-columns');
assert.ok(cols, 'the phone grid sets its columns');
const repeat = cols.match(/^repeat\(\s*(\d+)\s*,/);
const phoneCols = repeat ? Number(repeat[1]) : cols.split(/\s+(?![^(]*\))/).length;

const start = src.indexOf('// Notification preferences');
const end = src.indexOf('// ── Ways to sign in');
assert.ok(start > 0 && end > start, 'the preferences code is where this test looks');
let rendered = '';
const ctx = {
    console, Promise, JSON, Map, Number, setTimeout,
    isAnonSession: () => false,
    toast: () => {},
    // The page's account (the header's, set by loadUser before the cards load) is the active one: the read goes with its token.
    myPageAccount: { active: '1', token: 'tokA', userId: '1' },
    localStorage: { getItem: (k) => (k === 'openvibe_active_account' ? '1' : null) },
    getAuthToken: () => 'tokA',
    document: { getElementById: (id) => (id === 'notif-prefs' ? { querySelectorAll: () => [], insertAdjacentHTML: (_w, h) => { rendered += h; } } : null) },
    apiFetch: async (_url, opts) => {
        assert.strictEqual(opts && opts.token, 'tokA', 'the settings are read with the page account\'s token');
        return { preferences: [{ category: 'social', enabled: 1, sound: 1, toasts: 1, email: 1, push: null, digest: 'daily' }] };
    },
};
vm.createContext(ctx);
vm.runInContext(src.slice(start, end), ctx);

(async () => {
    await ctx.loadNotifPrefs();
    const cats = rendered.split(/<div class="cat pref-row"/).slice(1);
    assert.strictEqual(cats.length, 10, 'ten categories');
    for (const c of cats) {
        const switches = c.match(/<button[^>]*role="switch"/g) || [];
        assert.strictEqual(switches.length, phoneCols, `one phone column per switch (${switches.length} switches, ${phoneCols} columns)`);
        // ── 3. The digest choice names itself on the page ──────────────────────────────────────
        const cell = c.match(/<label class="([^"]*)">\s*<span class="digest-word">Emails<\/span>\s*<select class="digest"[^>]*>/);
        assert.ok(cell, `the digest choice sits in a label that says "Emails": ${c.slice(0, 120)}`);
        assert.ok(/\bpref-row\b/.test(cell[1]) && /\bdigest-cell\b/.test(cell[1]), 'a fresh render replaces the whole cell');
    }
    assert.ok(/<option value="daily" selected>/.test(cats[0]), 'Social shows its saved digest');

    // The phone gives the name its own line, and the digest a full line, so the switches line up under their headers.
    assert.strictEqual(decl(phoneRules, '.notif-grid .cat', 'grid-column'), '1/-1');
    assert.strictEqual(decl(phoneRules, '.notif-grid .digest-cell', 'grid-column'), '1/-1');
    assert.strictEqual(decl(phoneRules, '.notif-grid .digest-word', 'display'), 'inline', 'the word "Emails" shows on a phone');
    // Of the header row only the Category and Emails names go on a phone; the rest label the five switch columns.
    const heads = html.slice(html.indexOf('id="notif-prefs"'), html.indexOf('<!-- Rows populated by JS -->'));
    const shown = (heads.match(/<div[^>]*>[^<]+<\/div>/g) || []).filter((d) => !/class="(col-cat|notif-head col-digest)"/.test(d));
    assert.strictEqual(shown.length, phoneCols, 'one column name over each phone column');
    assert.ok(phoneRules.some((r) => /display\s*:\s*none/.test(r.decls) && r.selectors.includes('.notif-grid .col-cat')), 'the Category header is not shown on a phone');

    // ── 4. A touch-sized digest choice on a phone; the wide layout as before ───────────────────────
    assert.ok(parseInt(decl(phoneRules, '.notif-grid select.digest', 'min-height'), 10) >= 44, 'a 44 px digest choice on a phone');
    assert.ok(parseInt(decl(phoneRules, '.notif-grid select.digest', 'font-size'), 10) >= 16, '16 px so a phone does not zoom');
    assert.strictEqual(decl(baseRules, '.notif-grid .digest-word', 'display'), 'none', 'a wide screen keeps its Emails column header');
    assert.strictEqual(decl(baseRules, '.notif-grid', 'grid-template-columns'), '1fr auto auto auto auto auto auto', 'seven columns on a wide screen');
    for (const r of [...baseRules, ...phoneRules]) {
        if (!r.selectors.some((s) => s.includes('notif-grid') || s.includes('digest'))) continue;
        for (const m of r.decls.matchAll(/(?:color|background|border)[^:]*:\s*([^;]+)/g)) {
            assert.ok(!/#[0-9a-f]{3,8}\b|rgb/i.test(m[1]) || /var\(/.test(m[1]) || /toggle/.test(r.selectors.join()), `theme tokens only: ${r.selectors.join()} ${m[0]}`);
        }
    }

    console.log('my-notif-prefs-phone: ok');
})().catch((err) => { console.error(err); process.exit(1); });
