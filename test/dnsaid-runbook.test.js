'use strict';
/**
 * The DNS-AID runbook, proven by performing its verify steps (supersedes the closed #1559):
 * records come from the real generator (server/dnsaid.js on main, registry required); a fake
 * resolver with exact-name semantics walks the advertised discovery — parent SVCB query returns
 * only the AliasMode pointer, the pointed-to index answers SVCB (the HTTPS registry endpoint)
 * plus a TXT path to the catalog, the catalog served by mountDnsAidRegistry names the leaves,
 * each leaf resolves by exact name with its RFC 6763 companion TXT decoded string-by-string —
 * and the derived requests really run: the agent leaf by GET, the MCP leaf by a JSON-RPC POST
 * initialize (never GET). The runbook text is checked second, for the steps this file performs.
 *   node test/dnsaid-runbook.test.js
 */
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { dnsAidRecords, zoneText, txtSegments, wireOctets, mountDnsAidRegistry, REGISTRY_PATH } = require('../server/dnsaid');

const ZONE = 'openvibe.network';
const POINTER = `_agents.${ZONE}`;
const INDEX = `_index._agents.${ZONE}`;
const REGISTRY = { target: 'catalog.openvibe.network', alpn: ['h2'] };

// Exact-name resolver over generated records: a query returns only records at that owner name.
const resolve = (records, name, type) => records.filter((r) => r.name === name && r.type === type);
const txtStrings = (value) => (value.match(/"([^"]*)"/g) || []).map((s) => s.slice(1, -1));

// Decoding the records a client receives: SVCB params (port defaults to 443 when omitted) and
// TXT character-strings kept INDIVIDUALLY (RFC 6763 — fields are never concatenated).
const decodeSVCB = (value) => {
    const m = value.match(/^(\d+)\s+(\S+)\.?(?:\s+(.*))?$/);
    const params = m[3] || '';
    const port = /port=(\d+)/.exec(params);
    const alpn = /alpn="([^"]*)"/.exec(params);
    return { priority: Number(m[1]), target: m[2].replace(/\.$/, ''), port: port ? Number(port[1]) : 443, alpn: alpn ? alpn[1].split(',') : [] };
};
const txtFields = (value) => Object.fromEntries(txtStrings(value).map((s) => { const i = s.indexOf('='); return [s.slice(0, i), s.slice(i + 1)]; }));
// The runbook's discovery, performed: pointer → index SVCB (registry endpoint) + index TXT path
// → HTTPS catalog owners → each leaf by exact name. Returns the derived calls.
function discover(records, zone) {
    const pointer = decodeSVCB(resolve(records, `_agents.${zone}`, 'SVCB')[0].value);
    const index = `_index._agents.${zone}`;
    const registry = decodeSVCB(resolve(records, index, 'SVCB')[0].value);
    const indexTxt = txtFields(resolve(records, index, 'TXT')[0].value);
    return { pointer, index, registry, catalogPath: indexTxt.path };
}
// The runbook's catalog URL, derived from the index records.
const catalogUrl = (records, zone) => {
    const disc = discover(records, zone);
    return `https://${disc.registry.target}${disc.registry.port === 443 ? '' : `:${disc.registry.port}`}${disc.catalogPath}`;
};
// Mirrors the runbook's legacy Streamable HTTP check. A modern-only endpoint is
// outside this check, even if it returns a JSON-RPC method-not-found for initialize.
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonblank = (v) => typeof v === 'string' && v.trim() !== '';
function verifyInitializeReply(msg, requestId) {
    assert.ok(object(msg) && msg.jsonrpc === '2.0', 'JSON-RPC 2.0 response');
    assert.strictEqual(msg.id, requestId, 'JSON-RPC id matches the request');
    assert.ok(!Object.hasOwn(msg, 'error') && !Object.hasOwn(msg, 'method') && object(msg.result), 'successful result only');
    const { protocolVersion, capabilities, serverInfo } = msg.result;
    assert.ok(LEGACY_VERSIONS.includes(protocolVersion), 'supported negotiated protocolVersion');
    assert.ok(object(capabilities), 'capabilities object');
    assert.ok(object(serverInfo) && nonblank(serverInfo.name) && nonblank(serverInfo.version), 'complete serverInfo');
    return msg;
}
async function verifyMcpInitialize(response, requestId) {
    assert.strictEqual(response.status, 200, 'initialize must answer HTTP 200');
    const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (type === 'application/json') return verifyInitializeReply(await response.json(), requestId);
    assert.strictEqual(type, 'text/event-stream', 'initialize reply is JSON or SSE');

    // SSE is line framed, not a series of independent data lines. Accept CR, LF or
    // CRLF even across chunk boundaries; only a blank line dispatches the event.
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let line = '', data = [], pendingLF = false;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            for (const ch of decoder.decode(value, { stream: true })) {
                if (pendingLF) { pendingLF = false; if (ch === '\n') continue; }
                if (ch !== '\n' && ch !== '\r') { line += ch; continue; }
                pendingLF = ch === '\r';
                if (line === '') {
                    const payload = data.join('\n');
                    data = [];
                    if (payload !== '') {
                        const msg = JSON.parse(payload);
                        if (object(msg) && !Object.hasOwn(msg, 'method') && msg.id === requestId) {
                            return verifyInitializeReply(msg, requestId);
                        }
                    }
                } else if (line === 'data') {
                    data.push('');
                } else if (line.startsWith('data:')) {
                    data.push(line.slice(5).replace(/^ /, ''));
                }
                line = '';
            }
        }
        throw new Error('SSE ended without a complete matching JSON-RPC reply');
    } finally {
        await reader.cancel().catch(() => {});
    }
}
const sseEvent = (msg, end = '\n') => 'data: ' + JSON.stringify(msg) + end + end;
const leafCall = (records, zone, owner) => {
    const svcb = decodeSVCB(resolve(records, owner, 'SVCB')[0].value);
    const txt = resolve(records, owner, 'TXT');
    const fields = txt.length ? txtFields(txt[0].value) : {};
    const url = `https://${svcb.target}${svcb.port === 443 ? '' : `:${svcb.port}`}${fields.path || '/'}`;
    return { svcb, fields, url, method: fields.proto === 'mcp' ? 'POST' : 'GET' };
};

