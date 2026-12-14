'use strict';
/**
 * A theme being tried keeps My (12-13, Codex's UI note #748, a recheck of #437 at 360 px signed in: the bar said Trying
 * Cloud while My painted the saved dark theme over it). public/js/my/themes.js runs in a small VM with the Shared loader
 * and the page's API faked: with a try running, loading the account's themes paints nothing; without one it paints the
 * saved theme and the custom colours, as before.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'themes.js'), 'utf8');

async function load(trying) {
    const painted = [];
    const props = [];
    const el = () => ({ innerHTML: '', textContent: '', style: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} });
    const grid = el();
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        document: {
            getElementById: (id) => (id === 'theme-grid' ? grid : el()),
            querySelectorAll: () => [], querySelector: () => null,
            documentElement: { style: { setProperty: (k, v) => props.push([k, v]) } },
        },
        OpenVibeThemeLoader: {
            applyVars: (vars) => painted.push(vars['--bg-primary']),
            try: { current: () => trying },
            seasons: { showing: () => false }, display: {},
        },
        apiFetch: async (url) => (url.startsWith('/api/themes/me/active')
            ? { theme_id: 'abyss', custom_variables: { '--accent': '#ff00aa' } }
            : { themes: [{ id: 'abyss', slug: 'abyss', name: 'Abyss', variables: { '--bg-primary': '#05070c', '--accent': '#3b82f6' } }] }),
        Promise, Object, Array, String, JSON, encodeURIComponent,
        addEventListener() {}, removeEventListener() {}, setTimeout() {}, clearTimeout() {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        LOCAL_THEME_MAP: { '--bg': '--bg-primary' },   // my/core.js's
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(`${SRC}\n;globalThis.__load = loadThemes;`, sandbox);
    await sandbox.__load();
    return { painted, props };
}

(async () => {
    const tried = await load('cloud');
    assert.deepStrictEqual(tried.painted, [], 'with Cloud being tried, the saved Abyss is not painted over it');
    const plain = await load(null);
    assert.deepStrictEqual(plain.painted, ['#05070c', '#05070c'], 'without a try, the saved theme and its custom colours are painted, as before');
    console.log('my-theme-try-kept: a theme being tried keeps the page; otherwise the saved theme paints: passed');
})().catch((e) => { console.error(e); process.exit(1); });
