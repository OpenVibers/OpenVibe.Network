'use strict';
// openvibe.my's header face (12-10, UI note #454): the page shipped <img id="user-avatar" src="">, an image that
// "did not load" until /api/me answered (and for good if it never did). The face starts with no source and stays
// hidden, keeping its place, until the top card (my/card.js, from profile.js's renderHeader) gives it one: the person's
// own picture, else the letter at once and the drawing the bar shows (OV.face) over it, also when a picture breaks.
//   node test/my-header-avatar.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/my.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/css/my-frame.css'), 'utf8');
const card = fs.readFileSync(path.join(ROOT, 'public/js/my/card.js'), 'utf8');

const empty = html.match(/<img\b[^>]*\bsrc=(""|'')[^>]*>/g) || [];
assert.deepStrictEqual(empty, [], 'no image on the account page starts with an empty source');
assert.ok(/<img class="avatar" id="user-avatar" alt="">/.test(html), 'the header face has no source until profile.js sets one');
assert.ok(/\.me-face \.avatar:not\(\[src\]\)\s*\{\s*visibility:\s*hidden;\s*\}/.test(css), 'a face with no source is hidden, keeping its place');
assert.ok(/img\.src = user\.avatar_url \|\| letter;/.test(card) && /img\.onerror = \(\) => \{ img\.onerror = null; img\.src = letter; face\(true\); \};/.test(card), 'card.js sets the face and falls back to the placeholder, then the drawing');
console.log('my-header-avatar: ok');
