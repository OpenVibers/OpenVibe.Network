'use strict';
/**
 * Media's transcript translations endpoint (OpenVibe.Media #685) reads stored translated caption tracks from
 * OpenVibe.AI under AI's narrow internal read contract. That hop uses a DEDICATED caption-read capability
 * (ai.captions.read), never the general ai.run.read used by the seller dashboard and run readers, and only the
 * media.captions namespace. AI refuses this capability on unrelated ai.run.read routes.
 *
 *   node test/media-captions-grant.test.js
 */
const assert = require('assert');
const { DEFAULT_GRANTS } = require('../server/identity/principals');

const CAP = 'ai.captions.read';
const AUDIENCE = 'openvibe.ai';
const NS = 'media.captions';
const grants = DEFAULT_GRANTS.filter((g) => g[0] === 'media' && g[2] === AUDIENCE);
assert.deepStrictEqual(grants.map((g) => [g[1], g[3]]).sort(), [
    [CAP, [NS]],
    ['ai.run.create', ['pics.orientation']],
], 'Media holds exactly its orientation workflow grant and the dedicated captions read grant on AI');
assert.ok(!DEFAULT_GRANTS.some((g) => g[1] === 'ai.run.read' && g[0] === 'media' && g[2] === AUDIENCE),
    'Media never receives the general ai.run.read capability');
assert.ok(!DEFAULT_GRANTS.some((g) => g[0] !== 'media' && g[1] === CAP), 'only Media holds the dedicated caption-read capability');
assert.ok(!grants.some((g) => g[3].some((n) => n === '*' || n.endsWith('.*'))), 'no wildcard namespace is granted to Media on AI');
assert.ok(!DEFAULT_GRANTS.some((g) => g[0] !== 'media' && Array.isArray(g[3]) && g[3].includes(NS)), 'only Media holds the media.captions namespace');
assert.ok(!DEFAULT_GRANTS.some((g) => g[1] === CAP && g[2] !== AUDIENCE), 'the caption-read grant belongs to AI alone');
console.log('media captions grant: dedicated ai.captions.read media.captions grant only');
