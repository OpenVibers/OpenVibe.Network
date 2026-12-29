'use strict';
// The same presentation stamp used for the home, raw HTML, and server-rendered themed heads.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stamp, firstPaintUrls } = require('../server/shared-rev');
const season = '/shared/theme-season.css?v=123456789abc';
const first = '/shared/theme-first.js?v=abcdef012345';
const options = { firstPaintUrls: () => [season, first] };
const fixed = '<!doctype html><html><head><title>Fixed overlay</title><style>body{background:#000}</style></head><body></body></html>';
const raw = '<!doctype html><html><head><meta charset="utf-8"><!--ov:look-boot--><style>:root{--accent:blue}</style></head><body></body></html>';
const generated = '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/css/site.css"></head><body><script src="/shared/theme-loader.js" defer></script></body></html>';
function assertHead(html, css = season) {
    const sheets = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/g)].map(m => m[0]);
    assert.ok(sheets[0]?.includes(css), 'season is the first stylesheet');
    assert.ok(html.includes(`<link rel="stylesheet" href="${css}">\n<script src="${first}"></script>`), 'hashed external first-paint pair is adjacent and ordered');
    assert.equal((html.match(/\/shared\/theme-season\.css\?v=/g) || []).length, 1);
    assert.equal((html.match(/\/shared\/theme-first\.js\?v=/g) || []).length, 1);
    if (html.includes('/shared/theme-loader.js')) assert.match(html, /<script src="\/shared\/theme-loader\.js(?:\?v=[a-f0-9]{12})?" defer>/);
}
for (const html of [raw, generated, generated.replace('</head>', '<link rel="stylesheet" href="/shared/theme-season.css"></head>'),
    generated.replace('</head>', '<script src="/shared/theme-first.js"></script></head>')]) {
    const painted = stamp(html, options);
    assertHead(painted);
    assert.equal(stamp(painted, options), painted, 'stamp is idempotent (cached public file then send)');
    assertHead(stamp(painted, { firstPaintUrls: () => ['/shared/theme-season.css?v=987654321abc', first] }), '/shared/theme-season.css?v=987654321abc');
}
assert.equal(stamp(fixed, options), fixed, 'fixed-colour page does not get the theme');
assert.equal(stamp(raw, { firstPaintUrls: () => null }), raw, 'old pin keeps the original look boot');
for (const name of fs.readdirSync(path.join(__dirname, '..', 'public')).filter(n => n.endsWith('.html'))) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', name), 'utf8');
    if (html.includes('<!--ov:look-boot-->')) assertHead(stamp(html, options));
}
// Future release integration: use actual pin addresses, never a guessed hash.
const actual = firstPaintUrls();
if (actual) {
    const html = stamp(raw);
    assert.ok(html.includes(actual[0]) && html.includes(actual[1]));
} else assert.equal(stamp(raw), raw, 'currently pinned older Shared has no first-paint pair');
console.log('first paint head: guarded hashed pair, all marked static pages, server heads, opt-out and fresh season hash');
