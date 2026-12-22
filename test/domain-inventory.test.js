'use strict';
// The local domain inventory (scripts/domain-inventory.js, plan card 80): a detached fixture of owned zones,
// manifests, doors and nginx files gives each host one role, and a false "live" claim, a redirect off the
// network, a borrowed certificate or a host claimed twice is listed as a problem. It reads files only.
//   node test/domain-inventory.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseVhosts, buildInventory, localInventory, ROLES } = require('../scripts/domain-inventory');

const CONF = `
# a comment with server { braces } is ignored
server { listen 80; server_name a.test www.a.test; location /.well-known/acme-challenge/ { root /var/www/certbot; } location / { return 301 https://a.test$request_uri; } }
server { listen 443 ssl; server_name www.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 301 https://a.test$request_uri; }
server { listen 443 ssl; server_name a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:4000; } }
server { listen 443 ssl; server_name old.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://b.test/old; }
server { listen 443 ssl; server_name live.b.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://a.test/; }
server { listen 443 ssl; server_name leak.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://elsewhere.example/; }
server { listen 80; server_name stray.example; return 301 https://$host$request_uri; }
`;
const vhosts = parseVhosts(CONF, 'fixture.conf');
assert.strictEqual(vhosts.length, 7, 'every server block, none from the comment');
assert.deepStrictEqual(vhosts[0], { file: 'fixture.conf', names: ['a.test', 'www.a.test'], port: 80, cert: null, redirect: 'https://a.test$request_uri' });
assert.strictEqual(vhosts[2].redirect, null, 'a block that proxies serves the host; it is not a redirect');
assert.strictEqual(vhosts[3].cert, 'a.test');

const manifests = [
    { id: 'site-a', status: 'stable', publicOrigin: 'https://a.test', domains: ['a.test', 'www.a.test'], exposure: { state: 'live' } },
    { id: 'site-b', status: 'alpha', publicOrigin: 'https://live.b.test', domains: ['live.b.test', { domain: 'b.test' }], exposure: { state: 'live' } },
    { id: 'quiet', status: 'alpha', publicOrigin: 'https://quiet.b.test', domains: ['quiet.b.test'], exposure: { state: 'internal' } },
    { id: 'gone', status: 'retired', domains: ['gone.b.test'], exposure: { state: 'retired' } },
    { id: 'twice', status: 'alpha', domains: ['b.test'], exposure: { state: 'live' } },
];
const inv = buildInventory({ zones: ['a.test', 'b.test', 'c.test'], manifests, doors: [{ id: 'door', host: 'door.b.test' }], vhosts });
const by = Object.fromEntries(inv.hosts.map((h) => [h.host, h]));
const role = (h) => by[h] && by[h].role;
assert.strictEqual(role('a.test'), 'canonical', 'its manifest says live and its own vhost serves it');
assert.strictEqual(by['a.test'].vhost, 'fixture.conf');
assert.strictEqual(by['a.test'].cert, 'a.test');
assert.strictEqual(role('www.a.test'), 'redirect', 'www answers a redirect to the apex');
assert.strictEqual(by['www.a.test'].target, 'https://a.test');
assert.strictEqual(role('old.a.test'), 'redirect');
assert.strictEqual(by['old.a.test'].target, 'https://b.test/old');
assert.strictEqual(role('quiet.b.test'), 'not-live', 'an internal service is never called canonical');
assert.strictEqual(by['quiet.b.test'].note, 'exposure internal');
assert.strictEqual(role('gone.b.test'), 'retired');
assert.strictEqual(role('door.b.test'), 'door');
assert.strictEqual(role('c.test'), 'unknown', 'an owned zone nothing here explains stays unknown, not active');
assert.match(by['quiet.b.test'].vhost, /quiet \(its own repo/, 'a host served elsewhere names that repo as its vhost owner');
for (const h of inv.hosts) assert.ok(ROLES.includes(h.role), `${h.host}: a known role`);

const has = (re) => inv.problems.some((p) => re.test(p));
assert.ok(has(/^live\.b\.test: manifest site-b calls it live, but fixture\.conf redirects it/), 'a false live claim is a problem');
assert.ok(has(/^live\.b\.test: fixture\.conf uses the certificate of a\.test/), 'a borrowed certificate is a problem');
assert.ok(has(/^leak\.a\.test: fixture\.conf redirects off the network/), 'a redirect to a host we do not own is a problem');
assert.ok(has(/^stray\.example: a vhost in fixture\.conf for a host outside the owned zones/));
assert.ok(has(/^b\.test: claimed by both site-b and twice/), 'two manifests on one host is a problem');
assert.ok(!has(/^(a|www\.a|old\.a)\.test:/), 'a clean apex, its www redirect and an on-network redirect are not problems');
assert.strictEqual(inv.problems.length, 5, inv.problems.join('\n'));

// This checkout: every owned zone is listed, nothing contradicts itself, and the reader never leaves the disk.
const { OWNED_ZONES } = require('../server/auth/sso-owned');
const real = localInventory();
assert.deepStrictEqual(real.problems, [], real.problems.join('\n'));
const realHosts = new Set(real.hosts.map((h) => h.host));
for (const z of OWNED_ZONES) assert.ok(realHosts.has(z), `${z} is in the inventory`);
assert.strictEqual(real.hosts.find((h) => h.host === 'openvibe.network').role, 'canonical');
assert.strictEqual(real.hosts.find((h) => h.host === 'realtime.openvibe.network').role, 'redirect', 'the closed Realtime host is a parked redirect');
const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'domain-inventory.js'), 'utf8');
assert.ok(!/require\(['"](?:node:)?(?:dns|net|http|https|tls|child_process)['"]\)|fetch\(/.test(src), 'no DNS, network or process access');

console.log('domain-inventory: ok');
