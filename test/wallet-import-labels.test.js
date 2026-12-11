'use strict';
// 12-11 (Codex's wallet check): every one of the owner's Vibes lines read "for something on OpenVibe": they are rows
// carried over from OpenVibe.Live's own ledger (Billing type import). Each now says what it was there.
const assert = require('assert');
const { describe } = require('../server/wallet/routes');

const bought = describe({ type: 'import', metadata: { live: { id: 25, type: 'purchase', amount: 1000000, message: 'Purchased 10000 Hobo Bucks' }, note: '', rates: {} } });
assert.strictEqual(bought.label, 'for buying Vibes');
assert.strictEqual(bought.detail, 'On OpenVibe.Live, before Billing');
const tipped = describe({ type: 'import', metadata: { live: { id: 304, type: 'donation', amount: 100, message: 'test' } } });
assert.strictEqual(tipped.label, 'for a tip to a creator');
assert.strictEqual(tipped.detail, 'test', 'the tip keeps its message');
const moved = describe({ type: 'import', metadata: { rates: {}, opening_balance: 1026000 } });
assert.strictEqual(moved.label, 'for moving your OpenVibe.Live balance to Billing');
const other = describe({ type: 'import', metadata: {} });
assert.strictEqual(other.label, 'for something carried over from OpenVibe.Live');
for (const d of [bought, tipped, moved, other]) assert.ok(!/for something on OpenVibe$/.test(d.label), d.label);
// Today's rows are unchanged.
assert.strictEqual(describe({ type: 'purchase', metadata: {} }).label, 'for buying Vibes');
console.log('wallet-import-labels: rows carried over from Live say what they were');
