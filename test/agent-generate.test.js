'use strict';
// Hosted agent generators (plan-agent-web item 17): POST a descriptor, get the well-known files.
// Only declared surfaces appear — no MCP card without an MCP endpoint, no catalog link to a
// document the descriptor never named.   node --import ./test/helpers/pg-preload.mjs test/agent-generate.test.js
const assert = require('assert');
const { generateFiles } = require('../server/agent-generate');
const { bootServer } = require('./helpers/boot-server');

const filesOf = (bundle) => Object.fromEntries(bundle.files.map((f) => [f.path, f]));
const bodyOf = (bundle, path) => JSON.parse(filesOf(bundle)[path].body);
const a2a = { url: '/a2a', protocolVersion: '1.0' };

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
    assert.deepEqual(catalog.linkset[0].self, [{ href: 'https://example.com/', type: 'text/html' }]);
    // RFC 9727 A.1: the API's description and docs hang on the callable API's own anchor, so a
    // client looking up that endpoint finds them (not only `self`), and not on the homepage.
    const endpoint = catalog.linkset.find((link) => link.anchor === 'https://example.com/api/v1');
    assert.equal(endpoint?.self[0].href, 'https://example.com/api/v1', 'the callable API remains discoverable alongside OpenAPI and docs');
    assert.deepEqual(endpoint['service-desc'].map((l) => l.href), ['https://example.com/openapi.json'], 'service-desc belongs to the API anchor');
    assert.deepEqual(endpoint['service-doc'].map((l) => l.href), ['https://example.com/docs'], 'service-doc belongs to the API anchor');
    assert.ok(!('service-desc' in catalog.linkset[0]) && !('service-doc' in catalog.linkset[0]), 'the homepage anchor does not claim the API metadata');
    const external = bodyOf(generateFiles({ ...full, api: 'https://api.example.com/v2', status: '/status' }), '/.well-known/api-catalog');
    const externalApi = external.linkset.find((link) => link.anchor === 'https://api.example.com/v2');
    assert.equal(externalApi?.self[0].href, 'https://api.example.com/v2');
    assert.equal(externalApi['service-desc'][0].href, 'https://example.com/openapi.json');
    assert.equal(externalApi.status[0].href, 'https://example.com/status');
    assert.ok(!('status' in catalog.linkset[0]) && !('status' in endpoint), 'no status link the descriptor never declared');
    // An API declared at the homepage itself is one anchor carrying the metadata, not two.
    const rootApi = bodyOf(generateFiles({ ...full, api: '/' }), '/.well-known/api-catalog');
    assert.equal(rootApi.linkset.length, 1);
    assert.equal(rootApi.linkset[0].anchor, 'https://example.com/');
    assert.equal(rootApi.linkset[0]['service-desc'][0].href, 'https://example.com/openapi.json');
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
    const withAgent = generateFiles({ name: 'Agentful', home: 'https://agent.example', agent: { ...a2a, skills: [{ id: 'search', name: 'Search', description: 'Search the site', tags: ['search'] }] } });
    const agentCard = bodyOf(withAgent, '/.well-known/agent-card.json');
    assert.equal(agentCard.supportedInterfaces[0].url, 'https://agent.example/a2a');
    assert.equal(agentCard.supportedInterfaces[0].protocolBinding, 'JSONRPC', 'default interface binding is JSONRPC');
    assert.equal(agentCard.supportedInterfaces[0].protocolVersion, '1.0');
    assert.equal(agentCard.version, '1.0.0', 'service release version is independent from the interface version');
    assert.deepEqual(agentCard.interfaces, agentCard.supportedInterfaces, 'both interface spellings name the same interface');
    assert.equal(agentCard.skills[0].id, 'search');
    assert.equal(agentCard.skills[0].description, 'Search the site');
    assert.deepEqual(agentCard.skills[0].tags, ['search']);

    // Explicit protocol: casing and the HTTP+REST alias normalize to the canonical binding.
    const grpc = bodyOf(generateFiles({ name: 'G', home: 'https://g.example', agent: { ...a2a, protocol: 'grpc', protocolVersion: ' 0.3.0 ' } }), '/.well-known/agent-card.json');
    assert.equal(grpc.interfaces[0].protocolBinding, 'GRPC');
    assert.equal(grpc.interfaces[0].protocolVersion, '0.3.0');
    const rest = bodyOf(generateFiles({ name: 'R', home: 'https://r.example', agent: { ...a2a, protocol: 'http+rest' } }), '/.well-known/agent-card.json');
    assert.equal(rest.interfaces[0].protocolBinding, 'HTTP+JSON', 'the HTTP+REST alias canonicalizes to HTTP+JSON');

    // The address is validated against its binding: gRPC's documented "hostname:port" form is
    // accepted (A2A AgentInterface.url), while HTTP bindings still need an absolute HTTPS URL.
    for (const [url, expected] of [['grpc.example.com:443', 'grpc.example.com:443'], [' GRPC.Example.com:50051 ', 'grpc.example.com:50051'],
        ['[2001:db8::1]:443', '[2001:db8::1]:443'], ['https://g.example/a2a/grpc', 'https://g.example/a2a/grpc']]) {
        const grpcCard = bodyOf(generateFiles({ name: 'G', home: 'https://g.example', agent: { ...a2a, url, protocol: 'GRPC' } }), '/.well-known/agent-card.json');
        assert.equal(grpcCard.supportedInterfaces[0].url, expected, url);
        assert.equal(grpcCard.supportedInterfaces[0].protocolBinding, 'GRPC');
    }
    for (const url of ['grpc.example.com:0', 'grpc.example.com:65536', 'bad_host.example:443', 'user:pw@grpc.example.com:443', 'http://grpc.example.com/a2a']) {
        assert.throws(() => generateFiles({ name: 'G', home: 'https://g.example', agent: { ...a2a, url, protocol: 'GRPC' } }), /GRPC must be hostname:port or an HTTPS URL/, url);
    }
    for (const protocol of ['JSONRPC', 'HTTP+JSON']) {
        assert.throws(() => generateFiles({ name: 'G', home: 'https://g.example', agent: { ...a2a, url: 'grpc.example.com:443', protocol } }), /agent\.url must resolve to an HTTPS URL/, protocol);
    }

    // Declared capabilities and media types are the card's, never overwritten with defaults.
    const imaging = bodyOf(generateFiles({ name: 'I', home: 'https://i.example', agent: { ...a2a,
        capabilities: { streaming: true, pushNotifications: false, extensions: [{ uri: 'https://i.example/ext/v1', required: false }] },
        defaultInputModes: [' image/png ', 'image/jpeg'], defaultOutputModes: ['image/png'] } }), '/.well-known/agent-card.json');
    assert.deepEqual(imaging.capabilities, { streaming: true, pushNotifications: false, extensions: [{ uri: 'https://i.example/ext/v1', required: false }] });
    assert.deepEqual(imaging.defaultInputModes, ['image/png', 'image/jpeg']);
    assert.deepEqual(imaging.defaultOutputModes, ['image/png']);
    const plain = bodyOf(generateFiles({ name: 'P', home: 'https://p.example', agent: a2a }), '/.well-known/agent-card.json');
    assert.deepEqual([plain.capabilities, plain.defaultInputModes, plain.defaultOutputModes], [{}, ['text/plain'], ['text/plain']], 'undeclared: the A2A defaults');
    for (const [agent, message] of [
        [{ capabilities: [] }, /capabilities must be an object/],
        [{ capabilities: { streaming: 'yes' } }, /capabilities\.streaming must be a boolean/],
        [{ capabilities: { extensions: [{}] } }, /extensions must be an array of objects with a uri/],
        [{ defaultInputModes: [] }, /defaultInputModes must be a non-empty array/],
        [{ defaultOutputModes: ['image/png', ' '] }, /defaultOutputModes must be a non-empty array/],
        [{ defaultOutputModes: 'image/png' }, /defaultOutputModes must be a non-empty array/],
    ]) {
        assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { ...a2a, ...agent } }), message, JSON.stringify(agent));
    }

    // A2A required fields are never omitted: skills is [] (not absent) when none are declared.
    const bareAgent = bodyOf(generateFiles({ name: 'Bare', home: 'https://b.example', agent: a2a }), '/.well-known/agent-card.json');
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
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { ...a2a, skills: [{ id: 's' }] } }), /skills\[0\]\.name is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { ...a2a, skills: [{ id: 's', name: 'S' }] } }), /skills\[0\]\.description is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { ...a2a, skills: [{ id: 's', name: 'S', description: 'd' }] } }), /skills\[0\]\.tags must be an array/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', agent: { ...a2a, protocol: 'carrier-pigeon' } }), /protocol must be JSONRPC, GRPC or HTTP\+JSON/);

    // Blank and unsupported-scheme endpoints are refused — never resolved to the homepage or
    // passed through into the manifest.
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', mcp: { url: '   ' } }), /mcp\.url \(or endpoint\) is required/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: '  ' }), /openapi must not be blank/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', openapi: 'ftp://x.example/o.json' }), /openapi must be an http\(s\) URL/);
    assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', mcp: { url: 'javascript:alert(1)' } }), /mcp\.url must be an http\(s\) URL/);
    assert.throws(() => generateFiles({ name: 'X', home: 'ftp://x.example' }), /must be a valid http\(s\) URL or hostname/);
    // No declared endpoint may embed credentials: the site publishes these files verbatim.
    for (const field of ['api', 'openapi', 'docs', 'llms', 'llmsFull', 'sitemap', 'status']) {
        for (const value of ['https://user:secret@x.example/p', 'https://user@x.example/p', 'https://:secret@x.example/p']) {
            assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', [field]: value }), new RegExp(`${field} must not embed a username or password`), `${field} ${value}`);
        }
    }
    for (const mcp of [{ url: 'https://user:secret@x.example/mcp' }, { endpoint: 'https://user@x.example/mcp' }]) {
        assert.throws(() => generateFiles({ name: 'X', home: 'https://x.example', mcp }), /mcp\.url must not embed a username or password/);
    }
    // …but padding around a real value trims, and a blank url falls back to a declared endpoint alias.
    const padded = generateFiles({ name: 'P', home: 'https://p.example', mcp: { url: '  ', endpoint: ' /mcp ' } });
    assert.equal(bodyOf(padded, '/.well-known/agent.json').mcp.url, 'https://p.example/mcp');

    // Site aliases canonicalize to one hostname form however they were spelled.
    const siteUrl = generateFiles({ name: 'S', site: 'https://Example.COM/' });
    assert.equal(siteUrl.site, 'example.com');
    assert.equal(bodyOf(siteUrl, '/.well-known/agent.json').site, 'example.com');

    // A bare publisher input is a hostname, not a relative path or a URL with no authority.
    for (const home of ['publisher.example/docs', '/docs', '//publisher.example', 'publisher.example:443',
        'publisher.example?x=1', 'https:/publisher.example', 'https:///publisher.example',
        'docs', '12345', '127.1', 'wrong_name.example', '-wrong.example', 'example..test']) {
        assert.throws(() => generateFiles({ name: 'Example', home }), /home .*valid http\(s\) URL or hostname/, home);
    }
    for (const [arg, expected] of [
        [{ home: ' HTTP://Example.COM:8080/docs/start?x=1 ' }, 'http://example.com:8080/docs/start?x=1'],
        [{ canonical: 'bücher.example' }, 'https://xn--bcher-kva.example/'],
        [{ site: 'publisher.example' }, 'https://publisher.example/'],
    ]) {
        assert.equal(bodyOf(generateFiles({ name: 'Example', ...arg }), '/.well-known/agent.json').home, expected);
    }

    for (const protocolVersion of [undefined, '', ' ', 1, 'next']) {
        assert.throws(() => generateFiles({ name: 'Example', home: 'https://example.com', agent: { ...a2a, protocolVersion } }),
            /agent\.protocolVersion is required/);
    }
    for (const [home, url] of [['https://example.com', 'http://agent.example/rpc'], ['http://example.com', '/a2a']]) {
        assert.throws(() => generateFiles({ name: 'Example', home, agent: { ...a2a, url } }), /agent\.url must resolve to an HTTPS URL/);
    }
    const skill = { id: ' lookup ', name: ' Lookup ', description: ' Find entries ', tags: [' lookup '] };
    for (const skills of [[skill, { ...skill, id: 'lookup' }], [{ ...skill, tags: [' '] }], [{ ...skill, examples: [42] }]]) {
        assert.throws(() => generateFiles({ name: 'Example', home: 'https://example.com', agent: { ...a2a, skills } }), /id must be unique|non-blank strings/);
    }
    const clean = bodyOf(generateFiles({ name: 'Example', home: 'http://example.com',
        agent: { ...a2a, url: 'https://a2a.example/rpc', skills: [skill] } }), '/.well-known/agent-card.json');
    assert.equal(clean.supportedInterfaces[0].url, 'https://a2a.example/rpc');
    assert.deepEqual(clean.skills, [{ id: 'lookup', name: 'Lookup', description: 'Find entries', tags: ['lookup'] }]);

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

    // Boot server/index.js itself: run the normal site parsers, limiter and router in their real order.
    const srv = await bootServer();
    try {
        const post = (path, body, type = 'application/json') => fetch(srv.base + path, {
            method: 'POST', headers: { 'content-type': type }, body, redirect: 'error',
        });
        const path = '/api/v1/agent/generate';
        const complete = await post(path, JSON.stringify(full));
        assert.equal(complete.status, 200);
        assert.deepEqual(await complete.json(), bundle);
        const bad = await post(path, JSON.stringify({ home: 'https://x.example' }));
        assert.equal(bad.status, 400);
        assert.match((await bad.json()).error, /descriptor\.name is required/);

        const sized = (totalBytes, wide = false) => {
            const skeleton = { name: 'Large', home: 'https://large.example', purpose: '' };
            const remain = totalBytes - Buffer.byteLength(JSON.stringify(skeleton));
            skeleton.purpose = wide ? 'é'.repeat(Math.floor(remain / 2)) + 'x'.repeat(remain % 2) : 'x'.repeat(remain);
            const body = JSON.stringify(skeleton);
            assert.equal(Buffer.byteLength(body), totalBytes);
            return body;
        };
        // Every spelling Express routes to the generator, including an extra slash at the mount
        // boundary, gets the generator's own parser only.
        for (const variant of [path, path + '/', path.toUpperCase(), '/api/v1/agent//generate', '/API/v1/agent//Generate/']) {
            for (const [bytes, expected] of [[65535, 200], [65536, 200], [65537, 413]]) {
                const res = await post(variant, sized(bytes, variant.endsWith('/')));
                assert.equal(res.status, expected, `${variant} at ${bytes} bytes`);
                assert.match(res.headers.get('content-type') || '', /^application\/json/);
                const out = await res.json();
                if (expected === 413) assert.match(out.error, /64 KiB/);
                else assert.equal(out.site, 'large.example');
            }
            const malformed = await post(variant, '{"name":"Incomplete"');
            assert.equal(malformed.status, 400);
            assert.match(malformed.headers.get('content-type') || '', /^application\/json/);
            assert.equal(typeof (await malformed.json()).error, 'string');

            for (const length of [0, 70000]) {
                const form = await post(variant, new URLSearchParams({ name: 'Form', home: 'https://form.example', purpose: 'x'.repeat(length) }),
                    'application/x-www-form-urlencoded');
                assert.equal(form.status, 400, 'the real global form parser must not turn a form into a JSON descriptor');
                assert.match((await form.json()).error, /descriptor/);
            }
        }
        const encoded = await post('/api/v1/agent/%67enerate', sized(65537));
        assert.equal(encoded.status, 404, 'an encoded spelling that Express does not route still does not generate');
        await encoded.text();
    } finally {
        await srv.stop();
    }
    console.log('agent-generate: descriptor contracts and real Network parser/mount passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
