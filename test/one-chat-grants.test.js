'use strict';
/**
 * One system for every outside platform (contracts 0.524.0): who may do what at OpenRestream, and OpenRestream at Live.
 * Each right is one service's for one audience; a person's own machine holds one right there, for its owner.
 *
 *   node test/one-chat-grants.test.js
 */
const assert = require('assert');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');

const holders = (cap) => principals.DEFAULT_GRANTS.filter((g) => g[1] === cap).map((g) => [g[0], g[2], g[3]]);

assert.deepStrictEqual(holders('live.openre.feed.write'), [['openre', 'openvibe.live', []]], 'only OpenRestream moves the feed of a live stream');
for (const cap of ['openre.chat.read', 'openre.chat.write']) assert.deepStrictEqual(holders(cap), [['chat', 'openvibe.openre', []]], `only Chat holds ${cap}`);
assert.deepStrictEqual(holders('openre.chat.moderate'), [['chat', 'openvibe.openre', []]], 'only Chat carries a ban to the other platforms (ban once)');

// The rights are the ones the contracts name, and Live's own are what its Restream tab needs.
for (const cap of ['live.openre.feed.write', 'openre.chat.read', 'openre.chat.write', 'openre.chat.moderate', 'openre.output.write']) {
    const c = contracts.capabilities.get(cap);
    assert.ok(c && c.status === 'active', `${cap} is in the contracts`);
}

// A person's own machine: one right at OpenRestream, nothing on chats, streams or sessions.
assert.deepStrictEqual(principals.NODE_GRANTS.filter(([aud]) => aud === 'openvibe.openre'), [['openvibe.openre', 'openre.output.write']], 'a machine takes its owner\'s outputs, and that is all');
console.log('one chat: each right has one holder, and a machine has one');
