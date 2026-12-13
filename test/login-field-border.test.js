'use strict';
// The sign-in fields' edges read at 3:1 (12-13, Codex's note #730 after #436): the border, the muted text colour mixed
// 70 % into the field's fill, measured 2.90:1 against Cloud's field and about 3.0 against Abyss's card. Computed here from
// the themes' own tokens (openvibe-shared builtin-themes), the way color-mix in srgb blends them.
//   node test/login-field-border.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const T = require('openvibe-shared/builtin-themes');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'login.css'), 'utf8');
const m = /\.field input\{[^}]*border:1px solid color-mix\(in srgb,var\(--text-muted\) (\d+)%,var\(--bg-input\)\)/.exec(css);
assert.ok(m, 'the field border is the muted colour mixed into the field');
const share = Number(m[1]) / 100;

const list = T.THEMES || T.themes || T.BUILTIN_THEMES || T;
const all = Array.isArray(list) ? list : Object.values(list);
const tokens = (slug) => { const t = all.find((x) => x && x.slug === slug); assert.ok(t, slug); return T.deriveTokens ? T.deriveTokens(t.variables, t.mode) : t.variables; };
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const mix = (a, b, p) => a.map((v, i) => Math.round(v * p + b[i] * (1 - p)));

for (const slug of ['cloud', 'abyss', 'vibe']) {
    const v = tokens(slug);
    const field = hex(v['--bg-input']), card = hex(v['--bg-card']);
    const edge = mix(hex(v['--text-muted']), field, share);
    assert.ok(ratio(edge, field) >= 3, `${slug}: the edge on the field ${ratio(edge, field).toFixed(2)}:1`);
    assert.ok(ratio(edge, card) >= 3, `${slug}: the edge on the card ${ratio(edge, card).toFixed(2)}:1`);
}
console.log(`login-field-border: the field edge (${Math.round(share * 100)} % muted) reads at 3:1 on field and card in Cloud, Abyss and Vibe`);
