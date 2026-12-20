'use strict';
/**
 * The DNS-AID runbook, proven by performing its discovery (plan-agent-web item 16, 12-20 review):
 * records come from the real generator; a fake resolver with exact-name semantics walks the
 * advertised discovery — parent query returns only the pointer, the TXT index (segments joined)
 * names the leaves, each leaf resolves by exact name with its protocol/path companion — and the
 * advertised endpoints answer over HTTP at their declared ports/paths. Size boundaries and
 * strict validation are exercised, not just named. The runbook text is checked second, for the
 * steps this file performs.
 *   node test/dnsaid-runbook.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { dnsAidRecords, zoneText, txtSegments, wireOctets } = require('../server/dnsaid');

const ZONE = 'openvibe.network';
const POINTER = `_agents.${ZONE}`;
const INDEX = `_index._agents.${ZONE}`;

// Exact-name resolver over generated records: a query returns only records at that owner name.
const resolve = (records, name, type) => records.filter((r) => r.name === name && r.type === type);
const txtText = (records, name) => resolve(records, name, 'TXT').map((r) => r.value).join('').replace(/"/g, '');

// Decoding the records a client receives — SVCB params (port defaults to 443 when omitted)
// and TXT character-strings rejoined in order — then deriving each leaf's request URL from
// the decoded target/port/path. This is the runbook's Verify step 4, performed for real.
const decodeSVCB = (value) => {
    const m = value.match(/^(\d+)\s+(\S+)\.?(?:\s+(.*))?$/);
    const params = m[3] || '';
    const port = /port=(\d+)/.exec(params);
    const alpn = /alpn="([^"]*)"/.exec(params);
    return { priority: Number(m[1]), target: m[2].replace(/\.$/, ''), port: port ? Number(port[1]) : 443, alpn: alpn ? alpn[1].split(',') : [] };
};
const decodeTXTValue = (value) => (value.match(/"([^"]*)"/g) || []).map((s) => s.slice(1, -1)).join('');
const deriveRequests = (records, zone) => {
    const pointer = decodeSVCB(resolve(records, `_agents.${zone}`, 'SVCB')[0].value);
    const leafKeys = decodeTXTValue(resolve(records, pointer.target, 'TXT')[0].value).slice(4).split(',');
    return leafKeys.map((key) => {
        const leaf = `${key}._agents.${zone}`;
        const svcb = decodeSVCB(resolve(records, leaf, 'SVCB')[0].value);
        const txt = resolve(records, leaf, 'TXT');
        const doc = txt.length ? decodeTXTValue(txt[0].value) : '';
        const path = (/path=(\S+)/.exec(doc) || [])[1] || '/';
        const proto = (/proto=(\S+)/.exec(doc) || [])[1] || null;
        return { key, proto, url: `https://${svcb.target}${svcb.port === 443 ? '' : `:${svcb.port}`}${path}` };
    });
};

(async () => {
    // A live fixture endpoint on an ephemeral port: the explicit-port leaf must reach it.
    const fixture = http.createServer((req, res) => {
        if (req.url === '/.well-known/agent.json') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ name: 'fixture' })); }
        if (req.url === '/mcp') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })); }
        res.writeHead(404); return res.end();
    });
    await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
    const livePort = fixture.address().port;
    try {
        const endpoints = [
            { name: 'agent', service: 'agent', target: 'openvibe.network', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent.json' },
            { name: 'svc-a', service: 'mcp', target: 'svc.example.net', alpn: ['http/1.1', 'H3'], path: '/mcp', protocol: 'mcp' },
            { name: 'local', service: 'agent', target: '127.0.0.1', port: livePort, alpn: ['h2'], path: '/.well-known/agent.json' },
        ];
        const records = dnsAidRecords(ZONE, endpoints);

        // Pointer first, index last; leaves sorted by <name>._<service>.
        assert.deepEqual(records[0], { name: POINTER, type: 'SVCB', value: `0 ${INDEX}.` }, 'the registry pointer leads');
        assert.equal(records[records.length - 1].name, INDEX, 'the index is last');
        const leaves = records.filter((r) => r.type === 'SVCB' && r.name !== POINTER).map((r) => r.name);
        assert.deepEqual(leaves, [
            `agent._agent._agents.${ZONE}`,
            `local._agent._agents.${ZONE}`,
            `svc-a._mcp._agents.${ZONE}`,
        ]);

        // Discovery step 1: the parent query returns ONLY the pointer — never the leaves.
        const parentAnswers = resolve(records, POINTER, 'SVCB');
        assert.equal(parentAnswers.length, 1, 'parent SVCB query answers with the pointer alone');
        assert.ok(!parentAnswers.some((r) => leaves.includes(r.name)), 'no leaf is an answer to the parent query');

        // Discovery step 2: the TXT index at the pointed-to name names every leaf, in order.
        const indexText = txtText(records, INDEX);
        assert.ok(indexText.startsWith('v=1 '), indexText);
        assert.deepEqual(indexText.slice(4).split(','), ['agent._agent', 'local._agent', 'svc-a._mcp']);

        // Discovery step 3: each leaf by exact name — ALPN preserved byte-for-byte, ports exact
        // (default 443 rendered explicitly; the declared non-443 port kept), companion TXT.
        const svcLeaf = `svc-a._mcp._agents.${ZONE}`;
        const svc = resolve(records, svcLeaf, 'SVCB')[0];
        assert.ok(svc.value.startsWith('1 svc.example.net. '), svc.value);
        assert.ok(svc.value.includes('alpn="http/1.1,H3"'), `ALPN ids preserved exactly: ${svc.value}`);
        assert.ok(svc.value.includes('port=443'), 'default port rendered explicitly');
        assert.ok(svc.value.includes('mandatory=alpn,port'), svc.value);
        assert.equal(txtText(records, svcLeaf), 'v=1 proto=mcp path=/mcp');
        const localLeaf = `local._agent._agents.${ZONE}`;
        assert.ok(resolve(records, localLeaf, 'SVCB')[0].value.includes(`port=${livePort}`), 'explicit port kept');
        assert.equal(txtText(records, `agent._agent._agents.${ZONE}`), 'v=1 proto=agent.json path=/.well-known/agent.json');

        // Discovery step 4: the advertised endpoint answers at its declared port + path.
        const reached = await fetch(`http://127.0.0.1:${livePort}/.well-known/agent.json`);
        assert.equal(reached.status, 200);
        assert.equal((await reached.json()).name, 'fixture');

        // The TXT-only index answers no SVCB lookup, and both requests are DERIVED from the
        // decoded records (not restated): default port leaves the URL, explicit port stays in,
        // and MCP derives only from the leaf advertising proto=mcp.
        assert.equal(resolve(records, INDEX, 'SVCB').length, 0, 'the TXT-only index answers no SVCB lookup');
        const derived = deriveRequests(records, ZONE);
        assert.deepEqual(derived.map((d) => d.url), [
            'https://openvibe.network/.well-known/agent.json',
            `https://127.0.0.1:${livePort}/.well-known/agent.json`,
            'https://svc.example.net/mcp',
        ]);
        assert.deepEqual(derived.map((d) => d.proto), ['agent.json', null, 'mcp']);
        assert.deepEqual(decodeSVCB('1 example.com. alpn="h2"'), { priority: 1, target: 'example.com', port: 443, alpn: ['h2'] }, 'an omitted port decodes to the default 443');
        const noMcp = deriveRequests(dnsAidRecords('example.org', [{ name: 'agent', target: 'example.org', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' }]), 'example.org');
        assert.deepEqual(noMcp.map((d) => d.url), ['https://example.org/.well-known/agent.json']);
        assert.ok(noMcp.every((d) => d.proto !== 'mcp'), 'a zone without an mcp leaf derives no MCP request');
        const bare = deriveRequests(dnsAidRecords('example.org', [{ name: 'plain', target: 'plain.example.org', alpn: ['h2'] }]), 'example.org');
        assert.deepEqual(bare.map((d) => d.url), ['https://plain.example.org/'], 'no companion TXT derives only the root URL');

        // Size boundaries: a long index splits into ≤255-octet segments that rejoin exactly,
        // and an over-long leaf owner name refuses to render at all.
        const many = Array.from({ length: 60 }, (_, i) => ({ name: `ep${i}`, service: 'agent', target: 'openvibe.network', alpn: ['h2'] }));
        const manyRecords = dnsAidRecords(ZONE, many);
        const segments = resolve(manyRecords, INDEX, 'TXT')[0].value.match(/"([^"]*)"/g).map((s) => s.slice(1, -1));
        assert.ok(segments.length > 1, 'a long index is segmented');
        for (const s of segments) assert.ok(Buffer.byteLength(s, 'utf8') <= 255, `segment within 255 octets (${Buffer.byteLength(s)})`);
        const sortedNames = [...many].sort((a, b) => `${a.name}._agent`.localeCompare(`${b.name}._agent`)).map((e) => `${e.name}._agent`);
        assert.equal(segments.join(''), `v=1 ${sortedNames.join(',')}`);
        const longZone = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(40)}.network`;
        assert.throws(() => dnsAidRecords(longZone, endpoints), /too long/, 'a leaf name over 255 wire octets is refused, not rendered');

        // Multibyte path: >255 octets in <255 characters still segments at ≤255 octets, at
        // codepoint boundaries, and the segments rejoin to the exact companion text — a
        // character-count splitter emits one 280+-octet segment here and fails this.
        const mbPath = '/' + 'é'.repeat(130);
        const mbRecords = dnsAidRecords(ZONE, [{ name: 'intl', service: 'mcp', target: 'openvibe.network', alpn: ['h2'], path: mbPath, protocol: 'mcp' }]);
        const mbSegments = resolve(mbRecords, `intl._mcp._agents.${ZONE}`, 'TXT')[0].value.match(/"([^"]*)"/g).map((s) => s.slice(1, -1));
        assert.ok(mbSegments.length > 1, 'a multibyte path over 255 octets segments');
        for (const s of mbSegments) {
            assert.ok(Buffer.byteLength(s, 'utf8') <= 255, `segment within 255 octets (${Buffer.byteLength(s)})`);
            assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(s, 'utf8')), 'no segment splits a UTF-8 sequence');
        }
        assert.equal(mbSegments.join(''), `v=1 proto=mcp path=${mbPath}`, 'segments rejoin to the exact companion text');
        assert.equal(deriveRequests(mbRecords, ZONE)[0].url, `https://openvibe.network${mbPath}`, 'the derived request carries the exact multibyte path');

        // Exact TXT and owner boundaries: 255 octets fit one segment / render as an owner,
        // 256 refuse; a 64-octet label fails validation outright.
        assert.equal(txtSegments('a'.repeat(255)), `"${'a'.repeat(255)}"`, '255 octets fit one segment');
        assert.equal(txtSegments('a'.repeat(256)).match(/"([^"]*)"/g).length, 2, '256 octets take two segments');
        const exactZone = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(36)}.network`;
        assert.equal(wireOctets(`a._agent._agents.${exactZone}`), 255, 'fixture leaf is exactly 255 wire octets');
        assert.ok(dnsAidRecords(exactZone, [{ name: 'a', service: 'agent', target: 'openvibe.network', alpn: ['h2'] }]).length >= 2, 'a 255-octet leaf renders');
        assert.throws(() => dnsAidRecords(exactZone, [{ name: 'aa', service: 'agent', target: 'openvibe.network', alpn: ['h2'] }]), /too long/, 'a 256-octet leaf is refused');
        assert.throws(() => dnsAidRecords(`${'a'.repeat(64)}.network`, endpoints), /invalid zone/, 'a 64-octet label is refused');

        // Strict validation: no coercion preserves a lying zone.
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', port: true, alpn: ['h2'] }]), /invalid port/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: 'h2' }]), /invalid alpn/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: ['h2'], path: 'mcp' }]), /invalid path/);

        // The zone text the registrar pastes carries the pointer first and the index last.
        const text = zoneText(ZONE, endpoints);
        assert.ok(text.startsWith(`${POINTER}. SVCB 0 ${INDEX}.`), text.split('\n')[0]);
        assert.ok(text.trimEnd().endsWith('TXT ' + resolve(records, INDEX, 'TXT')[0].value));

        // The runbook names the discovery this test performs (secondary to the behavior above).
        const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dns-aid-runbook.md'), 'utf8');
        for (const needle of ['TXT query at `_index._agents.<zone>`', 'returns only this pointer', 'companion TXT', 'Rollback', 'type=SVCB', 'Tools Diagnostics cannot do this step', 'rejects SVCB', 'cannot answer the DNS-AID SVCB lookup', 'no MCP request']) {
            assert.ok(runbook.includes(needle), `runbook names: ${needle}`);
        }
        // The worked example is verbatim: every generated record line and every derived
        // request line for that fixture appears in the runbook exactly — a wrong advertised
        // path or port in either place breaks this.
        const exampleEndpoints = [
            { name: 'agent', target: 'example.com', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' },
            { name: 'svc', service: 'mcp', target: 'svc.example.com', port: 8443, alpn: ['h2'], path: '/mcp', protocol: 'mcp' },
        ];
        const exampleDerived = deriveRequests(dnsAidRecords('example.com', exampleEndpoints), 'example.com').map((d) => `GET ${d.url}`);
        assert.deepEqual(exampleDerived, ['GET https://example.com/.well-known/agent.json', 'GET https://svc.example.com:8443/mcp']);
        for (const line of [...zoneText('example.com', exampleEndpoints).trimEnd().split('\n'), ...exampleDerived]) {
            assert.ok(runbook.includes(line), `runbook worked example carries verbatim: ${line}`);
        }
        console.log('dnsaid-runbook: pointer/index/leaf discovery (ports, paths, sizes) over generated records passed');
    } finally {
        await new Promise((r) => fixture.close(r));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
