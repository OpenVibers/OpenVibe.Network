'use strict';
// DNS-AID generator (plan-agent-web-1220 item 16): one zone's endpoints render to the SVCB leaves +
// TXT index Diagnostics reads over DoH; invalid input throws instead of publishing a lying zone.
//   node test/dnsaid.test.js
const assert = require('assert');
const { dnsAidRecords, zoneText } = require('../server/dnsaid');

const records = dnsAidRecords('openvibe.network', [
    { name: 'mcp', target: 'openvibe.network.', port: 8443, alpn: ['h2'] },
    { name: 'agent', target: 'openvibe.network', alpn: ['h2', 'h3'] },
]);
assert.deepStrictEqual(records, [
    { name: 'agent._agents.openvibe.network', type: 'SVCB', value: '1 openvibe.network. alpn="h2,h3"' },
    { name: 'mcp._agents.openvibe.network', type: 'SVCB', value: '1 openvibe.network. alpn="h2" port=8443' },
    { name: '_index._agents.openvibe.network', type: 'TXT', value: '"v=1 agent,mcp"' },
], 'sorted leaves with exact SVCB params, index last naming every endpoint');

assert.strictEqual(zoneText('Example.COM.', [{ name: 'agent', target: 'EXAMPLE.com', alpn: ['h2'] }]),
    'agent._agents.example.com. SVCB 1 example.com. alpn="h2"\n_index._agents.example.com. TXT "v=1 agent"\n',
    'zone file text is one record per line, names lowercased, trailing dots normalized');

assert.throws(() => dnsAidRecords('not a zone', [{ name: 'agent', target: 'openvibe.network', alpn: ['h2'] }]), /invalid zone/);
assert.throws(() => dnsAidRecords('openvibe.network', []), /at least one endpoint/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: '_index', target: 'openvibe.network', alpn: ['h2'] }]), /invalid endpoint name/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'bad name', target: 'openvibe.network', alpn: ['h2'] }]), /invalid endpoint name/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'localhost', alpn: ['h2'] }]), /invalid target/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: [] }]), /invalid alpn/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', port: 70000, alpn: ['h2'] }]), /invalid port/);
assert.throws(() => dnsAidRecords('openvibe.network', [
    { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
    { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
]), /duplicate endpoint/);

console.log('dnsaid: OK');
