'use strict';
/**
 * auth.md (plan-agent-web item 07): the agent login instructions generated from the OIDC
 * discovery document. The generator is pure over the metadata oidc.js publishes, so every
 * endpoint, grant, scope and claim it names is one the discovery document answers — a stale
 * flow cannot survive a metadata change. The route is exercised through a fake app.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildAuthMd } = require('../server/auth/auth-md');
const { metadata, mount, mountAuthMd } = require('../server/auth/oidc');

const config = { baseUrl: 'https://openvibe.network', jwt: { issuer: 'https://openvibe.network' } };
const doc = metadata(config);
const md = buildAuthMd(doc);

// Every endpoint the discovery document publishes appears verbatim.
for (const key of ['issuer', 'authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri']) {
    assert.ok(md.includes(doc[key]), `${key} (${doc[key]}) named in auth.md`);
}
for (const grant of doc.grant_types_supported) assert.ok(md.includes(grant), `grant ${grant} named`);
for (const scope of doc.scopes_supported) assert.ok(md.includes(`\`${scope}\``), `scope ${scope} named`);
for (const claim of doc.claims_supported) assert.ok(md.includes(`\`${claim}\``), `claim ${claim} named`);
assert.ok(md.includes('`S256`'), 'PKCE method named');
assert.ok(md.startsWith('# Sign in to OpenVibe'), 'titled for agents');

// Deterministic: same discovery document, same bytes.
assert.strictEqual(buildAuthMd(doc), md, 'deterministic render');

// A changed discovery document changes the render (no stale static copy).
const changed = buildAuthMd({ ...doc, token_endpoint: 'https://openvibe.network/oauth/token2' });
assert.ok(changed.includes('`https://openvibe.network/oauth/token2`'), 'render follows the discovery document');

// The route: mount registers /auth.md serving the generated markdown with the discovery cache.
const routes = new Map();
const fakeApp = { get: (path, handler) => routes.set(Array.isArray(path) ? path.join(',') : path, handler) };
mount(fakeApp);
assert.ok([...routes.keys()].some((k) => k.includes('/.well-known/openid-configuration')), 'discovery route still mounted');
const handler = routes.get('/auth.md');
assert.ok(handler, '/auth.md mounted');
const headers = {};
let sentType = null;
let sentBody = null;
handler(
    { app: { locals: { config } } },
    {
        set: (k, v) => { headers[k] = v; },
        type: (t) => { sentType = t; return { send: (b) => { sentBody = b; } }; },
    },
);
assert.strictEqual(headers['Cache-Control'], 'public, max-age=3600');
assert.match(sentType, /text\/markdown/);
assert.strictEqual(sentBody, md, 'route serves exactly the generated document');

console.log('auth-md: generated from discovery (every endpoint/grant/scope/claim verbatim), deterministic, /auth.md route serves it: passed');

// Follow-up docs (review round on #1556): client requirements and the login_hint caveat.
assert.ok(md.includes('## Your client') && md.includes('client_secret') && md.includes('PKCE'), 'client-specific requirements documented');
assert.ok(md.includes('older clients are matched case-insensitively') && md.includes('byte-for-byte'), 'redirect URI advice keeps the exact-match rule and clarifies older clients match case-insensitively');
assert.ok(md.includes('does not bind the account'), 'login_hint clarified as a non-binding hint');

// Real middleware order (review round on #1556): index.js registers /auth.md BEFORE the
// agent-layer Markdown middleware; a twin-first composition 404s /auth.md (the bug), the
// production order serves it under every Accept, with both discovery routes intact.
(async () => {
    const express = require('express');
    const agentLayer = require('openvibe-shared/agent-layer');
    const descriptor = { home: 'https://openvibe.network', site: 'openvibe.network', id: 'network', name: 'OpenVibe Network' };
    const renderNone = async () => null; // no twin for /auth, as on the real site
    function buildApp(authMdFirst) {
        const app = express();
        app.locals.config = config;
        if (authMdFirst) mountAuthMd(app);
        agentLayer.mount(app, { descriptor, render: renderNone });
        mount(app);
        return app;
    }
    async function withServer(app, fn) {
        const srv = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
        try { return await fn(`http://127.0.0.1:${srv.address().port}`); } finally { srv.close(); }
    }
    // Control: twin-first (the pre-fix index order) swallows /auth.md as a 404 twin.
    await withServer(buildApp(false), async (base) => {
        const res = await fetch(`${base}/auth.md`, { headers: { accept: 'text/markdown' } });
        assert.strictEqual(res.status, 404, 'control: agent-layer first 404s /auth.md (the reviewed bug)');
    });
    // Production order: explicit route first.
    await withServer(buildApp(true), async (base) => {
        for (const accept of ['text/markdown', 'text/html', '*/*']) {
            const res = await fetch(`${base}/auth.md`, { headers: { accept } });
            assert.strictEqual(res.status, 200, `/auth.md serves with Accept ${accept}`);
            assert.match(res.headers.get('content-type') || '', /text\/markdown/, 'Markdown content type');
            assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=3600', 'discovery cache header');
            assert.strictEqual(await res.text(), md, 'served bytes are the generated document');
        }
        const head = await fetch(`${base}/auth.md`, { method: 'HEAD' });
        assert.strictEqual(head.status, 200, 'HEAD /auth.md serves');
        assert.strictEqual(await head.text(), '', 'HEAD has no body');
        for (const route of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
            const res = await fetch(base + route);
            assert.strictEqual(res.status, 200, `${route} still serves`);
            assert.strictEqual((await res.json()).issuer, doc.issuer, `${route} answers the discovery document`);
        }
    });
    // The real index.js order, pinned against regression.
    const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    const authMdAt = indexSrc.indexOf('mountAuthMd(app)');
    const agentLayerAt = indexSrc.indexOf("agent-layer').mount");
    assert.ok(authMdAt > -1 && agentLayerAt > -1 && authMdAt < agentLayerAt, 'index.js mounts /auth.md before the agent layer');
    console.log('auth-md http: production order serves /auth.md (GET/HEAD, every Accept, Markdown type, cache), twin-first control 404s, both discovery routes intact: passed');
})().catch((e) => { console.error(e); process.exit(1); });
