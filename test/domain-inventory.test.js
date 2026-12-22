'use strict';
// The local domain inventory (scripts/domain-inventory.js, plan card 80): a detached fixture of owned zones,
// manifests, doors and nginx files gives each host one role, and a false "live" claim, a redirect off the
// network, a borrowed certificate or a host claimed twice is listed as a problem. It reads files only.
//   node test/domain-inventory.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseListen, parseVhosts, buildInventory, localInventory, ROLES } = require('../scripts/domain-inventory');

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
assert.deepStrictEqual(vhosts[0].names, ['a.test', 'www.a.test']);
assert.deepStrictEqual(vhosts[0].ports, [80]);
assert.strictEqual(vhosts[0].tls, false);
assert.strictEqual(vhosts[0].cert, null);
assert.strictEqual(vhosts[0].redirect, 'https://a.test$request_uri', 'the acme-challenge root does not make a block a served site');
assert.strictEqual(vhosts[2].redirect, null, 'a block that proxies serves the host; it is not a redirect');
assert.deepStrictEqual(vhosts[3].cert, { path: '/etc/letsencrypt/live/a.test/fullchain.pem', lineage: 'a.test' });

const manifests = [
    { id: 'site-a', status: 'stable', publicOrigin: 'https://a.test', domains: ['a.test', 'www.a.test'], exposure: { state: 'live', publicSite: 'service' } },
    { id: 'site-b', status: 'alpha', publicOrigin: 'https://live.b.test', domains: ['live.b.test', { domain: 'b.test' }], exposure: { state: 'live', publicSite: 'service' } },
    { id: 'quiet', status: 'alpha', publicOrigin: 'https://quiet.b.test', domains: ['quiet.b.test'], exposure: { state: 'internal' } },
    { id: 'gone', status: 'retired', domains: ['gone.b.test'], exposure: { state: 'retired' } },
    { id: 'twice', status: 'alpha', domains: ['b.test'], exposure: { state: 'live', publicSite: 'service' } },
];
const inv = buildInventory({ zones: ['a.test', 'b.test', 'c.test'], manifests, doors: [{ id: 'door', host: 'door.b.test' }], vhosts });
const by = Object.fromEntries(inv.hosts.map((h) => [h.host, h]));
const role = (h) => by[h] && by[h].role;
assert.strictEqual(role('a.test'), 'canonical', 'its manifest says live with a public site, and its own vhost serves it');
assert.deepStrictEqual(by['a.test'].vhost, { repo: 'OpenVibe.Network', files: ['fixture.conf'], note: null });
assert.deepStrictEqual(by['a.test'].cert, { paths: ['/etc/letsencrypt/live/a.test/fullchain.pem'], lineages: ['a.test'], coverage: 'unverified' });
assert.strictEqual(role('www.a.test'), 'redirect', 'www answers a redirect to the apex');
assert.strictEqual(by['www.a.test'].target, 'https://a.test$request_uri', 'the target keeps that the path is carried over');
assert.strictEqual(role('old.a.test'), 'redirect');
assert.strictEqual(by['old.a.test'].target, 'https://b.test/old');
assert.strictEqual(role('quiet.b.test'), 'not-live', 'an internal service is never called canonical');
assert.strictEqual(by['quiet.b.test'].note, 'exposure internal');
assert.strictEqual(role('gone.b.test'), 'retired');
assert.strictEqual(role('door.b.test'), 'door');
assert.strictEqual(role('c.test'), 'unknown', 'an owned zone nothing here explains stays unknown, not active');
assert.deepStrictEqual(by['quiet.b.test'].vhost, { repo: 'quiet', files: [], note: 'its own repository, not this checkout' }, 'a host served elsewhere names that repo as its vhost owner');
for (const h of inv.hosts) {
    assert.ok(ROLES.includes(h.role), `${h.host}: a known role`);
    for (const k of ['owner', 'lifecycle', 'vhost', 'cert', 'target', 'redirects', 'note']) assert.ok(k in h, `${h.host}: has ${k}, even when this checkout says nothing`);
}

const has = (re) => inv.problems.some((p) => re.test(p));
assert.ok(has(/^live\.b\.test: manifest site-b calls it live, but fixture\.conf redirects it/), 'a false live claim is a problem');
assert.strictEqual(role('live.b.test'), 'redirect', 'a host its vhost redirects is not shown as canonical');
assert.ok(has(/^live\.b\.test: fixture\.conf uses the certificate of a\.test/), 'a borrowed certificate is a problem');
assert.ok(has(/^leak\.a\.test: fixture\.conf redirects off the network/), 'a redirect to a host we do not own is a problem');
assert.ok(has(/^stray\.example: a vhost in fixture\.conf for a host outside the owned zones/));
assert.ok(has(/^b\.test: claimed by both site-b and twice/), 'two manifests on one host is a problem');
assert.ok(!has(/^(a|www\.a|old\.a)\.test:/), 'a clean apex, its www redirect and an on-network redirect are not problems');
assert.strictEqual(inv.problems.length, 5, inv.problems.join('\n'));

