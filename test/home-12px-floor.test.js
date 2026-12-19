'use strict';
// The home's words are at least 12 px (the owner's floor; 11-28, a phone audit found "145k visits this week" at 11 px).
// The visit counts, the panel's names, the badges and the "soon" tags are 12 px or more.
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
// 12-18: the orbit is gone; its places to tap are the hero's tiles now, every one at least 44 px (UI note #691's floor):
// the belt's tiles are 48 px and the showcase's 56 px (12-18 23:4x, it replaced the panel of 64 px tiles).
assert.ok(/tileOf\(site, 48\)\}<\/a>`/.test(render), 'the belt tiles are 48 px');
const showcase = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'showcase.js'), 'utf8');
assert.ok(/tileOf\(s\.site, 56\)/.test(showcase), 'the showcase tiles are 56 px');
const scenes = (showcase.match(/font-size:\s*(?:[0-9]|1[01])(?:\.\d+)?px/g) || []);
assert.deepStrictEqual(scenes, [], 'the showcase writes no size of its own under 12 px');
console.log('home-12px-floor: every word on the home is at least 12 px');
