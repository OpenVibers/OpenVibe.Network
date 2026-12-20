'use strict';
// Hosted agent generators (plan-agent-web item 17): POST a descriptor, get the well-known files.
// Only declared surfaces appear — no MCP card without an MCP endpoint, no catalog link to a
// document the descriptor never named.   node test/agent-generate.test.js
const assert = require('assert');
const express = require('express');
const { generateFiles, router } = require('../server/agent-generate');

const filesOf = (bundle) => Object.fromEntries(bundle.files.map((f) => [f.path, f]));
const bodyOf = (bundle, path) => JSON.parse(filesOf(bundle)[path].body);

(async () => {
    // A full descriptor, shaped like Network's own (server/agent-descriptor.js) plus an MCP endpoint.
    const full = {
        id: 'example', name: 'Example', purpose: 'Public examples', version: '2.1.0',
        home: 'https://example.com/', site: 'example.com', api: '/api/v1',
        openapi: '/openapi.json', docs: '/docs', mcp: { url: '/mcp', auth: 'bearer' },
    };
    const bundle = generateFiles(full);
    assert.equal(bundle.site, 'example.com');
    const manifest = bodyOf(bundle, '/.well-known/agent.json');
    assert.equal(manifest.network, 'OpenVibe');
    assert.equal(manifest.openapi, 'https://example.com/openapi.json');
    assert.equal(manifest.mcp.url, 'https://example.com/mcp');
    const catalog = bodyOf(bundle, '/.well-known/api-catalog');
    assert.equal(filesOf(bundle)['/.well-known/api-catalog'].contentType, 'application/linkset+json');
    assert.equal(catalog.linkset[0].anchor, 'https://example.com/');
    assert.equal(catalog.linkset[0]['service-desc'][0].href, 'https://example.com/openapi.json');
    assert.equal(catalog.linkset[0]['service-doc'][0].href, 'https://example.com/docs');
    assert.ok(!('status' in catalog.linkset[0]), 'no status link the descriptor never declared');
    const card = bodyOf(bundle, '/.well-known/mcp.json');
    assert.equal(card.serverInfo.name, 'Example');
    assert.equal(card.serverInfo.version, '2.1.0');
    assert.equal(card.transport.endpoint, 'https://example.com/mcp');
    assert.equal(filesOf(bundle)['/.well-known/mcp/server-card.json'].body, filesOf(bundle)['/.well-known/mcp.json'].body, 'both MCP card paths carry the identical body');
    assert.ok(!filesOf(bundle)['/.well-known/agent-card.json'], 'no A2A card without an A2A transport');

    // Minimal descriptor: manifest + catalog only, and the catalog links nowhere it cannot.
    const minimal = generateFiles({ name: 'Tiny', home: 'https://tiny.example' });
    assert.deepEqual(minimal.files.map((f) => f.path), ['/.well-known/agent.json', '/.well-known/api-catalog']);
    const tinyCatalog = bodyOf(minimal, '/.well-known/api-catalog');
    assert.ok(!('service-desc' in tinyCatalog.linkset[0]) && !('service-doc' in tinyCatalog.linkset[0]));

    // A2A declared: the agent card appears with the declared transport, skills only when given.
    const withAgent = generateFiles({ name: 'Agentful', home: 'https://agent.example', agent: { url: '/a2a', skills: [{ id: 'search', name: 'Search' }] } });
    const agentCard = bodyOf(withAgent, '/.well-known/agent-card.json');
    assert.equal(agentCard.supportedInterfaces[0].url, 'https://agent.example/a2a');
    assert.equal(agentCard.skills[0].id, 'search');

    // Invalid descriptors are refused, never half-generated.
    assert.throws(() => generateFiles(null), /descriptor must be an object/);
    assert.throws(() => generateFiles({ home: 'https://x.example' }), /descriptor\.name is required/);
    assert.throws(() => generateFiles({ name: 'X' }), /descriptor\.home \(or site\) is required/);

    // HTTP round-trip on a bare app (the mount itself is three lines in server/index.js).
    const app = express();
    app.use('/api/v1/agent', router());
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const res = await fetch(base + '/api/v1/agent/generate', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(full),
        });
        assert.equal(res.status, 200);
        const posted = await res.json();
        assert.deepEqual(posted.files.map((f) => f.path), bundle.files.map((f) => f.path));
        const bad = await fetch(base + '/api/v1/agent/generate', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ home: 'https://x.example' }),
        });
        assert.equal(bad.status, 400);
        assert.match((await bad.json()).error, /descriptor\.name is required/);
    } finally {
        server.close();
    }
    console.log('agent-generate: hosted well-known files from a posted descriptor ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