// (1) A live state alone is not proof: a placeholder, or a live manifest without a declared public site, is never
// called canonical or alias.
{
    const ms = [
        { id: 'placeholder-live', status: 'alpha', publicOrigin: 'https://p.test', domains: ['p.test', 'www.p.test'], exposure: { state: 'live' } },
        { id: 'redirect-site', status: 'alpha', publicOrigin: 'https://r.test', domains: ['r.test'], exposure: { state: 'live', publicSite: 'redirect' } },
        { id: 'planned', status: 'alpha', publicOrigin: 'https://planned.test', domains: ['planned.test'], exposure: { state: 'placeholder', publicSite: 'placeholder' } },
        { id: 'real', status: 'stable', publicOrigin: 'https://s.test', domains: ['s.test'], exposure: { state: 'live', publicSite: 'service' } },
    ];
    const one = buildInventory({ zones: ['p.test', 'r.test', 'planned.test', 's.test'], manifests: ms });
    const r = Object.fromEntries(one.hosts.map((h) => [h.host, h]));
    assert.strictEqual(r['p.test'].role, 'unknown', 'live without a declared public site is not canonical');
    assert.match(r['p.test'].note, /no public site is declared/);
    assert.strictEqual(r['www.p.test'].role, 'unknown', 'nor an alias');
    assert.strictEqual(r['r.test'].role, 'unknown', 'a public site that is not the service is not canonical');
    assert.strictEqual(r['planned.test'].role, 'not-live');
    assert.strictEqual(r['planned.test'].lifecycle.label, 'placeholder (planned)');
    assert.strictEqual(r['s.test'].role, 'canonical');
}

// (2) Every route's redirect target and the manifest's lifecycle stay on the row, whatever role the host ends with.
{
    const conf = `
server { listen 443 ssl; server_name api.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem;
    location = / { return 301 https://b.test/; }
    location / { return 301 https://a.test$request_uri; } }
server { listen 443 ssl; server_name gone.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://a.test/gone; }
server { listen 443 ssl; server_name half.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem;
    location /app/ { proxy_pass http://127.0.0.1:4000; }
    location / { return 301 https://a.test$request_uri; } }
`;
    const ms = [
        { id: 'apis', status: 'beta', publicOrigin: 'https://a.test', domains: ['api.a.test'], exposure: { state: 'live', publicSite: 'service' } },
        { id: 'old', status: 'retired', domains: ['gone.a.test'], exposure: { state: 'retired', publicSite: 'service' } },
    ];
    const two = buildInventory({ zones: ['a.test', 'b.test'], manifests: ms, vhosts: parseVhosts(conf, 'routes.conf') });
    const r = Object.fromEntries(two.hosts.map((h) => [h.host, h]));
    assert.strictEqual(r['api.a.test'].role, 'redirect');
    assert.strictEqual(r['api.a.test'].target, 'https://a.test$request_uri', 'the catch-all route is the host target');
    assert.deepStrictEqual(r['api.a.test'].redirects.map((d) => [d.route, d.code, d.target]),
        [['/', 301, 'https://a.test$request_uri'], ['= /', 301, 'https://b.test/']], 'the front page keeps its own target');
    assert.deepStrictEqual(r['api.a.test'].lifecycle, { status: 'beta', exposure: 'live', label: 'live (public)', publicSite: 'service' }, 'a redirected alias keeps its lifecycle');
    assert.strictEqual(r['gone.a.test'].role, 'retired', 'a retired host stays retired');
    assert.strictEqual(r['gone.a.test'].target, 'https://a.test/gone', 'and its redirect target is still listed');
    assert.strictEqual(r['gone.a.test'].lifecycle.label, 'retired');
    assert.strictEqual(r['half.a.test'].role, 'unknown', 'a host that serves some paths is not a whole-host redirect');
    assert.deepStrictEqual(r['half.a.test'].redirects.map((d) => d.route), ['/'], 'its remaining redirect route is listed');
    assert.deepStrictEqual(two.problems, [], two.problems.join('\n'));
}

