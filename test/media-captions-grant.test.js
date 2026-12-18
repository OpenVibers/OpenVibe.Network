'use strict';
/**
 * Media's transcript translations endpoint (OpenVibe.Media #685) reads stored translated caption tracks from
 * OpenVibe.AI under AI's narrow internal read contract. That hop must use a dedicated Media grant: svc:media,
 * capability ai.run.read (known to the pinned contracts) and only the media.captions namespace; not the generic
 * orientation grant, not a wildcard and not another service's namespaces.
 *
 *   node test/media-captions-grant.test.js
 */
const assert = require('assert');
const { capabilities } = require('openvibe-contracts');
const { DEFAULT_GRANTS } = require('../server/identity/principals');

const CAP = 'ai.run.read';
const AUDIENCE = 'openvibe.ai';
const NS = 'media.captions';
assert.ok(capabilities.get(CAP), 'the pinned openvibe-contracts knows ai.run.read');
const grants = DEFAULT_GRANTS.filter((g) => g[0] === 'media' && g[2] === AUDIENCE);
assert.deepStrictEqual(grants.map((g) => [g[1], g[3]]).sort(), [
    ['ai.run.create', ['pics.orientation']],
    [CAP, [NS]],
], 'Media holds exactly its orientation workflow grant and the dedicated captions read grant on AI');
assert.ok(!grants.some((g) => g[3].some((n) => n === '*' || n.endsWith('.*'))), 'no wildcard namespace is granted to Media on AI');
assert.ok(!DEFAULT_GRANTS.some((g) => g[0] !== 'media' && Array.isArray(g[3]) && g[3].includes(NS)), 'only Media holds the media.captions namespace');
assert.ok(!DEFAULT_GRANTS.some((g) => g[1] === CAP && g[2] !== AUDIENCE), 'the read grant belongs to AI alone');
console.log('media captions grant: dedicated ai.run.read media.captions grant only');
