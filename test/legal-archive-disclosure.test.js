'use strict';
// The archive clause in the network's privacy page (plan-public-chat-1218 piece 5): the words
// follow the network's own switch. The shared legal kit renders the present tense when the
// archive is live and the launch words when it is not, so the page never promises an archive
// that is not there and never calls a live archive a preparation.
//   node test/legal-archive-disclosure.test.js
const assert = require('assert');
const { legalSite } = require('../server/legal-site');

// The site identity the shared kit needs, unchanged by the archive state.
{
    const s = legalSite({});
    assert.strictEqual(s.id, 'network');
    assert.strictEqual(s.service, 'network');
    assert.strictEqual(s.host, 'openvibe.network');
    assert.strictEqual(s.profile, 'account');
    assert.strictEqual(s.name, 'OpenVibe.Network');
}

// The archive state: live only when the operator says Chat's archive is open.
{
    assert.strictEqual(legalSite({ OV_CHAT_ARCHIVE: '1' }).archive, 'live', 'the archive is open: the page says so');
    assert.strictEqual(legalSite({}).archive, 'preparing', 'no switch: the page keeps the launch words');
    assert.strictEqual(legalSite({ OV_CHAT_ARCHIVE: '0' }).archive, 'preparing', 'the switch is off: the page keeps the launch words');
    assert.strictEqual(legalSite({ OV_CHAT_ARCHIVE: 'true' }).archive, 'preparing', 'only 1 turns it on, like the other flags');
}

console.log('legal archive disclosure: all checks passed');
