'use strict';
// DNS-AID generator (plan-agent-web-1220 item 16): parent pointer -> index -> per-service leaves,
// discovered end to end; strict input types, exact ALPN ids, and 255-octet name/TXT boundaries.
//   node test/dnsaid.test.js
const assert = require('assert');
const { dnsAidRecords, zoneText } = require('../server/dnsaid');

// ── Discovery end to end: parent AliasMode pointer -> index TXT -> leaves (+ protocol/path TXT) ──
{
    const zone = 'openvibe.network';
    const records = dnsAidRecords(zone, [
        { name: 'svc-a', service: 'mcp', target: 'svc.example.net', alpn: ['h2', 'EoQ'], port: 8443, path: '/mcp', protocol: 'mcp' },
        { name: 'agent', target: 'openvibe.network', alpn: ['http/1.1', 'h2'] },
    ]);
    const byName = new Map(records.map((r) => [`${r.name}/${r.type}`, r]));
    const pointer = byName.get(`_agents.${zone}/SVCB`);
    assert.ok(pointer && pointer.value.startsWith('0 _index._agents.'), 'the parent query returns the AliasMode registry pointer');
    const index = byName.get(`_index._agents.${zone}/TXT`);
    const entries = index.value.replace(/"/g, '').split(' ').slice(1).join(' ').split(',');
    assert.deepStrictEqual(entries, ['agent._agent', 'svc-a._mcp'], 'the index names every leaf relative to _agents');
    for (const entry of entries) {
        const leaf = byName.get(`${entry}._agents.${zone}/SVCB`);
        assert.ok(leaf && leaf.value.startsWith('1 '), `index entry ${entry} resolves to its leaf SVCB`);
    }
    const mcpLeaf = byName.get(`svc-a._mcp._agents.${zone}/SVCB`);
    assert.strictEqual(mcpLeaf.value, '1 svc.example.net. alpn="h2,EoQ" port=8443 mandatory=alpn,port,key65001,key65002 key65001="proto=mcp" key65002="path=/mcp"',
        'ALPN ids preserved exactly (case, http/1.1 class), port and mandatory advertised');
    const mcpLeaf2 = byName.get(`svc-a._mcp._agents.${zone}/SVCB`);
    assert.ok(mcpLeaf2.value.includes('key65001="proto=mcp"') && mcpLeaf2.value.includes('key65002="path=/mcp"'), 'protocol and path ride SVCB params');
    assert.ok(!byName.has(`svc-a._mcp._agents.${zone}/TXT`), 'no private companion TXT for protocol/path');
    const agentLeaf = byName.get(`agent._agent._agents.${zone}/SVCB`);
    assert.strictEqual(agentLeaf.value, '1 openvibe.network. alpn="http/1.1,h2" port=443 mandatory=alpn,port', 'default port is explicit, http/1.1 preserved');
    assert.ok(!byName.has(`agent._agent._agents.${zone}/TXT`), 'no companion TXT without protocol/path');
}

// ── Zone text: pointer first, index last, one record per line ──
assert.strictEqual(zoneText('Example.COM.', [{ name: 'agent', target: 'EXAMPLE.com', alpn: ['h2'] }]),
    '_agents.example.com. SVCB 0 _index._agents.example.com.\n' +
    'agent._agent._agents.example.com. SVCB 1 example.com. alpn="h2" port=443 mandatory=alpn,port\n' +
    '_index._agents.example.com. SVCB 1 example.com. alpn="h2" port=443 mandatory=alpn,port\n' +
    '_index._agents.example.com. TXT "v=1 agent._agent"\n',
    'zone file text: pointer, leaf, index');

// ── Validation: strict types, preserved ALPN, no coercion ──
assert.throws(() => dnsAidRecords('not a zone', [{ name: 'agent', target: 'openvibe.network', alpn: ['h2'] }]), /invalid zone/);
assert.throws(() => dnsAidRecords('openvibe.network', []), /at least one endpoint/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: '_index', target: 'openvibe.network', alpn: ['h2'] }]), /invalid endpoint name/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'bad name', target: 'openvibe.network', alpn: ['h2'] }]), /invalid endpoint name/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 42, target: 'openvibe.network', alpn: ['h2'] }]), /invalid endpoint name/, 'a numeric name is not coerced');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'localhost', alpn: ['h2'] }]), /invalid target/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: [] }]), /invalid alpn/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: 'h2' }]), /invalid alpn/, 'a scalar ALPN is not split into characters');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: ['h2', 42] }]), /invalid alpn/, 'non-string ALPN ids refuse');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: ['h2,x'] }]), /invalid alpn/, 'an id carrying the list separator refuses');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', port: 70000, alpn: ['h2'] }]), /invalid port/);
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', port: true, alpn: ['h2'] }]), /invalid port/, 'a boolean port is not 1');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', port: '8443', alpn: ['h2'] }]), /invalid port/, 'a string port is not coerced');
assert.throws(() => dnsAidRecords('openvibe.network', [{ name: 'agent', target: 'openvibe.network', alpn: ['h2'], path: 'mcp' }]), /invalid path/, 'path must be root-relative');
assert.throws(() => dnsAidRecords('openvibe.network', [
    { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
    { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
]), /duplicate endpoint/);
assert.doesNotThrow(() => dnsAidRecords('openvibe.network', [
    { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
    { name: 'agent', service: 'mcp', target: 'openvibe.network', alpn: ['h2'] },
]), 'same agent name under two services is two leaves');

// ── Boundaries: final names at 255 wire octets pass, 256 refuse; TXT segments split at 255 ──
{
    const wire = (name) => name.split('.').reduce((n, l) => n + l.length + 1, 1);
    // Zone whose wire length leaves room for exactly a measured leaf.
    const zoneLabels = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(40)];
    const zone = zoneLabels.join('.');
    const base = wire(`x._s._agents.${zone}`);
    const pad = 255 - base;
    assert.ok(pad > 0 && pad <= 63, `fixture math: pad ${pad}`);
    const exactName = 'x' + 'n'.repeat(pad);
    assert.strictEqual(wire(`${exactName}._s._agents.${zone}`), 255, 'fixture lands exactly on 255');
    assert.doesNotThrow(() => dnsAidRecords(zone, [{ name: exactName, service: 's', target: 'svc.example.net', alpn: ['h2'] }]), 'a 255-octet leaf name publishes');
    const overName = exactName + 'n';
    assert.strictEqual(wire(`${overName}._s._agents.${zone}`), 256);
    assert.throws(() => dnsAidRecords(zone, [{ name: overName, service: 's', target: 'svc.example.net', alpn: ['h2'] }]), /name too long/, 'a 256-octet leaf name refuses');

    // Long index: segments never exceed 255 octets and rejoin to the full text.
    const many = Array.from({ length: 30 }, (_, i) => ({ name: `agent-${String(i).padStart(2, '0')}`, service: 'mcp', target: 'svc.example.net', alpn: ['h2'] }));
    const recs = dnsAidRecords('openvibe.network', many);
    const idx = recs.find((r) => r.type === 'TXT' && r.name.startsWith('_index'));
    const segments = [...idx.value.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    assert.ok(segments.length > 1, 'the long index splits into segments');
    assert.ok(segments.every((seg) => Buffer.byteLength(seg, 'utf8') <= 255), 'every TXT segment fits 255 octets');
    assert.strictEqual(segments.join(''), `v=1 ${many.map((e) => `${e.name}._mcp`).sort().join(',')}`, 'segments rejoin to the full index text');
}

console.log('dnsaid: OK');
