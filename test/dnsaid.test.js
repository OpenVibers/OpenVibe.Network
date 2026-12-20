'use strict';
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { gate } = require('../server/public-cors');
const { dnsAidRecords, mountDnsAidRegistry, txtSegments, wireOctets, zoneText } = require('../server/dnsaid');

const zone = 'example.test', parent = '_agents.' + zone, index = '_index.' + parent;
const registry = { target: 'catalog.example.test', alpn: ['h2', 'http/1.1'] };
const agent = { name: 'agent', target: 'pages.example.test', alpn: ['h2'], protocol: 'agent', path: '/.well-known/agent.json' };
const tools = { name: 'tools', service: 'mcp', target: 'tools.example.test', port: 8443, alpn: ['EoQ', 'http/1.1'], path: '/mcp' };
const endpoints = [tools, agent];
const render = (leaves, d = zone, r = registry) => dnsAidRecords(d, leaves, { registry: r });
const edited = (fields) => render([{ ...agent, ...fields }]);
const one = (records, name, type) => {
    const matched = records.filter(r => r.name === name && r.type === type);
    assert.ok(matched.length <= 1);
    return matched[0]?.value;
};
function parseTxt(value) {
    const parts = [...value.matchAll(/"((?:[^"\\]|\\(?:\d{3}|.))*)"/g)];
    assert.equal(parts.map(m => m[0]).join(' '), value);
    return parts.map(([, str]) => {
        const bytes = Array.from(str.matchAll(/\\(\d{3})|\\(.)|(.)/gs), ([, n, escaped, raw]) => n === undefined ? (escaped ?? raw).charCodeAt(0) : Number(n));
        assert.ok(bytes.length <= 255 && bytes.every(b => b <= 255));
        return { n: bytes.length, value: new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes)) };
    });
}
function parseBinding(value) {
    const [, priority, target, text] = /^(\d+) (\S+)\.(?: (.*))?$/.exec(value);
    const p = Object.fromEntries(Array.from((text || '').matchAll(/([^ =]+)=(?:"([^"]*)"|(\S+))/g), ([, key, q, raw]) => [key, q ?? raw]));
    for (const key of p.mandatory?.split(',') || []) assert.ok(['alpn', 'port'].includes(key) && Object.hasOwn(p, key));
    return { priority: Number(priority), target, port: p.port ? Number(p.port) : 443, alpn: p.alpn?.split(',') || [] };
}
function locator(records, owner) {
    const binding = parseBinding(one(records, owner, 'SVCB'));
    assert.equal(binding.priority, 1);
    const txt = one(records, owner, 'TXT');
    const properties = txt ? parseTxt(txt).map(s => s.value) : [];
    if (txt) assert.equal(properties.shift(), 'txtvers=1');
    const fields = Object.fromEntries(properties.map(s => [s.slice(0, s.indexOf('=')), s.slice(s.indexOf('=') + 1)]));
    return { ...binding, protocol: fields.proto, url: 'https://' + binding.target + (binding.port === 443 ? '' : ':' + binding.port) + (fields.path || '/') };
}
const records = render(endpoints);
const alias = parseBinding(one(records, parent, 'SVCB'));
assert.deepEqual(alias, { priority: 0, target: index, port: 443, alpn: [] });
const direct = locator(records, index);
assert.equal(direct.url, 'https://catalog.example.test/api/v1/registry/dns-aid', 'the index is not the first leaf');
assert.deepEqual(locator(records, alias.target), direct);
assert.deepEqual(locator(records, 'tools._mcp.' + parent), { priority: 1, target: tools.target, port: 8443, alpn: tools.alpn, protocol: 'mcp', url: 'https://tools.example.test:8443/mcp' });
assert.equal(locator(records, 'agent._agent.' + parent).url, 'https://pages.example.test/.well-known/agent.json');
assert.equal(one(edited({ path: undefined, protocol: undefined }), 'agent._agent.' + parent, 'TXT'), undefined);
assert.equal(zoneText('Example.Test.', [agent], { registry }), [
    parent + '. SVCB 0 ' + index + '.',
    'agent._agent.' + parent + '. SVCB 1 pages.example.test. alpn="h2" port=443 mandatory=alpn,port',
    'agent._agent.' + parent + '. TXT "txtvers=1" "proto=agent" "path=/.well-known/agent.json"',
    index + '. SVCB 1 catalog.example.test. alpn="h2,http/1.1" port=443 mandatory=alpn,port',
    index + '. TXT "txtvers=1" "path=/api/v1/registry/dns-aid"',
    '',
].join('\n'));
assert.throws(() => dnsAidRecords(zone, [agent]), /explicit registry/);
assert.throws(() => render([agent], zone, { ...registry, target: '_bad.example.test' }), /invalid target/);
assert.throws(() => render([agent], 'not a zone'), /invalid zone/);
assert.throws(() => render([]), /at least one endpoint/);
assert.throws(() => render([agent, agent]), /duplicate endpoint/);
assert.doesNotThrow(() => render([agent, { ...agent, service: 'other' }]));
for (const name of [42, '_index', 'bad name', 'a'.repeat(64)]) assert.throws(() => edited({ name }), /invalid endpoint name/);
for (const target of ['localhost', 'a_b.example.test', '192.0.2.1']) assert.throws(() => edited({ target }), /invalid target/);
for (const alpn of ['h2', [], ['h2', 42], ['h2,x'], ['"'], ['\\'], ['h2', 'h2'], Array(1), ['x'.repeat(256)]]) assert.throws(() => edited({ alpn }), /invalid alpn|duplicate alpn/);
assert.doesNotThrow(() => edited({ alpn: ['X'.repeat(255)] }));
for (const port of [0, 65536, true, '8443', -1, 2.5, null]) assert.throws(() => edited({ port }), /invalid port/);
for (const port of [1, 443, 65535]) assert.equal(locator(edited({ port }), 'agent._agent.' + parent).port, port);
for (const path of ['mcp', '//two.example/path', '/mcp?x=1', '/mcp#card', '/bad%', '/bad%0', '/bad%GG', '/x/./y', '/x/../y', '/x/%2e/y', '/x/.%2E/y', '/x/%2E%2e/y', '/x\\y', '/x y', '/café', '/x[1]', null]) assert.throws(() => edited({ path }), /invalid path/);
for (const path of ['/', '/one//two/', '/caf%C3%A9/%2F/%25/', "/p-,;=@!$&'()*+~"]) assert.equal(locator(edited({ path }), 'agent._agent.' + parent).url, 'https://pages.example.test' + path);
for (const protocol of [null, '', '1mcp', 'mcp/other', 'mcp+http', 'mcp.http', 'mcp_m', 'mcp,m', 'mcp m', 'a'.repeat(250)]) assert.throws(() => edited({ protocol }), /invalid protocol/);
assert.equal(locator(edited({ protocol: 'X-9' }), 'agent._agent.' + parent).protocol, 'X-9');
assert.throws(() => render([{ ...tools, path: undefined }]), /MCP path is required/);
assert.throws(() => render([{ ...tools, protocol: 'agent' }]), /invalid protocol/);
assert.doesNotThrow(() => edited({ service: 's'.repeat(62) }));
assert.throws(() => edited({ service: 's'.repeat(63) }), /invalid service/);
const longZone = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(40)].join('.');
const name = 'x'.repeat(256 - wireOctets('x._s._agents.' + longZone));
assert.equal(wireOctets(name + '._s._agents.' + longZone + '.'), 255);
assert.doesNotThrow(() => render([{ ...agent, name, service: 's' }], longZone));
assert.throws(() => render([{ ...agent, name: name + 'n', service: 's' }], longZone), /256 octets/);

const path250 = '/' + '%C3%A9'.repeat(41) + 'abc';
assert.equal(path250.length, 250);
assert.equal(parseTxt(one(edited({ path: path250 }), 'agent._agent.' + parent, 'TXT')).at(-1).n, 255);
assert.throws(() => edited({ path: path250 + 'd' }), /invalid path/);
assert.equal(parseTxt(one(edited({ protocol: 'p'.repeat(249) }), 'agent._agent.' + parent, 'TXT'))[1].n, 255);
for (const [s, sizes] of [['a'.repeat(255), [255]], ['a'.repeat(256), [255, 1]], ['é'.repeat(127) + 'a', [255]],
    ['é'.repeat(128), [254, 2]], ['a'.repeat(253) + '🪁', [253, 4]], ['a'.repeat(253) + '%2F', [253, 3]],
    ['a'.repeat(252) + '%2F', [255]], ['a'.repeat(254) + '"\n\\', [255, 2]]]) {
    const chunks = parseTxt(txtSegments(s));
    assert.deepEqual(chunks.map(c => c.n), sizes);
    assert.equal(chunks.map(c => c.value).join(''), s);
}

(async () => {
    const app = express();
    app.use(gate((_req, _res, next) => next()));
    const warnings = [];
    assert.equal(mountDnsAidRegistry(app, ''), false);
    assert.equal(mountDnsAidRegistry(app, '{"bad":true}', { warn: (msg) => warnings.push(msg) }), false);
    assert.equal(warnings.length, 1);
    assert.equal(mountDnsAidRegistry(app, JSON.stringify({ zone, endpoints, registry })), true);
    const plainRegistry = { ...registry, target: 'plain-catalog.example.test', port: 8443 };
    const plain = render([agent], zone, plainRegistry);
    assert.equal(mountDnsAidRegistry(app, JSON.stringify({ zone, endpoints: [agent], registry: plainRegistry })), true);
    app.get('/.well-known/agent.json', (_req, res) => res.json({ name: 'Agent fixture' }));

    const mcp = new Server({ name: 'Fixture MCP', version: '1' }, { capabilities: {} });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    await mcp.connect(transport);
    app.post('/mcp', express.json(), (req, res) => transport.handleRequest(req, res, req.body));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function request(url, method = 'GET', body, headers = {}) {
        // Use the advertised Host and path without resolving that name or dialing its port.
        const u = new URL(url);
        const res = await new Promise((ok, fail) => {
            const req = http.request({ host: '127.0.0.1', port: server.address().port, path: u.pathname, method, headers: { Host: u.host, ...headers } }, ok);
            req.on('error', fail).end(body);
        });
        const chunks = [];
        for await (const bytes of res) chunks.push(bytes);
        return { status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers };
    }
    try {
        const got = await request(locator(records, alias.target).url, 'GET', undefined, { Origin: 'https://reader.example.test' });
        assert.equal(got.status, 200);
        assert.match(got.headers['content-type'], /^application\/json/);
        assert.equal(got.headers['cache-control'], 'public, max-age=300');
        assert.equal(got.headers['access-control-allow-origin'], '*');
        assert.equal((await request(direct.url)).body, got.body);
        const head = await request(direct.url, 'HEAD');
        assert.deepEqual([head.status, head.body], [200, '']);
        assert.equal((await request(direct.url.replace('catalog.', 'pages.'))).status, 404);
        assert.equal((await request(direct.url, 'POST')).status, 404);
        const catalog = JSON.parse(got.body);
        assert.deepEqual(catalog, { version: 1, zone, entries: [
            { name: 'agent', service: 'agent', owner: 'agent._agent.' + parent },
            { name: 'tools', service: 'mcp', owner: 'tools._mcp.' + parent },
        ] });
        const plainIndex = locator(plain, index);
        assert.equal(plainIndex.port, 8443);
        assert.equal(one(plain, 'tools._mcp.' + parent, 'SVCB'), undefined);
        const noMcp = JSON.parse((await request(plainIndex.url)).body).entries.map(e => locator(plain, e.owner));
        assert.deepEqual(noMcp.map(e => e.protocol), ['agent']);
        assert.equal((await request(noMcp[0].url)).body, '{"name":"Agent fixture"}');

        const leaf = locator(records, catalog.entries.find(e => e.service === 'mcp').owner);
        assert.equal(leaf.protocol, 'mcp');
        assert.equal((await request(leaf.url)).status, 404);
        const reply = await request(leaf.url, 'POST', JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'DNS-AID test', version: '1' } },
        }), { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
        assert.equal(reply.status, 200);
        const init = JSON.parse(reply.body);
        assert.equal(init.id, 1);
        assert.equal(init.result.serverInfo.name, 'Fixture MCP');
    } finally {
        await mcp.close();
        await new Promise((resolve) => server.close(resolve));
    }
    console.log('dnsaid: registry, CORS, exact lookup, MCP POST, and TXT/wire boundaries passed');
})().catch((e) => { console.error(e); process.exitCode = 1; });
