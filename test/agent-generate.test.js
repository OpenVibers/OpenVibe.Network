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
    // Shared's served servers[] shape: this site's own server first, then the network's.
    assert.equal(card.servers[0].url, 'https://example.com/mcp');
    assert.equal(card.servers[0].name, 'openvibe-example');
    assert.equal(card.servers[0].title, 'Example');
    assert.equal(card.servers[0].transport, 'streamable-http');
    assert.equal(card.servers[0].auth, 'bearer');
    assert.equal(card.servers[1].name, 'openvibe-network');
    assert.equal(card.site, 'example.com');
    assert.equal(filesOf(bundle)['/.well-known/mcp/server-card.json'].body, filesOf(bundle)['/.well-known/mcp.json'].body, 'both MCP card paths carry the identical body');
    assert.ok(!filesOf(bundle)['/.well-known/agent-card.json'], 'no A2A card without an A2A transport');

    // Minimal descriptor: manifest + catalog only, and the catalog links nowhere it cannot.
    // Undeclared feeds (llms/llmsFull/sitemap) are NOT advertised from home defaults.
    const minimal = generateFiles({ name: 'Tiny', home: 'https://tiny.example' });
    assert.deepEqual(minimal.files.map((f) => f.path), ['/.well-known/agent.json', '/.well-known/api-catalog']);
    const tinyManifest = bodyOf(minimal, '/.well-known/agent.json');
    for (const feed of ['llms', 'llmsFull', 'sitemap']) assert.ok(!(feed in tinyManifest), `undeclared ${feed} is not advertised`);
    const tinyCatalog = bodyOf(minimal, '/.well-known/api-catalog');
    assert.ok(!('service-desc' in tinyCatalog.linkset[0]) && !('service-doc' in tinyCatalog.linkset[0]));
    assert.equal(tinyCatalog.linkset[0].anchor, 'https://tiny.example/');

    // Declared feeds survive, absolutized; undeclared ones stay gone.
    const withLlms = bodyOf(generateFiles({ name: 'L', home: 'https://l.example', llms: '/llms.txt' }), '/.well-known/agent.json');
    assert.equal(withLlms.llms, 'https://l.example/llms.txt');
    assert.ok(!('sitemap' in withLlms), 'undeclared sitemap stays unadvertised beside a declared llms');

    // Site-only descriptor (no home/canonical): normalized once, so every link is absolute and
    // the catalog carries its anchor — never relative hrefs.
    const siteOnly = generateFiles({ name: 'S', site: 'example.com', openapi: '/openapi.json', mcp: { url: '/mcp' } });
    const siteManifest = bodyOf(siteOnly, '/.well-known/agent.json');
    assert.equal(siteManifest.home, 'https://example.com/');
    assert.equal(siteManifest.openapi, 'https://example.com/openapi.json');
    assert.equal(siteManifest.mcp.url, 'https://example.com/mcp');
    const siteCatalog = bodyOf(siteOnly, '/.well-known/api-catalog');
    assert.equal(siteCatalog.linkset[0].anchor, 'https://example.com/');
    assert.equal(siteCatalog.linkset[0]['service-desc'][0].href, 'https://example.com/openapi.json');
    assert.equal(bodyOf(siteOnly, '/.well-known/mcp.json').servers[0].url, 'https://example.com/mcp');

    // The accepted mcp.endpoint alias canonicalizes to mcp.url everywhere (manifest included);
    // an mcp declared with no url/endpoint at all is refused, never advertised empty.
    const alias = generateFiles({ name: 'A', home: 'https://a.example', mcp: { endpoint: '/mcp' } });
    const aliasManifest = bodyOf(alias, '/.well-known/agent.json');
    assert.equal(aliasManifest.mcp.url, 'https://a.example/mcp');
    assert.ok(!('endpoint' in aliasManifest.mcp), 'the endpoint alias does not survive beside the canonical url');
    assert.throws(() => generateFiles({ name: 'A', home: 'https://a.example', mcp: { auth: 'bearer' } }), /mcp\.url \(or endpoint\) is required/);

    // A2A declared: the agent card appears with the declared transport, skills only when given.
    const withAgent = generateFiles({ name: 'Agentful', home: 'https://agent.example', agent: { url: '/a2a', skills: [{ id: 'search', name: 'Search' }] } });
    const agentCard = bodyOf(withAgent, '/.well-known/agent-card.json');
    assert.equal(agentCard.supportedInterfaces[0].url, 'https://agent.example/a2a');
    assert.deepEqual(agentCard.interfaces, agentCard.supportedInterfaces, 'both interface spellings name the same interface');
    assert.equal(agentCard.skills[0].id, 'search');

    // A2A required fields are never omitted: skills is [] (not absent) when none are declared.
    const bareAgent = bodyOf(generateFiles({ name: 'Bare', home: 'https://b.example', agent: { url: '/a2a' } }), '/.well-known/agent-card.json');
    assert.deepEqual(bareAgent.skills, [], 'skills is present-but-empty when undeclared');
    assert.ok(Array.isArray(bareAgent.interfaces) && bareAgent.interfaces[0].protocol, 'interface field carries url+protocol');

    // Invalid descriptors are refused, never half-generated.
    assert.throws(() => generateFiles(null), /descriptor must be an object/);
    assert.throws(() => generateFiles({ home: 'https://x.example' }), /descriptor\.name is required/);
    assert.throws(() => generateFiles({ name: 'X' }), /descriptor\.home \(or site\) is required/);
    assert.throws(() => generateFiles({ name: 42, home: 'https://x.example' }), /descriptor\.name is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'ht tp://bad url' }), /valid http\(s\) URL or hostname/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: 42 }), /descriptor\.openapi must be a string/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: {} }), /agent\.url is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { url: '/a2a', skills: [{ id: 's' }] } }), /skills\[0\] requires id and name/);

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

    // The REAL mount arrangement from server/index.js: a global 1mb parser in front of the
    // router, with /api/v1/agent/generate exempted so the router's own 64 KiB cap is the one
    // that bites. (Without the exemption the global parser accepts up to 1mb first and the
    // 64 KiB limit never engages.) The static check ties this mirror to the shipped mount.
    const fs = require('fs');
    const indexText = fs.readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(indexText.includes("req.path === '/api/v1/agent/generate'"), 'index.js exempts the generate route from the global parser');
    const mounted = express();
    const globalJson = express.json({ limit: '1mb' });
    mounted.use((req, res, next) => {
        if (req.method === 'POST' && req.path === '/api/v1/agent/generate') return next();
        return globalJson(req, res, next);
    });
    mounted.use('/api/v1/agent', router());
    const mountedServer = mounted.listen(0, '127.0.0.1');
    await new Promise((resolve) => mountedServer.once('listening', resolve));
    try {
        const base = `http://127.0.0.1:${mountedServer.address().port}`;
        const sized = (totalBytes) => {
            const skeleton = JSON.stringify({ name: 'Big', home: 'https://big.example', purpose: '' });
            return JSON.stringify({ name: 'Big', home: 'https://big.example', purpose: 'x'.repeat(totalBytes - skeleton.length) });
        };
        const under = await fetch(base + '/api/v1/agent/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: sized(65500) });
        assert.equal(under.status, 200, 'a descriptor just under 64 KiB is accepted at the real mount');
        const over = await fetch(base + '/api/v1/agent/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: sized(65600) });
        assert.equal(over.status, 413, 'a descriptor over 64 KiB is refused at the real mount, not widened to 1mb');
        assert.match((await over.json()).error, /64 KiB/);
    } finally {
        mountedServer.close();
    }
    console.log('agent-generate: hosted well-known files from a posted descriptor ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
