'use strict';
// A site's full name (server/frame/sites.js fullName): OpenRe.Stream is a brand of its own, never "OpenVibe.OpenRe.Stream"
// (the owner's screenshot of the home page's cards, 2026-10-28; Contracts 0.467.0 spells it OpenRe.Stream); the others
// are OpenVibe.<name>.
const assert = require('assert');
const { SITES, fullName } = require('../server/frame/sites');

assert.strictEqual(fullName({ name: 'OpenRe.Stream' }), 'OpenRe.Stream');
assert.strictEqual(fullName({ name: 'Live' }), 'OpenVibe.Live');
assert.strictEqual(fullName({ name: 'VIP' }), 'OpenVibe.VIP');
const names = SITES.map(fullName);
assert.ok(names.includes('OpenRe.Stream'), 'the catalog has OpenRe.Stream');
assert.ok(!names.some((n) => /^OpenVibe\.Open/.test(n)), `no doubled brand: ${names.filter((n) => /^OpenVibe\.Open/.test(n))}`);
console.log('site-names: OpenRe.Stream is its own name, the rest OpenVibe.<name> ok');
