'use strict';
// openvibe.my's header face (12-10, UI note #454): the page shipped <img id="user-avatar" src="">, an image that
// "did not load" until /api/me answered (and for good if it never did). The face starts with no source and stays
// hidden, keeping its place, until profile.js gives it one.
//   node test/my-header-avatar.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public/my.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/css/my.css'), 'utf8');
const profile = fs.readFileSync(path.join(ROOT, 'public/js/my/profile.js'), 'utf8');

const empty = html.match(/<img\b[^>]*\bsrc=(""|'')[^>]*>/g) || [];
assert.deepStrictEqual(empty, [], 'no image on the account page starts with an empty source');
assert.ok(/<img class="avatar" id="user-avatar" alt="">/.test(html), 'the header face has no source until profile.js sets one');
assert.ok(/\.me-face \.avatar:not\(\[src\]\)\s*\{\s*visibility:\s*hidden;\s*\}/.test(css), 'a face with no source is hidden, keeping its place');
assert.ok(/avatar\.src = avatarSrc\(user, 96\);/.test(profile) && /avatar\.onerror = \(\) => \{ avatar\.src = fallback; \};/.test(profile), 'profile.js sets the face and falls back to the placeholder');
console.log('my-header-avatar: ok');