// (3) Ownership is fixed before any vhost is read: a host that only a vhost names does not become owned, so a
// redirect to it is off the network in every order of the files and blocks.
{
    const conf = `
server { listen 80; server_name stray.example; return 301 https://$host$request_uri; }
server { listen 443 ssl; server_name hop.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://stray.example/; }
server { listen 443 ssl; server_name a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 80; server_name a.test; return 301 https://a.test$request_uri; }
`;
    const ms = [{ id: 'site-a', status: 'stable', publicOrigin: 'https://a.test', domains: ['a.test'], exposure: { state: 'live', publicSite: 'service' } },
        { id: 'site-z', status: 'alpha', publicOrigin: 'https://z.a.test', domains: ['z.a.test'], exposure: { state: 'live', publicSite: 'service' } }];
    const blocks = parseVhosts(conf, 'order.conf');
    const forward = buildInventory({ zones: ['a.test'], manifests: ms, vhosts: blocks });
    const backward = buildInventory({ zones: ['a.test'], manifests: [...ms].reverse(), vhosts: [...blocks].reverse() });
    assert.ok(forward.problems.some((p) => /^hop\.a\.test: order\.conf redirects off the network to https:\/\/stray\.example\//.test(p)), forward.problems.join('\n'));
    assert.deepStrictEqual(backward, forward, 'the same rows and problems in any order');
    assert.strictEqual(forward.hosts.find((h) => h.host === 'a.test').role, 'canonical');
}

// (4) IPv4 and IPv6 listeners parse the same way, a TLS block on IPv6 alone is still checked, and a certificate
// directory is a name, never proof that it covers a host.
{
    assert.deepStrictEqual(parseListen('443 ssl'), { family: 'ipv4', address: '*', port: 443, ssl: true });
    assert.deepStrictEqual(parseListen('[::]:443 ssl'), { family: 'ipv6', address: '::', port: 443, ssl: true });
    assert.deepStrictEqual(parseListen('127.0.0.1:8443 ssl'), { family: 'ipv4', address: '127.0.0.1', port: 8443, ssl: true });
    assert.deepStrictEqual(parseListen('[::1]:80'), { family: 'ipv6', address: '::1', port: 80, ssl: false });
    assert.deepStrictEqual(parseListen('[::]'), { family: 'ipv6', address: '::', port: 80, ssl: false });
    const conf = `
server { listen [::]:443 ssl; server_name six.a.test; ssl_certificate /etc/letsencrypt/live/b.test/fullchain.pem; location / { proxy_pass http://[::1]:1; } }
server { listen 127.0.0.1:443 ssl; listen [::1]:443 ssl; server_name both.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name deep.x.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name own.a.test; ssl_certificate /etc/ssl/own.pem; location / { proxy_pass http://127.0.0.1:1; } }
`;
    const blocks = parseVhosts(conf, 'listen.conf');
    assert.deepStrictEqual(blocks.map((b) => [b.ports, b.tls]), [[[443], true], [[443], true], [[443], true], [[443], true]], 'an IPv6-only TLS listener is a TLS block');
    assert.deepStrictEqual(blocks[1].listens.map((l) => l.family), ['ipv4', 'ipv6']);
    const four = buildInventory({ zones: ['a.test', 'b.test'], manifests: [], vhosts: blocks });
    const r = Object.fromEntries(four.hosts.map((h) => [h.host, h]));
    assert.ok(four.problems.some((p) => /^six\.a\.test: listen\.conf uses the certificate of b\.test/.test(p)), 'an IPv6 TLS block with a borrowed certificate is a problem');
    assert.ok(four.problems.some((p) => /^deep\.x\.a\.test: listen\.conf uses the certificate of a\.test/.test(p)), 'a parent two labels up is not the name\'s certificate');
    assert.ok(four.problems.some((p) => /^own\.a\.test: listen\.conf uses the certificate of \/etc\/ssl\/own\.pem/.test(p)), 'a certificate this checkout cannot name is not assumed to fit');
    assert.ok(!four.problems.some((p) => /^both\.a\.test:/.test(p)), four.problems.join('\n'));
    assert.deepStrictEqual(r['both.a.test'].cert, { paths: ['/etc/letsencrypt/live/a.test/fullchain.pem'], lineages: ['a.test'], coverage: 'unverified' }, 'a fitting directory is still unverified coverage');
    assert.deepStrictEqual(r['both.a.test'].vhost, { repo: 'OpenVibe.Network', files: ['listen.conf'], note: null });
}

// This checkout: every owned zone is listed, nothing contradicts itself, and the reader never leaves the disk.
const { OWNED_ZONES } = require('../server/auth/sso-owned');
const real = localInventory();
assert.deepStrictEqual(real.problems, [], real.problems.join('\n'));
const realBy = Object.fromEntries(real.hosts.map((h) => [h.host, h]));
for (const z of OWNED_ZONES) assert.ok(realBy[z], `${z} is in the inventory`);
assert.strictEqual(realBy['openvibe.network'].role, 'canonical');
assert.strictEqual(realBy['openvibe.network'].cert.coverage, 'unverified');
assert.strictEqual(realBy['realtime.openvibe.network'].role, 'redirect', 'the closed Realtime host is a parked redirect');
assert.deepStrictEqual(realBy['api.openvibe.network'].redirects.filter((d) => d.route === '= /').map((d) => d.target), ['https://openvibe.services/'], 'api.\'s front page goes to the developer console');
const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'domain-inventory.js'), 'utf8');
assert.ok(!/require\(['"](?:node:)?(?:dns|net|http|https|tls|child_process)['"]\)|fetch\(/.test(src), 'no DNS, network or process access');

console.log('domain-inventory: ok');
