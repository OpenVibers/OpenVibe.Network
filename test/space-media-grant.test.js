/**
 * Space's files in OpenVibe.Media (the owner, 12-11: "leverage OpenVibe.Media … for assets on Space … then we don't have
 * to have so much on the main server"): Space's object store writes each deploy file through to Media and reads a local
 * miss back, so its service principal holds Media's four object capabilities, only in its own `space` namespace.
 *
 *   node test/space-media-grant.test.js
 */
'use strict';
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const rows = principals.DEFAULT_GRANTS.filter((g) => g[0] === 'space' && /^media\.object\./.test(g[1]));
assert.deepStrictEqual(rows.map((g) => [g[1], g[2], g[3]]).sort(), [
    ['media.object.delete', 'openvibe.media', ['space']],
    ['media.object.list', 'openvibe.media', ['space']],
    ['media.object.read', 'openvibe.media', ['space']],
    ['media.object.upload', 'openvibe.media', ['space']],
], 'Space holds upload, read, list and delete on Media, in its own namespace only');
for (const row of rows) {
    const c = contracts.capabilities.get(row[1]);
    assert.ok(c && c.status === 'active', `${row[1]} is an active capability`);
}
console.log('space media grant: ok');
