/**
 * Community records a reply as a chat for the person who posted it (12-17, M11): it holds
 * media.views.record on the media audience, scoped to its own namespace, and nobody else does.
 *
 * This test is the gate the D19 review asked for: it must prove ACTIVE scoped issuance on the
 * released contract Network pins, never the no-op branch. Until Contracts #527 (media.views.record)
 * has merged and released and this pin names that release, the first assertion fails loudly and the
 * caller (Community's recordChat) stays inert: Network mints no token for an unknown capability,
 * so no token carrying the record cap can reach Media. Bumping the pin to the release that carries
 * the capability is the one-line change that turns this green; the conditional seed in
 * principals.js then seeds the grant at boot.
 *
 *   node test/media-views-record-grant.test.js
 */
'use strict';
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const known = contracts.capabilities.get('media.views.record');
assert.ok(known, 'the pinned contracts know media.views.record (release carrying Contracts #527)');
assert.strictEqual(known.status, 'active', 'media.views.record is active');
assert.strictEqual(known.visibility, 'internal', 'internal: no outside app records views as a person');

const rows = principals.DEFAULT_GRANTS.filter((g) => g[1] === 'media.views.record');
assert.deepStrictEqual(rows, [['community', 'media.views.record', 'openvibe.media', ['community']]],
    'Community — and only Community — may record views for its people, in its own namespace only');
console.log('media views record grant: active scoped issuance verified on the pinned contract');
