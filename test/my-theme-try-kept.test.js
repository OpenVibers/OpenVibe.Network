'use strict';
/**
 * A theme being tried keeps My (12-13, Codex's UI note #748, a recheck of #437 at 360 px signed in: the bar said Trying
 * Cloud while My painted the saved dark theme over it). public/js/my/themes.js runs in a small VM with the Shared loader
 * and the page's API faked: with a try running, loading the account's themes paints nothing; without one it paints the
 * saved theme and the custom colours, as before. First paint reads only the account's theme; the list waits for Look.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'themes.js'), 'utf8');

async function load(trying) {
    const painted = [];
    const props = [];
    const asked = [];
    const el = () => ({ innerHTML: '', textContent: '', dataset: {}, append() {}, replaceChildren() {}, style: { setProperty() {} }, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} });
    const grid = el();
    const sandbox = {
        console: { log() {}, warn() {}, error() {} },
        document: {
            getElementById: (id) => (id === 'theme-grid' ? grid : el()),
            querySelectorAll: () => [], querySelector: () => null, createElement: () => el(), activeElement: null,
            documentElement: { style: { setProperty: (k, v) => props.push([k, v]) } },
        },
        OpenVibeThemeLoader: {
            applyVars: (vars) => painted.push(vars['--bg-primary']),
            try: { current: () => trying },
            seasons: { showing: () => false, now: () => null }, display: {},
        },
        apiFetch: async (url) => {
            asked.push(url);
            const abyss = { id: 'abyss', slug: 'abyss', name: 'Abyss', variables: { '--bg-primary': '#05070c', '--accent': '#3b82f6' } };
            if (url.startsWith('/api/themes/me/active')) return { theme_id: 'abyss', custom_variables: { '--accent': '#ff00aa' } };
            if (url === '/api/themes/abyss') return { theme: abyss };
            return { themes: [abyss] };
        },
        Promise, Object, Array, String, JSON, encodeURIComponent,
        addEventListener() {}, removeEventListener() {}, setTimeout() {}, clearTimeout() {},
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        LOCAL_THEME_MAP: { '--bg': '--bg-primary' }, availableThemes: [], activeThemeId: 'vibe',   // my/core.js's
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.runInNewContext(`${SRC}\n;globalThis.__load = loadThemes; globalThis.__list = loadThemeList;`, sandbox);
    await sandbox.__load();
    return { painted, props, asked, sandbox };
}

(async () => {
    const tried = await load('cloud');
    assert.deepStrictEqual(tried.painted, [], 'with Cloud being tried, the saved Abyss is not painted over it');
    const plain = await load(null);
    assert.deepStrictEqual(plain.painted, ['#05070c', '#05070c'], 'without a try, the saved theme and its custom colours are painted, as before');
    // First paint reads the account's choice and that one theme, never the list of every theme (ask 152 §7).
    assert.deepStrictEqual(plain.asked, ['/api/themes/me/active', '/api/themes/abyss'], 'first paint: the account\'s look only');
    await Promise.all([plain.sandbox.__list(), plain.sandbox.__list()]);
    await plain.sandbox.__list();
    assert.deepStrictEqual(plain.asked.slice(2), ['/api/themes?limit=100'], 'Look opening reads the list, once');
    console.log('my-theme-try-kept: a theme being tried keeps the page; otherwise the saved theme paints: passed');
})().catch((e) => { console.error(e); process.exit(1); });
