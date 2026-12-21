'use strict';
/**
 * The DNS-AID runbook, proven by performing its discovery (plan-agent-web item 16): records come
 * from the real generator (#1557's, with its explicit registry); a fake resolver with exact-name
 * semantics walks pointer SVCB → index SVCB+TXT → registry catalog URL → leaf SVCB + companion
 * TXT metadata, and the test DERIVES every request URL from those decoded records (default port
 * omitted, explicit port kept, MCP only where proto=mcp, no-MCP zones derive none). The mounted
 * registry serves the catalog the records point at. Size boundaries (255/256 TXT and owner,
 * multibyte/percent-encoded paths) and strict validation are exercised, not just named. The
 * runbook text is checked last, for the worked example this file performs verbatim.
 *   node test/dnsaid-runbook.test.js
 */
const assert = require('assert');
const express = require('express');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { dnsAidRecords, zoneText, txtSegments, wireOctets, mountDnsAidRegistry, REGISTRY_PATH } = require('../server/dnsaid');

const ZONE = 'openvibe.network';
const POINTER = `_agents.${ZONE}`;
const INDEX = `_index._agents.${ZONE}`;
const REGISTRY = { target: 'registry.example.net', alpn: ['h2'] };

// Exact-name resolver over generated records: a query returns only records at that owner name.
const resolve = (records, name, type) => records.filter((r) => r.name === name && r.type === type);

