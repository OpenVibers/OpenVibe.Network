/**
 * OpenVibe.MediaHub's membership read (12-08): a member's drive holds more (Plus 100 GB, Pro 250 GB), so MediaHub reads
 * a person's membership from Billing's entitlements, and holds nothing else of Billing's.
 *
 *   node test/media-hub-membership-grant.test.js
 */
'use strict';
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const billing = principals.DEFAULT_GRANTS.filter((g) => g[0] === 'media-hub' && /^billing\./.test(g[1]));
assert.deepStrictEqual(billing.map((g) => [g[1], g[2], g[3]]), [['billing.entitlement.check', 'openvibe.billing', []]],
    'media-hub checks an entitlement, nothing more of Billing\'s');
const cap = contracts.capabilities.get('billing.entitlement.check');
assert.ok(cap && cap.status === 'active', 'an active capability');
console.log('media-hub membership grant: ok');
