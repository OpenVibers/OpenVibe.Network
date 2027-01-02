'use strict';
// Always on: OpenRestream asks Media about the recordings a streamer chose to play again (is it theirs, public, finished)
// and for a signed address to play them from. It reads Live's tenant only, and deletes nothing.
//   node test/openre-media-read-grant.test.js
const assert = require('assert');
const { capabilities } = require('openvibe-contracts');
const { DEFAULT_GRANTS } = require('../server/identity/principals');

assert.ok(capabilities.get('media.object.read'), 'the pinned openvibe-contracts knows the capability');
const media = DEFAULT_GRANTS.filter((g) => g[0] === 'openre' && g[2] === 'openvibe.media').map((g) => [g[1], g[3]]);
assert.deepStrictEqual(media, [['media.object.upload', ['live', 'media-hub']], ['media.object.read', ['live']]], 'it records, and reads Live\'s recordings; nothing more');
console.log('openre media read grant: all checks passed');
