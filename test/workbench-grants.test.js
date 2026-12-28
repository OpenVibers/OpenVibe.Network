'use strict';
/**
 * The Workbench's notes (staff only, 12-26) live on OpenVibe.Codes, and the Companion's token says nothing about a role.
 * So Codes asks who is staff: network.staff.read, on Network alone, and no other staff power comes with it.
 */
const assert = require('assert');
const principals = require('../server/identity/principals');

const rows = principals.DEFAULT_GRANTS.filter((g) => g[0] === 'codes' && /staff/.test(g[1]));
assert.strictEqual(rows.length, 1, `Codes' staff grants: ${rows.map((g) => g[1]).join(', ')}`);
assert.strictEqual(rows[0][1], 'network.staff.read');
assert.deepStrictEqual(rows[0][3], []);
const holders = principals.DEFAULT_GRANTS.filter((g) => g[1] === 'network.staff.read').map((g) => g[0]).sort();
assert.ok(holders.includes('codes') && !holders.includes('companion'), holders.join(', '));
console.log('workbench grants: Codes may ask who is staff, nothing more');
