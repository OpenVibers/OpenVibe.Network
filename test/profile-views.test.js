'use strict';
// Network profile pages record an open view (plan views-analytics, network:profile kind): the page carries
// <meta name="ov-open-view"> with { service: 'network', kind: 'profile', id: <stable subject>, site: 'network' },
// loads openvibe-shared's ov-views.js and calls OpenVibeViews.open once. A hidden profile, a QA/test account, a
// DNT/GPC request, an invalid/missing subject or a profile without a handle has no ref (no private-ID exposure,
// no ordinary public views from QA visits).
//   node test/profile-views.test.js
const assert = require('assert');
const { profileViewRef, renderPage } = require('../server/profile/public');

const A = 'usr_01JZ0000000000000000000AAA';
const BAD = 'usr_short';
const user = (extra = {}) => ({
    username: 'Ana', display_name: 'Ana', subject_id: A, profile_color: '#3b82f6', created_at: '2026-10-01 10:00:00', profile_public: 1, ...extra,
});
const inv = { total: 0, items: [], showcase: [], badges: [], achievements: { total: 0, games: [] } };
const metaRef = (html) => {
    const m = /<meta name="ov-open-view" content="([^"]*)">/.exec(html);
    if (!m) return null;
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&'));
};

assert.deepStrictEqual(profileViewRef(user()), { service: 'network', kind: 'profile', id: A, site: 'network' }, 'the stable subject is the item key (rename-safe, no client creator)');
assert.strictEqual(profileViewRef(user({ subject_id: BAD })), null, 'an invalid subject has no ref');
assert.strictEqual(profileViewRef(user({ subject_id: null })), null, 'no subject has no ref');
assert.strictEqual(profileViewRef({ username: '   ', subject_id: A }), null, 'no handle, no ref');
assert.strictEqual(profileViewRef(null), null, 'no person, no ref');
assert.strictEqual(profileViewRef(user({ is_test: 1 })), null, 'a QA/test account never counts ordinary public views');
assert.strictEqual(profileViewRef(user({ profile_public: 0 })), null, 'a privacy-hidden profile exposes no immutable subject in a beacon');
assert.strictEqual(profileViewRef(user({ profile_public: null })), null, 'NULL profile_public is private, matching pageHandler');
assert.strictEqual(profileViewRef(user({ profile_public: undefined })), null, 'missing profile_public is private, matching pageHandler');
assert.deepStrictEqual(profileViewRef(user({ profile_public: 1 })), profileViewRef(user({ profile_public: 1 })), 'only explicitly public (1) profiles carry a view ref');
assert.strictEqual(profileViewRef(user(), { track: false }), null, 'a DNT/GPC request is untracked');

// A public profile: the meta ref, the shared views client and the open call are all on the page, with no client creator.
let html = renderPage(user(), inv);
assert.deepStrictEqual(metaRef(html), { service: 'network', kind: 'profile', id: A, site: 'network' }, 'the public profile carries its stable view ref');
assert.ok(html.includes('<script src="/shared/ov-views.js" defer></script>'), 'the shared views client is loaded');
assert.ok(html.indexOf('/shared/ov-views.js') < html.indexOf('/shared/navbar.js'), 'ov-views.js loads before the navbar');
assert.ok(html.includes("window.OpenVibeViews&&typeof window.OpenVibeViews.open==='function'") && html.includes('window.OpenVibeViews.open(ref)'), 'the page calls OpenVibeViews.open with the meta ref');
assert.ok(html.includes("!(navigator.globalPrivacyControl===true||navigator.doNotTrack==='1')"), 'the page checks the browser DNT/GPC preference before starting the view');
assert.ok(!html.includes('"creator"'), 'no client creator attribution is rendered');

// A hidden (not indexed) profile keeps its immutable subject out of the HTML and sends no view beacon.
html = renderPage(user({ profile_public: 0 }), null);
assert.ok(html.includes('This profile is private.'), 'the hidden profile is private');
assert.strictEqual(metaRef(html), null, 'a hidden profile has no view ref');
assert.ok(!html.includes(A) && !html.includes('ov-views.js') && !html.includes('OpenVibeViews.open'), 'a hidden profile leaks no subject and sends no view');
// QA/test profile: no ordinary public view.
html = renderPage(user({ is_test: 1 }), inv);
assert.strictEqual(metaRef(html), null, 'a QA/test profile has no view ref');
assert.ok(!html.includes('ov-views.js') && !html.includes('OpenVibeViews.open'), 'a QA direct visit sends no view beacon');
// A public profile with a bad subject has no ref; DNT/GPC suppresses tracking.
html = renderPage(user({ subject_id: BAD }), inv);
assert.strictEqual(metaRef(html), null, 'a profile with a bad subject has no ref');
html = renderPage(user(), inv, undefined, undefined, null, [], { track: false });
assert.strictEqual(metaRef(html), null, 'DNT/GPC request carries no view ref');
assert.ok(!html.includes('ov-views.js'), 'DNT/GPC request loads no view client');

console.log('profile views: stable subject key, no client creator, hidden/QA/DNT exclusions: passed');
