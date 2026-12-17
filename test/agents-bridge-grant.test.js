/**
 * The agent task bridge's Network side (12-17, M15, agent plan section 19): the dot's scoped public
 * client and the two events.agents.* grants. Grants seed only once the pinned contracts know the
 * capabilities (the conditional DEFAULT_GRANTS pattern), so before that pin round the rows are
 * absent by design and the bridge's service-token mode stays inert (its OAuth mode does not need them).
 * The dot client itself is seeded by database.js (public, PKCE, agents.tasks only, no session token):
 * its scoped token is the private-issuer kind Events' bridge verifies.
 *
 *   node test/agents-bridge-grant.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const contracts = require('openvibe-contracts');
const principals = require('../server/identity/principals');
const oidc = require('../server/auth/oidc');

const expectRows = (cap, rows) => {
    const known = contracts.capabilities.get(cap);
    const got = principals.DEFAULT_GRANTS.filter((g) => g[1] === cap);
    if (known) assert.deepStrictEqual(got, rows, `${cap} seeded exactly`);
    else assert.deepStrictEqual(got, [], `before the contracts pin knows ${cap}, no grant seeds`);
};
expectRows('events.agents.work', [['dot', 'events.agents.work', 'openvibe.events', []]]);
expectRows('events.agents.enqueue', [['network', 'events.agents.enqueue', 'openvibe.events', []]]);

const meta = oidc.metadata({ jwt: { issuer: 'https://openvibe.network' }, baseUrl: 'https://openvibe.network' });
assert.ok(meta.scopes_supported.includes('agents.tasks'), 'discovery advertises agents.tasks');

const seed = fs.readFileSync(path.join(__dirname, '..', 'server/db/database.js'), 'utf8');
assert.ok(/client_id: 'dot', name: "Owner's ChatGPT dot", public: true,\s*\n\s*allowed_scopes: 'agents\.tasks', access_token_ttl_s: 3600/.test(seed),
    'database.js seeds the dot as a scoped public client (no secret, no session token)');

console.log('agents bridge grant: ok');
