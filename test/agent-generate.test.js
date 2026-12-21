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
    const withAgent = generateFiles({ name: 'Agentful', home: 'https://agent.example', agent: { url: '/a2a', skills: [{ id: 'search', name: 'Search', description: 'Search the site', tags: ['search'] }] } });
    const agentCard = bodyOf(withAgent, '/.well-known/agent-card.json');
    assert.equal(agentCard.supportedInterfaces[0].url, 'https://agent.example/a2a');
    assert.equal(agentCard.supportedInterfaces[0].protocolBinding, 'JSONRPC', 'default interface binding is JSONRPC');
    assert.deepEqual(agentCard.interfaces, agentCard.supportedInterfaces, 'both interface spellings name the same interface');
    assert.equal(agentCard.skills[0].id, 'search');
    assert.equal(agentCard.skills[0].description, 'Search the site');
    assert.deepEqual(agentCard.skills[0].tags, ['search']);

    // Explicit protocol: casing and the HTTP+REST alias normalize to the canonical binding.
    const grpc = bodyOf(generateFiles({ name: 'G', home: 'https://g.example', agent: { url: '/a2a', protocol: 'grpc' } }), '/.well-known/agent-card.json');
    assert.equal(grpc.interfaces[0].protocolBinding, 'GRPC');
    const rest = bodyOf(generateFiles({ name: 'R', home: 'https://r.example', agent: { url: '/a2a', protocol: 'http+rest' } }), '/.well-known/agent-card.json');
    assert.equal(rest.interfaces[0].protocolBinding, 'HTTP+JSON', 'the HTTP+REST alias canonicalizes to HTTP+JSON');

    // A2A required fields are never omitted: skills is [] (not absent) when none are declared.
    const bareAgent = bodyOf(generateFiles({ name: 'Bare', home: 'https://b.example', agent: { url: '/a2a' } }), '/.well-known/agent-card.json');
    assert.deepEqual(bareAgent.skills, [], 'skills is present-but-empty when undeclared');
    assert.ok(Array.isArray(bareAgent.interfaces) && bareAgent.interfaces[0].protocolBinding, 'interface field carries url+protocolBinding');

    // Invalid descriptors are refused, never half-generated.
    assert.throws(() => generateFiles(null), /descriptor must be an object/);
    assert.throws(() => generateFiles({ home: 'https://x.example' }), /descriptor\.name is required/);
    assert.throws(() => generateFiles({ name: 'X' }), /descriptor\.home \(or site\) is required/);
    assert.throws(() => generateFiles({ name: 42, home: 'https://x.example' }), /descriptor\.name is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'ht tp://bad url' }), /valid http\(s\) URL or hostname/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: 42 }), /descriptor\.openapi must be a string/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: {} }), /agent\.url is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { url: '/a2a', skills: [{ id: 's' }] } }), /skills\[0\]\.name is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { url: '/a2a', skills: [{ id: 's', name: 'S' }] } }), /skills\[0\]\.description is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { url: '/a2a', skills: [{ id: 's', name: 'S', description: 'd' }] } }), /skills\[0\]\.tags must be an array/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { url: '/a2a', protocol: 'carrier-pigeon' } }), /protocol must be JSONRPC, GRPC or HTTP\+JSON/);

    // Blank and unsupported-scheme endpoints are refused — never resolved to the homepage or
    // passed through into the manifest.
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', mcp: { url: '   ' } }), /mcp\.url \(or endpoint\) is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: '  ' }), /openapi must not be blank/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: 'ftp://x.example/o.json' }), /openapi must be an http\(s\) URL/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', mcp: { url: 'javascript:alert(1)' } }), /mcp\.url must be an http\(s\) URL/);
    assert.throws(() => generateFiles({ name: 'X', home: 'ftp://x.example' }), /must be an http\(s\) URL or hostname/);
    // …but padding around a real value trims, and a blank url falls back to a declared endpoint alias.
    const padded = generateFiles({ name: 'P', home: 'https://p.example', mcp: { url: '  ', endpoint: ' /mcp ' } });
    assert.equal(bodyOf(padded, '/.well-known/agent.json').mcp.url, 'https://p.example/mcp');

    // Site aliases canonicalize to one hostname form however they were spelled.
    const siteUrl = generateFiles({ name: 'S', site: 'https://Example.COM/' });
    assert.equal(siteUrl.site, 'example.com');
    assert.equal(bodyOf(siteUrl, '/.well-known/agent.json').site, 'example.com');

    // MCP transport passes through trimmed and consistent between manifest and card.
    const transported = generateFiles({ name: 'T', home: 'https://t.example', mcp: { url: '/mcp', transport: ' streamable-http ' } });
    assert.equal(bodyOf(transported, '/.well-known/agent.json').mcp.transport, 'streamable-http');
    assert.equal(bodyOf(transported, '/.well-known/mcp.json').servers[0].transport, 'streamable-http');
    assert.throws(() => generateFiles({ name: 'T', home: 'https://t.example', mcp: { url: '/mcp', transport: ' ' } }), /transport must be a non-blank string/);

    // The served card's llms: invented /llms.txt is dropped when undeclared; a declared custom
    // llms URL wins. (Both card paths carry the same body, so one check covers both.)
    assert.ok(!('llms' in card), 'no invented /llms.txt on the MCP card when undeclared');
    const customLlms = generateFiles({ name: 'C', home: 'https://c.example', llms: '/guides/llms.txt', mcp: { url: '/mcp' } });
    assert.equal(bodyOf(customLlms, '/.well-known/mcp.json').llms, 'https://c.example/guides/llms.txt');

    // An API declared without OpenAPI/docs still appears in the catalog, anchored at the API base.
    const apiOnly = bodyOf(generateFiles({ name: 'ApiOnly', home: 'https://api.example', api: '/api/v2' }), '/.well-known/api-catalog');
    assert.equal(apiOnly.linkset.length, 2);
    assert.equal(apiOnly.linkset[1].anchor, 'https://api.example/api/v2');
    assert.equal(apiOnly.linkset[1].self[0].href, 'https://api.example/api/v2');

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

    // The REAL mount arrangement from server/index.js: global 1mb JSON + urlencoded parsers in
    // front of the router, with the generate route exempted from BOTH (flagged) so the router's
    // own 64 KiB JSON cap is the only parser that ever touches it. The exemption predicate must
    // cover the path variants Express routing accepts (trailing slash, case, percent-encoding):
    // an exact-string exemption let those spellings arrive pre-parsed at 1mb, and form bodies
    // arrived parsed at the urlencoded default — both bypassing the JSON-only cap. The static
    // checks tie this mirror to the shipped mount.
    const fs = require('fs');
    const indexText = fs.readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(indexText.includes('agentGeneratePath') && indexText.includes('_agentGenSkipBody'), 'index.js exempts the generate route (variants included) from both global parsers');
    const agentGeneratePath = (p) => {
        let decoded = p;
        try { decoded = decodeURIComponent(p); } catch { /* keep raw */ }
        return /^\/api\/v1\/agent\/generate\/?$/i.test(decoded);
    };
    const mounted = express();
    const globalJson = express.json({ limit: '1mb' });
    const globalForm = express.urlencoded({ extended: true });
    mounted.use((req, res, next) => {
        if (req.method === 'POST' && agentGeneratePath(req.path)) { req._agentGenSkipBody = true; return next(); }
        return globalJson(req, res, next);
    });
    mounted.use((req, res, next) => (req._agentGenSkipBody ? next() : globalForm(req, res, next)));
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
        // Path variants Express routing accepts must hit the same cap, not the 1mb parser:
        // trailing slash and upper case both route (non-strict, case-insensitive matching).
        for (const variant of ['/api/v1/agent/generate/', '/API/V1/AGENT/GENERATE']) {
            const res = await fetch(base + variant, { method: 'POST', headers: { 'content-type': 'application/json' }, body: sized(65600) });
            assert.equal(res.status, 413, `${variant} over 64 KiB is refused at the real mount`);
        }
        // Percent-encoded spellings never route (Express matches the raw path), so there is
        // nothing to bypass: 404 before any parser runs, oversize or not. The exemption
        // predicate decodes anyway — belt and braces if routing ever starts decoding.
        const encoded = await fetch(base + '/api/v1/agent/%67enerate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: sized(65600) });
        assert.equal(encoded.status, 404, 'a percent-encoded spelling does not route');
        const variantUnder = await fetch(base + '/api/v1/agent/generate/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: sized(65500) });
        assert.equal(variantUnder.status, 200, 'a trailing-slash descriptor under the cap still generates');
        // Form bodies are not JSON descriptors: the route is JSON-only, so a form post is
        // refused by the handler (nothing parsed it past the cap on the way in).
        const form = await fetch(base + '/api/v1/agent/generate', {
            method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ name: 'Formy', home: 'https://form.example', purpose: 'x'.repeat(70000) }).toString(),
        });
        assert.equal(form.status, 400, 'a form body is refused at the JSON-only route, never generated from');
        assert.match((await form.json()).error, /descriptor\.name is required/);
    } finally {
        mountedServer.close();
    }
    console.log('agent-generate: hosted well-known files from a posted descriptor ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
