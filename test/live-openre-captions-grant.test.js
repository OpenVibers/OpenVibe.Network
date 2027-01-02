'use strict';
// Captions on the other platforms: Live hands the final caption lines of a stream to its OpenRestream session, for the places
// that take captions. One capability the pinned contracts know, held by Live alone.
//   node test/live-openre-captions-grant.test.js
const assert = require('assert');
const { capabilities } = require('openvibe-contracts');
const { DEFAULT_GRANTS } = require('../server/identity/principals');

assert.ok(capabilities.get('openre.session.captions'), 'the pinned openvibe-contracts knows the capability');
assert.deepStrictEqual(DEFAULT_GRANTS.filter((g) => g[1] === 'openre.session.captions').map((g) => [g[0], g[2]]), [['live', 'openvibe.openre']], 'Live, for OpenRestream, and nobody else');
console.log('live openre captions grant: all checks passed');
