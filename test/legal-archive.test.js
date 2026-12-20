'use strict';
// plan-public-chat-1218 piece 5, Network half: the shared legal template (Shared #879, in the pinned
// openvibe-shared) carries a network privacy section linking Chat's public archive and its switch.
// This fails on the old pin (v4.468.0 legal.js has no archive section) and passes on v4.473.0.
const assert = require('assert');
const legal = require('openvibe-shared/legal');

const network = legal.page('privacy', { id: 'network', service: 'network', host: 'openvibe.network', name: 'OpenVibe.Network', profile: 'account' });
assert.ok(network.includes('Public chat, archived by OpenVibe.Chat'), 'network privacy links the Chat archive');
assert.ok(network.includes('https://openvibe.chat/logs'), 'links the archive');
assert.ok(network.includes('https://openvibe.chat/privacy'), 'links the Chat privacy policy');
assert.ok(network.includes('Show my public chat messages in the public archive'), 'names the switch');
assert.ok(!network.includes('The public chat archive</h'), 'network gets the link section, not the full Chat section');

const live = legal.page('privacy', { id: 'live', service: 'live', host: 'openvibe.live', name: 'OpenVibe.Live', profile: 'streaming' });
assert.ok(!live.includes('Public chat, archived by OpenVibe.Chat'), 'other sites do not carry the network section');

const chat = legal.page('privacy', { id: 'chat', service: 'chat', host: 'openvibe.chat', name: 'OpenVibe.Chat', profile: 'ugc' });
assert.ok(chat.includes('The public chat archive'), 'chat keeps its full section');
console.log('legal-archive: network privacy carries the public-chat-archive link section (shared pin): passed');
