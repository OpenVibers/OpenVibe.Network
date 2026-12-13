'use strict';
// The home's words are at least 12 px (the owner's floor; 11-28, a phone audit found "145k visits this week" at 11 px).
// The visit counts, the orbs' names, their small lines and the "soon" tags are 12 px now; the constellation's SVG text
// scales with its drawing and is not a CSS size.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const small = html.split('\n').filter((ln) => !(/cs-soon/.test(ln) && /text\{/.test(ln))).join('\n')
    .match(/font-size:\s*(?:(?:[0-9]|1[01])(?:\.\d+)?px|0?\.[0-6]\d*rem)/g) || [];
assert.deepStrictEqual(small, [], `no CSS size under 12 px on the home: ${small.join(', ')}`);
assert.ok(/\.intent-n\{[^}]*font-size:12px/.test(html), 'the visit counts are 12 px');
// The renderer's own sections (Right now, the popular list, the network's numbers): words at 12 px; an icon (i) may be smaller.
const render = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'render.js'), 'utf8');
const words = (render.match(/[a-zA-Z0-9_.> -]{0,60}\{[^}]*font-size:(?:[0-9]|1[01])(?:\.\d+)?px/g) || []).filter((r) => !/ i\{/.test(r));
assert.deepStrictEqual(words, [], `the renderer's words are 12 px or more: ${words.join(' | ')}`);
// 12-13 (UI note #691): on a phone the small orbit icons were 26 px places to tap; each keeps its look and gets an
// invisible 44 px area around it (26 + 2 × 9).
assert.ok(/\.orb-node\{width:26px;height:26px;margin:-13px\}/.test(html), 'the small orbit icon is 26 px on a phone');
assert.ok(/\.orb-node:not\(\.is-big\)::after\{content:'';position:absolute;inset:-9px;border-radius:50%\}/.test(html), 'and its tap area is 44 px');
console.log('home-12px-floor: every word on the home is at least 12 px');
