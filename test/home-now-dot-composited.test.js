'use strict';
// The home's "Right now" dot pulses as a ring of its own that only grows and fades (2026-11-28): a box-shadow that changed
// every frame repainted the whole page while it sat still (a sweep of all 61 homes for endless repaints found it here).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'home', 'render.js'), 'utf8');
assert.ok(!/\.now-dot\{[^}]*animation/.test(src), 'the dot itself does not animate');
assert.ok(/\.now-dot::after\{[^}]*animation:now-pulse 2s infinite\}/.test(src), 'its ring does');
const frames = /@keyframes now-pulse\{(.*?)\}\}/.exec(src)[1];
assert.ok(!/box-shadow/.test(frames) && /transform:scale\(/.test(frames) && /opacity:0/.test(frames), `the ring only grows and fades: ${frames}`);
console.log('home-now-dot-composited: the Right now dot rings on the compositor');