// Decoding records exactly as a client receives them: SVCB params (port defaults to 443 when
// omitted) and TXT character-strings (unescaped to bytes, each ≤255 octets, fatal UTF-8 decode),
// grouped into key=value fields (continuation segments append to the current field).
const decodeSVCB = (value) => {
    const m = value.match(/^(\d+)\s+(\S+)\.?(?:\s+(.*))?$/);
    const params = m[3] || '';
    const port = /port=(\d+)/.exec(params);
    const alpn = /alpn="([^"]*)"/.exec(params);
    return { priority: Number(m[1]), target: m[2].replace(/\.$/, ''), port: port ? Number(port[1]) : 443, alpn: alpn ? alpn[1].split(',') : [] };
};
const decodeSegments = (value) => [...value.matchAll(/"((?:[^"\\]|\\(?:\d{3}|.))*)"/g)].map(([, str]) => {
    const bytes = Array.from(str.matchAll(/\\(\d{3})|\\(.)|(.)/gs), ([, n, escaped, raw]) => n === undefined ? (escaped ?? raw).charCodeAt(0) : Number(n));
    assert.ok(bytes.length <= 255, `TXT character-string within 255 octets (${bytes.length})`);
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
});
const decodeFields = (value) => {
    const fields = {};
    let current = null;
    for (const seg of decodeSegments(value)) {
        const eq = seg.indexOf('=');
        const key = eq > 0 ? seg.slice(0, eq) : null;
        if (key && /^[a-z][a-z0-9-]*$/.test(key) && !(key in fields)) { current = key; fields[key] = seg.slice(eq + 1); }
        else if (current) fields[current] += seg;
        else throw new Error(`unparseable TXT segment: ${seg}`);
    }
    return fields;
};
const urlOf = (target, port, p) => `https://${target}${port === 443 ? '' : `:${port}`}${p}`;
const deriveDiscovery = (records, zone) => {
    const indexName = decodeSVCB(resolve(records, `_agents.${zone}`, 'SVCB')[0].value).target;
    const indexSvcb = decodeSVCB(resolve(records, indexName, 'SVCB')[0].value);
    const indexFields = decodeFields(resolve(records, indexName, 'TXT')[0].value);
    const registryUrl = urlOf(indexSvcb.target, indexSvcb.port, indexFields.path);
    const endpoints = records
        .filter((r) => r.type === 'SVCB' && r.name !== `_agents.${zone}` && r.name !== indexName)
        .map((r) => {
            const svcb = decodeSVCB(r.value);
            const txt = resolve(records, r.name, 'TXT');
            const fields = txt.length ? decodeFields(txt[0].value) : {};
            return { owner: r.name, proto: fields.proto || null, url: urlOf(svcb.target, svcb.port, fields.path || '/') };
        });
    return { registryUrl, endpoints };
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
            { name: 'agent', service: 'agent', target: 'openvibe.network', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' },
            { name: 'svc-a', service: 'mcp', target: 'svc.example.net', alpn: ['http/1.1', 'H3'], path: '/mcp' },
            { name: 'local', service: 'agent', target: 'local.example.net', port: livePort, alpn: ['h2'], path: '/.well-known/agent.json' },
        ];
        const records = dnsAidRecords(ZONE, endpoints, { registry: REGISTRY });

        // Pointer first; leaves by owner; index SVCB+TXT last.
        assert.deepEqual(records[0], { name: POINTER, type: 'SVCB', value: `0 ${INDEX}.` }, 'the registry pointer leads');
        assert.deepEqual(records.slice(-2).map((r) => r.name + ' ' + r.type), [`${INDEX} SVCB`, `${INDEX} TXT`], 'the index SVCB+TXT pair is last');
        const leaves = records.filter((r) => r.type === 'SVCB' && r.name !== POINTER && r.name !== INDEX).map((r) => r.name);
        assert.deepEqual(leaves, [
            `agent._agent._agents.${ZONE}`,
            `local._agent._agents.${ZONE}`,
            `svc-a._mcp._agents.${ZONE}`,
        ]);

        // Discovery step 1: the parent query returns ONLY the pointer — never the leaves.
        const parentAnswers = resolve(records, POINTER, 'SVCB');
        assert.equal(parentAnswers.length, 1, 'parent SVCB query answers with the pointer alone');
        assert.ok(!parentAnswers.some((r) => leaves.includes(r.name)), 'no leaf is an answer to the parent query');

        // Discovery step 2: the index at the pointed-to name carries a real SVCB binding to the
        // registry plus the catalog TXT path — both derived, not restated.
        assert.deepEqual(decodeSVCB(resolve(records, INDEX, 'SVCB')[0].value), { priority: 1, target: 'registry.example.net', port: 443, alpn: ['h2'] });
        assert.deepEqual(decodeFields(resolve(records, INDEX, 'TXT')[0].value), { txtvers: '1', path: REGISTRY_PATH });
        assert.deepEqual(decodeSVCB('1 example.com. alpn="h2"'), { priority: 1, target: 'example.com', port: 443, alpn: ['h2'] }, 'an omitted port decodes to the default 443');

        // Discovery step 3: the mounted registry serves the catalog the index points at.
        const app = express();
        assert.strictEqual(mountDnsAidRegistry(app, JSON.stringify({ zone: ZONE, endpoints, registry: REGISTRY })), true, 'registry mounts from the same input');
        const registryServer = app.listen(0, '127.0.0.1');
        await new Promise((r) => registryServer.once('listening', r));
        try {
            const catalog = await new Promise((resolveCat, rejectCat) => {
                const req = http.request({ host: '127.0.0.1', port: registryServer.address().port, path: REGISTRY_PATH, headers: { Host: REGISTRY.target } }, (res) => {
                    let body = '';
                    res.on('data', (c) => { body += c; });
                    res.on('end', () => resolveCat({ status: res.statusCode, body: JSON.parse(body) }));
                });
                req.on('error', rejectCat);
                req.end();
            });
            assert.equal(catalog.status, 200);
            assert.equal(catalog.body.version, 1);
            assert.equal(catalog.body.zone, ZONE);
            assert.deepEqual(catalog.body.entries.map((e) => e.owner), leaves, 'the catalog names exactly the published leaves');
        } finally {
            await new Promise((r) => registryServer.close(r));
        }

        // Discovery step 4: each leaf by exact name — ALPN preserved byte-for-byte, ports exact,
        // companion TXT metadata (txtvers first, one key=value per character-string).
        const svcLeaf = `svc-a._mcp._agents.${ZONE}`;
        const svc = resolve(records, svcLeaf, 'SVCB')[0];
        assert.ok(svc.value.startsWith('1 svc.example.net. '), svc.value);
        assert.ok(svc.value.includes('alpn="http/1.1,H3"'), `ALPN ids preserved exactly: ${svc.value}`);
        assert.ok(svc.value.includes('port=443'), 'default port rendered explicitly');
        assert.ok(svc.value.includes('mandatory=alpn,port'), svc.value);
        assert.deepEqual(decodeFields(resolve(records, svcLeaf, 'TXT')[0].value), { txtvers: '1', proto: 'mcp', path: '/mcp' });
        const localLeaf = `local._agent._agents.${ZONE}`;
        assert.ok(resolve(records, localLeaf, 'SVCB')[0].value.includes(`port=${livePort}`), 'explicit port kept');
        assert.deepEqual(decodeFields(resolve(records, `agent._agent._agents.${ZONE}`, 'TXT')[0].value), { txtvers: '1', proto: 'agent', path: '/.well-known/agent.json' });

        // Discovery step 5: every request DERIVED from the decoded records.
        const derived = deriveDiscovery(records, ZONE);
        assert.equal(derived.registryUrl, 'https://registry.example.net/api/v1/registry/dns-aid');
        assert.deepEqual(derived.endpoints.map((d) => d.url), [
            'https://openvibe.network/.well-known/agent.json',
            `https://local.example.net:${livePort}/.well-known/agent.json`,
            'https://svc.example.net/mcp',
        ]);
        assert.deepEqual(derived.endpoints.map((d) => d.proto), ['agent', null, 'mcp'], 'MCP derives only from the proto=mcp leaf (local leaf has no proto)');
        const noMcp = deriveDiscovery(dnsAidRecords('example.org', [{ name: 'agent', service: 'agent', target: 'example.org', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' }], { registry: REGISTRY }), 'example.org');
        assert.ok(noMcp.endpoints.every((d) => d.proto !== 'mcp') && !noMcp.endpoints.some((d) => d.url.endsWith('/mcp')), 'a zone without an mcp leaf derives no MCP request');
        const bare = deriveDiscovery(dnsAidRecords('example.org', [{ name: 'plain', target: 'plain.example.org', alpn: ['h2'] }], { registry: REGISTRY }), 'example.org');
        assert.deepEqual(bare.endpoints.map((d) => d.url), ['https://plain.example.org/'], 'no companion TXT derives only the root URL');

        // Discovery step 6: the advertised endpoint answers at its declared port + path.
        const reached = await fetch(`http://127.0.0.1:${livePort}/.well-known/agent.json`);
        assert.equal(reached.status, 200);
        assert.equal((await reached.json()).name, 'fixture');

        // International paths are percent-encoded ASCII (raw non-ASCII is refused): a long
        // encoded path still lands in ≤255-octet character-strings that decode back exactly,
        // and the derived request carries the exact path.
        const intlPath = '/' + 'caf%C3%A9-'.repeat(24); // 217 chars, all %XX atoms unsplittable
        const intlRecords = dnsAidRecords(ZONE, [{ name: 'intl', service: 'mcp', target: 'openvibe.network', alpn: ['h2'], path: intlPath }], { registry: REGISTRY });
        const intlFields = decodeFields(resolve(intlRecords, `intl._mcp._agents.${ZONE}`, 'TXT')[0].value);
        assert.equal(intlFields.path, intlPath, 'the long international path survives TXT round-trip');
        assert.equal(deriveDiscovery(intlRecords, ZONE).endpoints[0].url, `https://openvibe.network${intlPath}`);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'u', service: 'mcp', target: 'openvibe.network', alpn: ['h2'], path: '/café' }], { registry: REGISTRY }), /invalid path/, 'a raw non-ASCII path is refused, not emitted');

        // Exact TXT boundaries via the exported splitter: 255 octets fit one segment, 256 take
        // two — for ASCII, multibyte (é = 2 octets), and percent-escape atoms alike.
        assert.equal(txtSegments('a'.repeat(255)), `"${'a'.repeat(255)}"`, '255 octets fit one segment');
        assert.equal(txtSegments('a'.repeat(256)).match(/"((?:[^"\\]|\\.)*)"/g).length, 2, '256 octets take two segments');
        assert.equal(txtSegments('é'.repeat(127) + 'a').match(/"((?:[^"\\]|\\.)*)"/g).length, 1, '255 multibyte octets fit one segment');
        assert.equal(txtSegments('é'.repeat(128)).match(/"((?:[^"\\]|\\.)*)"/g).length, 2, '256 multibyte octets take two segments');
        assert.equal(txtSegments('%2F'.repeat(86)).match(/"((?:[^"\\]|\\.)*)"/g).length, 2, 'a %XX atom is never split across segments');

        // Exact owner boundaries: a 255-octet leaf owner renders, 256 is refused, and a
        // 64-octet zone label fails validation outright.
        const exactZone = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(36)}.network`;
        assert.equal(wireOctets(`a._agent._agents.${exactZone}`), 255, 'fixture owner is exactly 255 wire octets');
        assert.ok(dnsAidRecords(exactZone, [{ name: 'a', service: 'agent', target: 'openvibe.network', alpn: ['h2'] }], { registry: REGISTRY }).length >= 2, 'a 255-octet owner renders');
        assert.throws(() => dnsAidRecords(exactZone, [{ name: 'aa', service: 'agent', target: 'openvibe.network', alpn: ['h2'] }], { registry: REGISTRY }), /too long/, 'a 256-octet owner is refused');
        assert.throws(() => dnsAidRecords(`${'a'.repeat(64)}.network`, endpoints, { registry: REGISTRY }), /invalid zone/, 'a 64-octet label is refused');

        // Strict validation: no coercion preserves a lying zone.
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', port: true, alpn: ['h2'] }], { registry: REGISTRY }), /invalid port/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: 'h2' }], { registry: REGISTRY }), /invalid alpn/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: ['h2'], path: 'mcp' }], { registry: REGISTRY }), /invalid path/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: '127.0.0.1', alpn: ['h2'] }], { registry: REGISTRY }), /invalid target/, 'IP-literal targets are refused');
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', service: 'mcp', target: 'openvibe.network', alpn: ['h2'] }], { registry: REGISTRY }), /MCP path is required/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: ['h2', 'h2'] }], { registry: REGISTRY }), /duplicate alpn/);
        assert.throws(() => dnsAidRecords(ZONE, endpoints), /explicit registry is required/, 'the registry is never borrowed from a leaf');

        // The zone text the registrar pastes carries the pointer first and the index pair last.
        const text = zoneText(ZONE, endpoints, { registry: REGISTRY });
        assert.ok(text.startsWith(`${POINTER}. SVCB 0 ${INDEX}.`), text.split('\n')[0]);
        assert.ok(text.trimEnd().endsWith('TXT ' + resolve(records, INDEX, 'TXT')[0].value));

        // The runbook names the discovery this test performs (secondary to the behavior above),
        // and its worked example is verbatim: every generated record line and every derived
        // request line for that fixture appears in the runbook exactly.
        const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dns-aid-runbook.md'), 'utf8');
        for (const needle of ['returns only this pointer', 'companion TXT', 'Rollback', 'type=SVCB', 'Tools Diagnostics cannot do this step', 'no MCP request', 'NETWORK_DNSAID_REGISTRY_JSON']) {
            assert.ok(runbook.includes(needle), `runbook names: ${needle}`);
        }
        const exampleEndpoints = [
            { name: 'agent', service: 'agent', target: 'example.com', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' },
            { name: 'svc', service: 'mcp', target: 'svc.example.com', port: 8443, alpn: ['h2'], path: '/mcp' },
        ];
        const exampleRegistry = { target: 'registry.example.com', alpn: ['h2'] };
        const exampleDerived = deriveDiscovery(dnsAidRecords('example.com', exampleEndpoints, { registry: exampleRegistry }), 'example.com');
        const exampleGets = [`GET ${exampleDerived.registryUrl}`, ...exampleDerived.endpoints.map((d) => `GET ${d.url}`)];
        assert.deepEqual(exampleGets, [
            'GET https://registry.example.com/api/v1/registry/dns-aid',
            'GET https://example.com/.well-known/agent.json',
            'GET https://svc.example.com:8443/mcp',
        ]);
        for (const line of [...zoneText('example.com', exampleEndpoints, { registry: exampleRegistry }).trimEnd().split('\n'), ...exampleGets]) {
            assert.ok(runbook.includes(line), `runbook worked example carries verbatim: ${line}`);
        }
        console.log('dnsaid-runbook: pointer/index-SVCB/catalog/leaf discovery (ports, paths, sizes) over generated records passed');
    } finally {
        await new Promise((r) => fixture.close(r));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
