'use strict';
/**
 * auth.md (plan-agent-web item 07): the agent login instructions generated from the OIDC
 * discovery document. The generator is pure over the metadata oidc.js publishes, so every
 * endpoint, grant, scope and claim it names is one the discovery document answers — a stale
 * flow cannot survive a metadata change. The route is exercised through a fake app.
 */
const assert = require('assert');
const { buildAuthMd } = require('../server/auth/auth-md');
const { metadata, mount } = require('../server/auth/oidc');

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
