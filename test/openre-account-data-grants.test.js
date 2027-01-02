'use strict';
/**
 * OpenRestream in a person's export and deletion (2027-01-01, OpenRestream#707): a deliberate grant for this one purpose.
 * Client openre pushes its export part and confirms a deletion at Network, and subscribes to the two account topics on
 * the bus; so Network waits for it, as for every other service that keeps a person's rows. This lists every right the
 * client openre holds, so any new one is a change someone reads here.
 *
 *   node test/openre-account-data-grants.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const mine = (client) => principals.DEFAULT_GRANTS.filter((g) => g[0] === client)
    .map(([, cap, aud, ns]) => `${aud} ${cap}${ns.length ? ` [${ns.join(', ')}]` : ''}`).sort();

assert.deepStrictEqual(mine('openre'), [
    'openvibe.events events.event.publish', // its session and output events
    'openvibe.events events.subscription.manage', // network.account.export_requested and network.account.deleted
    'openvibe.live live.lineage.resolve', // a stream's channel and owner
    'openvibe.live live.openre.feed.write', // a new worker takes the one feed without a drop
    'openvibe.live live.openre.slot.bind', // OpenVibe Live on by default
    'openvibe.media media.object.upload [live, media-hub]', // recordings and thumbnails
    'openvibe.media media.object.read [live]', // Always on: a chosen recording's state and signed address, Live's tenant only
    `${principals.SELF_AUDIENCE} network.account.deletion.confirm`, // it confirms what it erased
    `${principals.SELF_AUDIENCE} network.account.export.contribute`, // it pushes its export part
].sort(), 'client openre may do exactly this');

// The two account rights put OpenRestream among the services a deletion and an export wait for.
for (const cap of ['network.account.export.contribute', 'network.account.deletion.confirm']) {
    assert.ok(principals.DEFAULT_GRANTS.some((g) => g[0] === 'openre' && g[1] === cap && g[2] === principals.SELF_AUDIENCE && g[3].length === 0), `openre holds ${cap} on Network, with no namespaces`);
}

// Nothing of it is revoked again at boot, and each right is one the contracts name.
assert.deepStrictEqual(principals.REVOKED_GRANTS.filter((g) => g[0] === 'openre'), [], 'no openre grant is revoked');
for (const cap of ['network.account.export.contribute', 'network.account.deletion.confirm', 'events.subscription.manage']) {
    const c = contracts.capabilities.get(cap);
    assert.ok(c && c.status === 'active', `${cap} is in the contracts`);
}
console.log('openre account-data grants: exactly what OpenRestream may do');
