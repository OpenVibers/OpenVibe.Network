'use strict';
// The chosen sign-in tab reads at 4.5:1 in every built-in theme (12-29, Host's axe check on /login: the "Sign In" tab
// was white on --accent-dark, 3.33:1 in Frost, the season's dark theme, and 2.2 in Forest). The rule's colours are read
// from login.css and resolved with each theme's own tokens (openvibe-shared builtin-themes), the fallbacks included.
//   node test/login-tab-contrast.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('openvibe-shared/builtin-themes');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'login.css'), 'utf8');
const rule = /\.tab-bar button\.active\{([^}]*)\}/.exec(css);
assert.ok(rule, 'login.css styles the chosen tab');
const decl = (prop) => {
    const m = new RegExp(`(?:^|;)\\s*${prop}:([^;]+)`).exec(rule[1]);
    assert.ok(m, `the chosen tab sets ${prop}`);
    return m[1].trim();
};
const bgValue = decl('background'), fgValue = decl('color');

/** A colour value as the browser resolves it: var(--x, fallback) nested, else a hex literal. */
function resolve(value, vars) {
    const v = value.trim();
    const m = /^var\(\s*(--[\w-]+)\s*(?:,(.*))?\)$/.exec(v);
    if (m) return vars[m[1]] ? resolve(vars[m[1]], vars) : (m[2] !== undefined ? resolve(m[2], vars) : null);
    assert.ok(/^#[0-9a-f]{3}([0-9a-f]{3})?$/i.test(v), `a plain colour, not ${v}`);
    return v.length === 4 ? '#' + [...v.slice(1)].map((c) => c + c).join('') : v.toLowerCase();
}
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(hex(a)), lum(hex(b))].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// The page's own :root, what it wears before the theme arrives (no theme tokens set yet).
const root = {};
for (const [, k, v] of (/:root\{([^}]*)\}/.exec(css) || ['', ''])[1].matchAll(/(--[\w-]+):([^;]+);/g)) root[k] = v.trim();

const themes = T.BUILTIN_THEMES;
assert.ok(themes.length >= 40, `the built-in themes load (${themes.length})`);
assert.ok(themes.some((t) => t.mode === 'light') && themes.some((t) => t.mode === 'dark'), 'light and dark themes both');
const low = [];
for (const [name, vars] of [['the page before its theme', root], ...themes.map((t) => [`${t.id} (${t.mode})`, { ...root, ...t.variables }])]) {
    const bg = resolve(bgValue, vars), fg = resolve(fgValue, vars);
    const r = ratio(fg, bg);
    if (r < 4.5) low.push(`${name}: ${fg} on ${bg} ${r.toFixed(2)}:1`);
}
assert.deepStrictEqual(low, [], 'the chosen tab reads at 4.5:1 in every theme');
console.log(`login-tab-contrast: the chosen tab reads at 4.5:1 in all ${themes.length} built-in themes and before the theme arrives`);
