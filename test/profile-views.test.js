'use strict';
// Network profile pages record an open view (plan views-analytics, network:profile kind): the page carries
// <meta name="ov-open-view"> with { service: 'network', kind: 'profile', id: <lowercase handle>, site: 'network',
// creator: <subject when valid> }, loads openvibe-shared's ov-views.js and calls OpenVibeViews.open once. An invalid
// or missing subject is never attributed as creator; an account without a handle or no account has no ref.
//   node test/profile-views.test.js
const assert = require('assert');
const { profileViewRef, renderPage } = require('../server/profile/public');

const A = 'usr_01JZ0000000000000000000AAA';
const BAD = 'usr_short';
const user = (extra = {}) => ({
    username: 'Ana', display_name: 'Ana', subject_id: A, profile_color: '#3b82f6', created_at: '2026-10-01 10:00:00', ...extra,
});
const inv = { total: 0, items: [], showcase: [], badges: [], achievements: { total: 0, games: [] } };
const metaRef = (html) => {
    const m = /<meta name="ov-open-view" content="([^"]*)">/.exec(html);
    if (!m) return null;
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
};

assert.deepStrictEqual(profileViewRef(user()), { service: 'network', kind: 'profile', id: 'ana', site: 'network', creator: A }, 'one ref per lowercase handle with the creator subject');
assert.deepStrictEqual(profileViewRef(user({ subject_id: BAD })), { service: 'network', kind: 'profile', id: 'ana', site: 'network' }, 'an invalid subject is never attributed');
assert.deepStrictEqual(profileViewRef(user({ subject_id: null })), { service: 'network', kind: 'profile', id: 'ana', site: 'network' }, 'no subject leaves creator out');
assert.strictEqual(profileViewRef({ username: '   ', subject_id: A }), null, 'no handle, no ref');
assert.strictEqual(profileViewRef(null), null, 'no person, no ref');

// A public profile: the meta ref, the shared views client and the open call are all on the page.
let html = renderPage(user(), inv);
assert.deepStrictEqual(metaRef(html), { service: 'network', kind: 'profile', id: 'ana', site: 'network', creator: A }, 'the public profile carries its view ref');
assert.ok(html.includes('<script src="/shared/ov-views.js" defer></script>'), 'the shared views client is loaded');
assert.ok(html.indexOf('/shared/ov-views.js') < html.indexOf('/shared/navbar.js'), 'ov-views.js loads before the navbar');
assert.ok(html.includes('window.OpenVibeViews&&typeof window.OpenVibeViews.open===\'function\'') && html.includes('window.OpenVibeViews.open(ref)'), 'the page calls OpenVibeViews.open with the meta ref');

// A hidden (not indexed) profile still counts its own views; an invalid subject is not stored as creator.
html = renderPage(user({ profile_public: 0 }), null);
assert.ok(html.includes('This profile is private.'), 'the hidden profile is private');
assert.deepStrictEqual(metaRef(html), { service: 'network', kind: 'profile', id: 'ana', site: 'network', creator: A }, 'a hidden profile still records its own view');
html = renderPage(user({ subject_id: BAD }), inv);
assert.deepStrictEqual(metaRef(html), { service: 'network', kind: 'profile', id: 'ana', site: 'network' }, 'a profile with a bad subject has no creator field');
assert.ok(!html.includes('"creator"'), 'no creator attribution leaks into the page');

console.log('profile views: network:profile ref, shared client and open call, invalid subjects refused: passed');
