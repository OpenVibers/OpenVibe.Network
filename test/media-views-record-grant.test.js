/**
 * Community records a reply as a chat for the person who posted it (12-17, M11): it holds
 * media.views.record on the media audience and nobody else does. The grant seeds only once the pinned
 * contracts know the capability (the conditional DEFAULT_GRANTS pattern), so before that pin round the
 * row is absent by design and Media's act-for stays inert.
 *
 *   node test/media-views-record-grant.test.js
 */
'use strict';
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const rows = principals.DEFAULT_GRANTS.filter((g) => g[1] === 'media.views.record');
const known = contracts.capabilities.get('media.views.record');
if (known) {
    assert.strictEqual(known.status, 'active', 'media.views.record is an active capability');
    assert.deepStrictEqual(rows, [['community', 'media.views.record', 'openvibe.media', ['community']]],
        'Community — and only Community — may record views for its people');
} else {
    assert.deepStrictEqual(rows, [], 'before the contracts pin knows the capability, no grant seeds (act-for inert)');
}
console.log('media views record grant: ok');
