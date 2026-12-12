'use strict';
/**
 * The home's "Right now" (12-12, the owner, UI note 572: "pulse/feed should be same"; plan 10k): its live rail stays,
 * and what is new under it is a glimpse of the same feed as the menu's Feed and Community's Pulse (OpenVibeHome.feed,
 * glimpse), on Network's own /api/frame/feed. The script is deferred and asks for ov-home.js only near the section; the
 * server's parts stay for a reader without script or when the feed does not answer; "More of the feed" opens the menu's
 * Feed door (else Pulse).
 *
 *   node test/home-now-glimpse.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'now-glimpse.js'), 'utf8');

assert.match(html, /<script src="\/js\/now-glimpse\.js" defer><\/script>/, 'deferred, never on the first paint');
assert.match(js, /frameBase: '\/api\/frame',/, 'Network\'s own feed');
assert.match(js, /glimpse: wide \? 4 : \(mid \? 3 : 3\),/);
assert.match(js, /new IntersectionObserver\([\s\S]*rootMargin: '800px 0px'/, 'ov-home.js only near the section');
assert.match(js, /var parts = function \(\) \{ return section\.querySelectorAll\('\.now-tab-r, \.now-tabs, \[data-now-part\]'\); \};/, 'the server\'s parts are what the cards replace');
assert.match(js, /feedMissing: function \(\) \{ box\.remove\(\); \},/, 'no feed: the parts stay');
assert.ok(!/#now-live|now-live/.test(js), 'the live rail is never touched');
assert.match(js, /var tab = document\.querySelector\('\.ovs-starttabs \.ovs-tab\[data-tab="feed"\]'\);/, 'More opens the menu on its Feed');
assert.match(js, /location\.href = 'https:\/\/openvibe\.community\/pulse'/, 'else Pulse');
console.log('home Right now: the live rail, then the feed\'s glimpse');
