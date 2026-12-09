/**
 * OpenVibe.Mail's membership read (12-09): a member has more own addresses (Plus 2 and a short name, Pro 10), so Mail reads
 * a person's membership from Billing's entitlements, and holds nothing else of Billing's.
 *
 *   node test/mail-membership-grant.test.js
 */
'use strict';
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const billing = principals.DEFAULT_GRANTS.filter((g) => g[0] === 'mail' && /^billing\./.test(g[1]));
assert.deepStrictEqual(billing.map((g) => [g[1], g[2], g[3]]), [['billing.entitlement.check', 'openvibe.billing', []]],
    'mail checks an entitlement, nothing more of Billing\'s');
const cap = contracts.capabilities.get('billing.entitlement.check');
assert.ok(cap && cap.status === 'active', 'an active capability');
console.log('mail membership grant: ok');