(async () => {
    // One fixture server plays every advertised target: agent.json by GET, MCP by JSON-RPC POST,
    // and the HTTPS catalog mount. Advertised targets are DNS names; the derived calls are then
    // re-pointed at this fixture (host/port substituted, path/method/body/headers as derived).
    const seen = [];
    const app = express();
    const endpoints = [
        { name: 'agent', service: 'agent', target: 'openvibe.network', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' },
        { name: 'svc-a', service: 'mcp', target: 'svc.example.net', alpn: ['http/1.1', 'H3'], path: '/mcp', protocol: 'mcp' },
    ];
    assert.strictEqual(mountDnsAidRegistry(app, JSON.stringify({ zone: ZONE, endpoints, registry: REGISTRY })), true, 'the catalog mounts from the approved JSON');
    app.get('/.well-known/agent.json', (req, res) => res.json({ name: 'fixture' }));
    const replies = new Map();
    const initResult = (id, protocolVersion = '2025-11-25') => ({
        jsonrpc: '2.0', id, result: { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture-mcp', version: '1' } },
    });
    let openStreamClosed;
    const closed = new Promise((resolveClosed) => { openStreamClosed = resolveClosed; });
    app.post('/mcp', express.json(), (req, res) => {
        seen.push({ method: req.method, accept: req.get('accept') || '', body: req.body });
        const reply = replies.get(req.query.reply);
        if (!reply) return res.json(initResult(req.body.id, '2025-03-26'));
        res.status(reply.status ?? 200).set('Content-Type', reply.type);
        if (reply.open) {
            res.once('close', openStreamClosed);
            // Split the CRLF, plus a UTF-8 scalar in the successful response. Do not
            // close this stream: the client should take the complete reply and cancel.
            const bytes = Buffer.from(reply.body);
            const split = bytes.indexOf(Buffer.from('é')) + 1;
            res.write(bytes.subarray(0, 1));
            setImmediate(() => {
                if (res.destroyed) return;
                res.write(bytes.subarray(1, split));
                setImmediate(() => { if (!res.destroyed) res.write(bytes.subarray(split)); });
            });
            return;
        }
        return res.end(reply.body);
    });
    const fixture = http.createServer(app);
    await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
    const fixturePort = fixture.address().port;
    const atFixture = (url) => url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${fixturePort}`);
    try {
        const records = dnsAidRecords(ZONE, endpoints, { registry: REGISTRY });

        // Pointer first; parent query returns ONLY the pointer — never the leaves.
        assert.deepEqual(records[0], { name: POINTER, type: 'SVCB', value: `0 ${INDEX}.` }, 'the registry pointer leads');
        const parentAnswers = resolve(records, POINTER, 'SVCB');
        assert.equal(parentAnswers.length, 1, 'parent SVCB query answers with the pointer alone');

        // The pointed-to index answers SVCB: the HTTPS registry endpoint (draft §3.2 entry point),
        // and its TXT carries the catalog path as its own RFC 6763 string.
        const disc = discover(records, ZONE);
        assert.strictEqual(disc.pointer.target, INDEX, 'the pointer names the index');
        assert.deepEqual(disc.registry, { priority: 1, target: 'catalog.openvibe.network', port: 443, alpn: ['h2'] }, 'the index SVCB binds the registry endpoint');
        assert.strictEqual(disc.catalogPath, REGISTRY_PATH, 'the index TXT names the catalog path');

        // The HTTPS catalog (runbook verify step 2): served only on the registry host, naming
        // exactly the generated leaf owners.
        const catalogBody = await new Promise((resolveBody, reject) => {
            const req = http.request({ host: '127.0.0.1', port: fixturePort, path: REGISTRY_PATH, headers: { host: REGISTRY.target } }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('end', () => resolveBody({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('error', reject);
            req.end();
        });
        assert.strictEqual(catalogBody.status, 200, 'the catalog answers on the registry host');
        const catalog = JSON.parse(catalogBody.body);
        assert.deepEqual(catalog, {
            version: 1,
            zone: ZONE,
            entries: [
                { name: 'agent', service: 'agent', owner: `agent._agent._agents.${ZONE}` },
                { name: 'svc-a', service: 'mcp', owner: `svc-a._mcp._agents.${ZONE}` },
            ],
        }, 'the HTTPS catalog names exactly the generated leaves');
        const wrongHost = await fetch(`http://127.0.0.1:${fixturePort}${REGISTRY_PATH}`, { headers: { host: 'other.example.net' } }).catch(() => null);
        assert.ok(!wrongHost || wrongHost.status !== 200, 'the catalog does not answer on a foreign host');

        // Leaves by exact catalog owner: SVCB transport exact (ALPN byte-for-byte, port explicit),
        // companion TXT fields decoded string-by-string — never concatenated.
        const agentCall = leafCall(records, ZONE, catalog.entries[0].owner);
        assert.deepEqual(agentCall.svcb.alpn, ['h2']);
        assert.strictEqual(agentCall.svcb.port, 443, 'default port rendered explicitly');
        assert.deepEqual(txtStrings(resolve(records, catalog.entries[0].owner, 'TXT')[0].value),
            ['txtvers=1', 'proto=agent', 'path=/.well-known/agent.json'], 'agent TXT fields are individual strings');
        assert.strictEqual(agentCall.url, 'https://openvibe.network/.well-known/agent.json');
        assert.strictEqual(agentCall.method, 'GET');
        const mcpCall = leafCall(records, ZONE, catalog.entries[1].owner);
        assert.deepEqual(mcpCall.svcb.alpn, ['http/1.1', 'H3'], 'ALPN ids preserved exactly (case, http/1.1 class)');
        assert.deepEqual(txtStrings(resolve(records, catalog.entries[1].owner, 'TXT')[0].value),
            ['txtvers=1', 'proto=mcp', 'path=/mcp'], 'MCP TXT fields are individual strings');
        assert.strictEqual(mcpCall.url, 'https://svc.example.net/mcp');
        assert.strictEqual(mcpCall.method, 'POST', 'MCP is derived as POST, never GET');

        // The derived calls really run against the fixture at the derived paths.
        const agentRes = await fetch(atFixture(agentCall.url));
        assert.strictEqual(agentRes.status, 200);
        assert.strictEqual((await agentRes.json()).name, 'fixture');
        const requestId = 1;
        const postInitialize = (reply = null) => fetch(atFixture(mcpCall.url) + (reply ? '?reply=' + reply : ''), {
            method: mcpCall.method,
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body: JSON.stringify({
                jsonrpc: '2.0', id: requestId, method: 'initialize',
                params: { protocolVersion: LEGACY_VERSIONS[0], capabilities: {}, clientInfo: { name: 'dnsaid-runbook-test', version: '0' } },
            }),
            signal: AbortSignal.timeout(5000),
        });
        assert.strictEqual((await verifyMcpInitialize(await postInitialize(), requestId)).result.protocolVersion, '2025-03-26');
        assert.strictEqual(seen[0].body.params.protocolVersion, '2025-11-25', 'the client accepts a supported older selection');
        let checked = 1;
        const responseFor = (type, body, extra = {}) => {
            const key = 'case-' + ++checked;
            replies.set(key, { type, body, ...extra });
            return postInitialize(key);
        };
        const json = 'application/json; charset=utf-8', sse = 'text/event-stream; charset=utf-8';
        for (const version of LEGACY_VERSIONS) {
            const msg = initResult(requestId, version);
            assert.deepEqual(await verifyMcpInitialize(await responseFor(json, JSON.stringify(msg)), requestId), msg);
            assert.deepEqual(await verifyMcpInitialize(await responseFor(sse, sseEvent(msg, '\r')), requestId), msg);
        }
        const good = initResult(requestId);
        const notice = { jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'hello' } };
        await assert.rejects(async () => verifyMcpInitialize(await responseFor(sse, sseEvent(good).slice(0, -1)), requestId),
            /complete matching/, 'a complete JSON line without an SSE event delimiter is not a reply');
        await assert.rejects(async () => verifyMcpInitialize(await responseFor(sse, sseEvent(notice) + sseEvent(initResult(2))), requestId),
            /complete matching/, 'notifications and a different response ID are not proof');
        const mixed = '\r\n: keepalive\r\n\r\ndata:\r\n\r\n' + sseEvent(notice, '\r\n')
            + sseEvent({ jsonrpc: '2.0', id: requestId, method: 'ping' }, '\r\n') + sseEvent(initResult(2), '\r\n')
            + 'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":1,"result":'
            + JSON.stringify({ ...good.result, serverInfo: { name: 'café', version: '1' } }) + '}\r\n\r\n';
        assert.strictEqual((await verifyMcpInitialize(await responseFor(sse, mixed, { open: true }), requestId)).result.serverInfo.name, 'café');
        await closed;
        const invalid = {
            'missing JSON-RPC marker': { ...good, jsonrpc: undefined },
            'wrong JSON-RPC marker': { ...good, jsonrpc: '1.0' },
            'wrong ID': { ...good, id: 2 },
            'wrong ID type': { ...good, id: '1' },
            'missing ID': { ...good, id: undefined },
            'RPC error': { jsonrpc: '2.0', id: requestId, error: { code: -32601, message: 'method not found' } },
            'result plus error': { ...good, error: null },
            'missing result': { ...good, result: undefined },
            'missing version': { ...good, result: { ...good.result, protocolVersion: undefined } },
            'unsupported version': initResult(requestId, '2026-07-28'),
            'missing capabilities': { ...good, result: { ...good.result, capabilities: undefined } },
            'array capabilities': { ...good, result: { ...good.result, capabilities: [] } },
            'missing serverInfo': { ...good, result: { ...good.result, serverInfo: undefined } },
            'blank server name': { ...good, result: { ...good.result, serverInfo: { name: ' ', version: '1' } } },
            'missing server version': { ...good, result: { ...good.result, serverInfo: { name: 'fixture' } } },
            'nonstring server version': { ...good, result: { ...good.result, serverInfo: { name: 'fixture', version: 1 } } },
        };
        for (const [what, msg] of Object.entries(invalid)) {
            await assert.rejects(async () => verifyMcpInitialize(await responseFor(json, JSON.stringify(msg)), requestId), what + ' (JSON)');
            await assert.rejects(async () => verifyMcpInitialize(await responseFor(sse, sseEvent(msg)), requestId), what + ' (SSE)');
        }
        await assert.rejects(async () => verifyMcpInitialize(await responseFor('text/plain', JSON.stringify(good)), requestId), /JSON or SSE/);
        await assert.rejects(async () => verifyMcpInitialize(await responseFor(json, JSON.stringify(good), { status: 503 }), requestId), /HTTP 200/);
        console.log('dnsaid-runbook: ' + checked + ' inert legacy initialize HTTP responses checked (JSON and complete SSE)');
        // Catalog URL derivation: default port stays out, an explicit port stays in.
        assert.strictEqual(catalogUrl(records, ZONE), `https://catalog.openvibe.network${REGISTRY_PATH}`, 'default-port catalog URL');
        const portRecords = dnsAidRecords(ZONE, endpoints, { registry: { target: 'catalog.openvibe.network', port: 8443, alpn: ['h2'] } });
        assert.strictEqual(catalogUrl(portRecords, ZONE), `https://catalog.openvibe.network:8443${REGISTRY_PATH}`, 'explicit-port catalog URL keeps the advertised port');
        assert.strictEqual(seen.length, checked);
        assert.strictEqual(seen[0].method, 'POST');
        assert.match(seen[0].accept, /text\/event-stream/);
        assert.strictEqual(seen[0].body.method, 'initialize');

        // A zone without an mcp leaf derives no MCP call; a leaf with no TXT fields derives root GET.
        const plain = dnsAidRecords('example.org', [{ name: 'plain', target: 'plain.example.org', alpn: ['h2'] }], { registry: { target: 'catalog.example.org', alpn: ['h2'] } });
        assert.strictEqual(resolve(plain, 'plain._plain._agents.example.org', 'TXT').length, 0, 'no protocol/path, no companion TXT');
        assert.deepEqual(leafCall(plain, 'example.org', 'plain._plain._agents.example.org').url, 'https://plain.example.org/');
        assert.strictEqual(leafCall(plain, 'example.org', 'plain._plain._agents.example.org').method, 'GET');

        // The generator refuses what must never publish.
        assert.throws(() => dnsAidRecords(ZONE, endpoints), /registry/, 'a registry is required, never borrowed from a leaf');
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: ['h2'], service: 'mcp' }], { registry: REGISTRY }), /MCP path/, 'an MCP leaf without a path is refused');
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', alpn: ['h2', 'h2'] }], { registry: REGISTRY }), /duplicate alpn/);
        assert.throws(() => dnsAidRecords(ZONE, [{ name: 'x', target: 'openvibe.network', port: true, alpn: ['h2'] }], { registry: REGISTRY }), /invalid port/, 'no coercion preserves a lying zone');
        const longZone = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(40)}.network`;
        assert.throws(() => dnsAidRecords(longZone, endpoints, { registry: REGISTRY }), /too long/, 'a leaf name over 255 wire octets is refused, not rendered');
        assert.equal(txtSegments('a'.repeat(255)), `"${'a'.repeat(255)}"`, 'the exported splitter still honors 255');
        assert.equal(wireOctets(`a._agent._agents.${ZONE}`) > 0, true);

        // Zone text: pointer first, index SVCB + TXT last.
        const text = zoneText(ZONE, endpoints, { registry: REGISTRY });
        assert.ok(text.startsWith(`${POINTER}. SVCB 0 ${INDEX}.`), text.split('\n')[0]);
        assert.ok(text.trimEnd().endsWith('TXT ' + resolve(records, INDEX, 'TXT')[0].value));

        // The runbook names the discovery this test performs (secondary to the behavior above).
        const runbook = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dns-aid-runbook.md'), 'utf8');
        for (const needle of ['HTTPS catalog', REGISTRY_PATH, 'type=SVCB', 'Tools Diagnostics cannot do this step', 'rejects SVCB', 'txtvers=1', 'never concatenated', 'JSON-RPC POST', 'initialize', 'Rollback', 'returns only this pointer', 'derive the catalog URL', 'capabilities', 'until the old records’ TTL', 'Legacy Streamable HTTP initialization only', 'modern-only endpoints', 'dual-era endpoints', 'not evidence that a modern endpoint', 'EOF is not an event terminator']) {
            assert.ok(runbook.includes(needle), `runbook names: ${needle}`);
        }
        // The worked example is verbatim: every generated record line and every derived
        // request line for that fixture appears in the runbook exactly.
        const exampleRegistry = { target: 'catalog.example.com', alpn: ['h2'] };
        const exampleEndpoints = [
            { name: 'agent', target: 'example.com', alpn: ['h2'], path: '/.well-known/agent.json', protocol: 'agent' },
            { name: 'svc', service: 'mcp', target: 'svc.example.com', port: 8443, alpn: ['h2'], path: '/mcp', protocol: 'mcp' },
        ];
        const exampleDerived = [
            `GET ${leafCall(dnsAidRecords('example.com', exampleEndpoints, { registry: exampleRegistry }), 'example.com', 'agent._agent._agents.example.com').url}`,
            `POST ${leafCall(dnsAidRecords('example.com', exampleEndpoints, { registry: exampleRegistry }), 'example.com', 'svc._mcp._agents.example.com').url}`,
        ];
        assert.deepEqual(exampleDerived, ['GET https://example.com/.well-known/agent.json', 'POST https://svc.example.com:8443/mcp']);
        for (const line of [...zoneText('example.com', exampleEndpoints, { registry: exampleRegistry }).trimEnd().split('\n'), ...exampleDerived]) {
            assert.ok(runbook.includes(line), `runbook worked example carries verbatim: ${line}`);
        }
        console.log('dnsaid-runbook: pointer/index/catalog/leaf discovery + GET/POST derived calls over generated records passed');
    } finally {
        await new Promise((r) => fixture.close(r));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
