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
assert.deepStrictEqual(vhosts[0].certs, []);
assert.strictEqual(vhosts[0].redirect, 'https://a.test$request_uri', 'the acme-challenge root does not make a block a served site');
assert.strictEqual(vhosts[2].redirect, null, 'a block that proxies serves the host; it is not a redirect');
assert.deepStrictEqual(vhosts[3].certs, [{ path: '/etc/letsencrypt/live/a.test/fullchain.pem', lineage: 'a.test' }]);
assert.deepStrictEqual(vhosts.map((v) => v.line), [3, 4, 5, 6, 7, 8, 9], 'each block keeps the line it opens on');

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
assert.deepStrictEqual(by['a.test'].cert, { paths: ['/etc/letsencrypt/live/a.test/fullchain.pem'], lineages: ['a.test'],
    certificates: [{ path: '/etc/letsencrypt/live/a.test/fullchain.pem', lineage: 'a.test', coverage: 'unverified' }], coverage: 'unverified' });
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
    for (const k of ['owner', 'lifecycle', 'vhost', 'cert', 'target', 'redirects', 'listeners', 'note']) assert.ok(k in h, `${h.host}: has ${k}, even when this checkout says nothing`);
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
    assert.deepStrictEqual(r['both.a.test'].cert, { paths: ['/etc/letsencrypt/live/a.test/fullchain.pem'], lineages: ['a.test'],
        certificates: [{ path: '/etc/letsencrypt/live/a.test/fullchain.pem', lineage: 'a.test', coverage: 'unverified' }], coverage: 'unverified' }, 'a fitting directory is still unverified coverage');
    assert.deepStrictEqual(r['both.a.test'].vhost, { repo: 'OpenVibe.Network', files: ['listen.conf'], note: null });
}

// (5) Review point 1: an HTTP-only redirect never relabels a host its HTTPS block serves; each listener's answer is
// listed on its own; a relative, $scheme or scheme-relative target is resolved against the host it came from; a
// server-level return answers before any location, so those locations serve nothing.
{
    const conf = `
server { listen 80; listen [::]:80; server_name serve.a.test; return 301 https://www.a.test$request_uri; }
server { listen 443 ssl; server_name serve.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name rel.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; location /old/ { return 301 /new$request_uri; } location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name moved.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 301 /elsewhere; }
server { listen 443 ssl; server_name sch.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 301 $scheme://$host/x; }
server { listen 443 ssl; server_name proto.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 301 //b.test/x; }
server { listen 443 ssl; server_name shadow.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; return 302 https://b.test/; location / { proxy_pass http://127.0.0.1:1; } }
`;
    const ms = [{ id: 'serve', status: 'stable', publicOrigin: 'https://serve.a.test', domains: ['serve.a.test'], exposure: { state: 'live', publicSite: 'service' } }];
    const five = buildInventory({ zones: ['a.test', 'b.test'], manifests: ms, vhosts: parseVhosts(conf, 'listener.conf') });
    const r = Object.fromEntries(five.hosts.map((h) => [h.host, h]));
    assert.strictEqual(r['serve.a.test'].role, 'canonical', 'its HTTPS listener serves it; the HTTP-only redirect does not relabel it');
    assert.strictEqual(r['serve.a.test'].target, null);
    assert.ok(!five.problems.some((p) => /^serve\.a\.test:/.test(p)), five.problems.join('\n'));
    assert.deepStrictEqual(r['serve.a.test'].listeners.map((l) => [l.scheme, l.listen, l.outcome, l.target]), [
        ['http', ['ipv4 *:80', 'ipv6 [::]:80'], 'redirects', 'https://www.a.test$request_uri'],
        ['https', ['ipv4 *:443 ssl'], 'serves', null],
    ], 'each listener keeps its own answer');
    assert.deepStrictEqual(r['serve.a.test'].redirects.map((d) => [d.scheme, d.route, d.to]), [['http', '*', 'www.a.test']]);
    assert.deepStrictEqual(r['rel.a.test'].redirects.map((d) => [d.route, d.target, d.to, d.relative]), [['/old/', '/new$request_uri', 'rel.a.test', true]], 'a relative target stays on its host');
    assert.strictEqual(r['rel.a.test'].role, 'unknown');
    assert.strictEqual(r['moved.a.test'].role, 'unknown', 'a whole-host redirect to a path on the same host is not a redirect elsewhere');
    assert.deepStrictEqual(r['moved.a.test'].listeners.map((l) => l.outcome), ['same-host']);
    assert.deepStrictEqual(r['sch.a.test'].redirects.map((d) => [d.target, d.to]), [['https://sch.a.test/x', 'sch.a.test']], '$scheme and $host are filled in');
    assert.strictEqual(r['proto.a.test'].role, 'redirect');
    assert.deepStrictEqual(r['proto.a.test'].redirects.map((d) => d.to), ['b.test'], 'a scheme-relative target lands on its own host');
    assert.strictEqual(r['shadow.a.test'].role, 'redirect', 'a server-level return answers before its locations');
    assert.strictEqual(r['shadow.a.test'].target, 'https://b.test/');
    assert.deepStrictEqual(five.problems, [], five.problems.join('\n'));
}

// (6) Review point 2: two blocks for one name, one on nginx's implicit *:80 and one on an explicit `listen 80`, keep
// both identities in any order, and their different redirects pick no target: it is a problem, both listed.
{
    const conf = `
server { server_name syn.a.test; return 301 https://a.test/one; }
server { listen 80; server_name syn.a.test; return 301 https://b.test/two; }
`;
    const blocks = parseVhosts(conf, 'syn.conf');
    assert.deepStrictEqual(blocks[0].listens, [{ family: 'ipv4', address: '*', port: 80, ssl: false, synthetic: true }]);
    const forward = buildInventory({ zones: ['a.test', 'b.test'], manifests: [], vhosts: blocks });
    const backward = buildInventory({ zones: ['a.test', 'b.test'], manifests: [], vhosts: [...blocks].reverse() });
    assert.deepStrictEqual(backward, forward, 'the order of the blocks changes nothing');
    const r = forward.hosts.find((h) => h.host === 'syn.a.test');
    assert.strictEqual(r.target, null, 'no target is picked between disagreeing listeners');
    assert.strictEqual(r.role, 'unknown');
    assert.deepStrictEqual(r.listeners.map((l) => [l.line, l.listen, l.target]), [
        [2, ['ipv4 *:80 (default)'], 'https://a.test/one'],
        [3, ['ipv4 *:80'], 'https://b.test/two'],
    ], 'both listeners and both targets are listed');
    assert.deepStrictEqual(r.via, ['syn.conf:2 ipv4 *:80 (default)', 'syn.conf:3 ipv4 *:80']);
    assert.deepStrictEqual(forward.problems, ['syn.a.test: its http listeners answer differently: syn.conf:2 [ipv4 *:80 (default)] redirects https://a.test/one; syn.conf:3 [ipv4 *:80] redirects https://b.test/two']);
}

// (7) Review point 3: every ssl_certificate a block declares is listed (an RSA and an ECDSA pair are two), and a
// certificate whose names this checkout cannot read, or a TLS block with none, has coverage 'unknown'.
{
    const conf = `
server { listen 443 ssl; server_name dual.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; ssl_certificate_key /k1; ssl_certificate /etc/letsencrypt/live/dual.a.test/fullchain.pem; ssl_certificate_key /k2; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name pair.a.test; ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem; ssl_certificate /etc/letsencrypt/live/b.test/fullchain.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name own.a.test; ssl_certificate /etc/ssl/own.pem; location / { proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name none.a.test; location / { proxy_pass http://127.0.0.1:1; } }
`;
    const blocks = parseVhosts(conf, 'certs.conf');
    assert.deepStrictEqual(blocks[0].certs.map((c) => c.lineage), ['a.test', 'dual.a.test'], 'both declarations, not the key lines');
    const seven = buildInventory({ zones: ['a.test', 'b.test'], manifests: [], vhosts: blocks });
    const r = Object.fromEntries(seven.hosts.map((h) => [h.host, h]));
    assert.deepStrictEqual(r['dual.a.test'].cert.paths, ['/etc/letsencrypt/live/a.test/fullchain.pem', '/etc/letsencrypt/live/dual.a.test/fullchain.pem']);
    assert.strictEqual(r['dual.a.test'].cert.coverage, 'unverified');
    assert.deepStrictEqual(r['pair.a.test'].cert.certificates.map((c) => [c.lineage, c.coverage]), [['a.test', 'unverified'], ['b.test', 'unknown']]);
    assert.strictEqual(r['pair.a.test'].cert.coverage, 'unknown', 'one certificate of another name makes the host unknown');
    assert.deepStrictEqual(r['own.a.test'].cert, { paths: ['/etc/ssl/own.pem'], lineages: [], certificates: [{ path: '/etc/ssl/own.pem', lineage: null, coverage: 'unknown' }], coverage: 'unknown' });
    assert.deepStrictEqual(r['none.a.test'].cert, { paths: [], lineages: [], certificates: [{ path: null, lineage: null, coverage: 'unknown' }], coverage: 'unknown' });
    assert.deepStrictEqual(seven.problems, [
        'none.a.test: certs.conf uses the certificate of nothing, not its own name',
        'own.a.test: certs.conf uses the certificate of /etc/ssl/own.pem, not its own name',
        'pair.a.test: certs.conf uses the certificate of b.test, not its own name',
    ], 'the second declaration is checked as well');
}

// (8) Independent completeness/accuracy check: the file is read the way nginx reads it, so every redirect nginx
// can answer is seen (a code-less return, a rewrite, an `if`, a location whose quoted regex holds braces), every
// server_name and wildcard is checked, a server root does not hide a whole-host redirect, a variable in the host
// is not trusted, and a correct file (a server-level 404, certbot's -0001 lineage, a domain listed twice) is clean.
{
    const C = 'ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem;';
    const P = 'location / { proxy_pass http://127.0.0.1:1; }';
    const conf = `
server { listen 443 ssl; server_name p1.a.test; ${C} return https://stray.example/; }
server { listen 443 ssl; server_name p2.a.test; ${C} rewrite ^ https://stray.example/ permanent; }
server { listen 443 ssl; server_name p3.a.test; ${C} if ($request_method = POST) { return 307 https://stray.example/; } ${P} }
server { listen 443 ssl; server_name p4.a.test; server_name extra.example; ${C} ${P} }
server { listen 443 ssl; server_name *.stray.example www.a.*; ${C} ${P} }
server { listen 443 ssl; server_name p6.a.test; ${C} add_header X-Note "a # is not a comment here {"; location ~ "^/[a-z]{8}\\.txt$" { return 301 https://stray.example/; } ${P} }
server { listen 443 ssl; server_name a.test; ${C} root /var/www/html; location /.well-known/acme-challenge/ { } location / { return 301 https://b.a.test$request_uri; } }
server { listen 443 ssl; server_name p8.a.test; ${C} location = / { return 302 https://a.test$arg_to; } location / { return 302 $arg_next; } }
server { listen 443 ssl; server_name p9.a.test; ${C} return 404; location / { return 301 https://stray.example/; } }
server { listen 443 ssl; server_name p10.a.test; ssl_certificate /etc/letsencrypt/live/p10.a.test-0001/fullchain.pem; ${P} }
server { listen 443 ssl; server_name first.a.test p12.a.test; ${C} return 301 https://$server_name$request_uri; }
server { listen 443 ssl; server_name nest.a.test; ${C} location /a/ { location /a/b/ { return 301 https://stray.example/; } proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name part.a.test; ${C} rewrite ^/old/(.*)$ https://a.test/new/$1 permanent; ${P} }
`;
    const ms = [
        { id: 'site-a', status: 'stable', publicOrigin: 'https://a.test', domains: ['a.test'], exposure: { state: 'live', publicSite: 'service' } },
        { id: 'p12', status: 'alpha', publicOrigin: 'https://p12.a.test', domains: ['p12.a.test'], exposure: { state: 'live', publicSite: 'service' } },
        { id: 'dup', status: 'alpha', publicOrigin: 'https://d.a.test', domains: ['d.a.test', 'd.a.test'], exposure: { state: 'live', publicSite: 'service' } },
    ];
    const blocks = parseVhosts(conf, 'nginx.conf');
    assert.strictEqual(blocks.length, 13, 'every server block, none lost to a quoted brace');
    assert.deepStrictEqual(blocks[3].names, ['p4.a.test', 'extra.example'], 'every server_name directive counts');
    assert.deepStrictEqual(blocks[5].redirects.map((d) => d.route), ['~ ^/[a-z]{8}\\.txt$'], 'a quoted regex keeps its braces and its body');
    assert.deepStrictEqual(blocks[0].redirects.map((d) => [d.route, d.code, d.target]), [['*', 302, 'https://stray.example/']], 'return URL is a 302');
    assert.deepStrictEqual(blocks[1].redirects.map((d) => [d.route, d.code, d.conditional]), [['*', 301, false]], 'a catch-all rewrite permanent is a 301 for the whole host');
    assert.deepStrictEqual(blocks[2].redirects.map((d) => [d.route, d.conditional]), [['if ($request_method = POST)', true]]);
    assert.strictEqual(blocks[6].served, false, 'a server root behind a catch-all redirect serves nothing');
    assert.strictEqual(blocks[6].redirect, 'https://b.a.test$request_uri');
    assert.deepStrictEqual(blocks[8].redirects.map((d) => d.inert), [true], 'a server-level 404 answers first');
    const eight = buildInventory({ zones: ['a.test'], manifests: ms, vhosts: blocks });
    const r = Object.fromEntries(eight.hosts.map((h) => [h.host, h]));
    assert.strictEqual(r['a.test'].role, 'redirect', 'a canonical host whose HTTPS block redirects everything is not shown as canonical');
    assert.strictEqual(r['p12.a.test'].role, 'redirect', '$server_name is the block\'s first name');
    assert.deepStrictEqual(r['p12.a.test'].redirects.map((d) => d.to), ['first.a.test']);
    assert.ok(r['extra.example'], 'a second server_name is a row of its own');
    assert.strictEqual(r['d.a.test'].role, 'canonical', 'a domain listed twice by one manifest is one claim');
    assert.strictEqual(r['part.a.test'].role, 'unknown', 'a rewrite of some paths is not a whole-host redirect');
    assert.deepStrictEqual(r['part.a.test'].redirects.map((d) => [d.route, d.to, d.conditional]), [['rewrite ^/old/(.*)$', 'a.test', true]]);
    assert.deepStrictEqual(eight.problems, [
        '*.stray.example: a vhost in nginx.conf for a host outside the owned zones',
        'a.test: manifest site-a calls it live, but nginx.conf redirects it to b.a.test',
        'extra.example: a vhost in nginx.conf for a host outside the owned zones',
        'extra.example: nginx.conf uses the certificate of a.test, not its own name',
        'nest.a.test: nginx.conf redirects /a/b/ off the network to https://stray.example/',
        'p1.a.test: nginx.conf redirects off the network to https://stray.example/',
        'p12.a.test: manifest p12 calls it live, but nginx.conf redirects it to first.a.test',
        'p2.a.test: nginx.conf redirects off the network to https://stray.example/',
        'p3.a.test: nginx.conf redirects if ($request_method = POST) off the network to https://stray.example/',
        'p6.a.test: nginx.conf redirects ~ ^/[a-z]{8}\\.txt$ off the network to https://stray.example/',
        'p8.a.test: nginx.conf redirects / to $arg_next, a host this checkout cannot read',
        'p8.a.test: nginx.conf redirects = / to https://a.test$arg_to, a host this checkout cannot read',
        'www.a.*: a vhost in nginx.conf for a host outside the owned zones',
    ], 'no false problem for p9 (404 first), p10 (-0001) or d.a.test (listed twice)');
    const backward = buildInventory({ zones: ['a.test'], manifests: [...ms].reverse(), vhosts: [...blocks].reverse() });
    assert.deepStrictEqual(backward, eight, 'the same rows and problems in any order');
}

// (9) Open check (server code): redirects nginx answers that the reader still missed, so an off-network redirect
// exited 0: an error_page to a URL, a block named only by a wildcard, a regex or `_`, and a redirect inside the
// acme-challenge location. A regex location that matches every URI answers the whole host, and `${host}` is $host.
{
    const C = 'ssl_certificate /etc/letsencrypt/live/a.test/fullchain.pem;';
    const P = 'location / { proxy_pass http://127.0.0.1:1; }';
    const conf = `
server { listen 443 ssl; server_name e1.a.test; ${C} error_page 404 https://stray.example/; ${P} }
server { listen 443 ssl; server_name e2.a.test; ${C} location / { error_page 500 502 =301 https://stray.example/oops; proxy_pass http://127.0.0.1:1; } }
server { listen 443 ssl; server_name e3.a.test; ${C} error_page 404 /404.html; error_page 500 @fallback; ${P} }
server { listen 443 ssl; server_name *.w.a.test; ${C} return 301 https://stray.example$request_uri; }
server { listen 443 ssl; server_name ~^(?<s>.+)\\.r\\.a\\.test$; ${C} return 301 https://stray.example/; }
server { listen 443 ssl default_server; server_name _; ${C} return 302 https://stray.example/; }
server { listen 80 default_server; server_name _; return 301 https://$host$request_uri; }
server { listen 443 ssl; server_name *.ok.a.test; ${C} return 301 https://\${host}\${request_uri}; }
server { listen 443 ssl; server_name *.far.example; ${C} return 301 https://stray.example/; }
server { listen 443 ssl; server_name acme.a.test; ${C} location /.well-known/acme-challenge/ { return 301 https://stray.example/; } ${P} }
server { listen 443 ssl; server_name a.test; ${C} location ~ ^/ { return 301 https://b.a.test$request_uri; } }
server { listen 80; server_name brace.a.test; return 301 https://\${host}\${request_uri}; }
server { listen 443 ssl; server_name brace.a.test; ${C} ${P} }
`;
    const ms = [{ id: 'site-a', status: 'stable', publicOrigin: 'https://a.test', domains: ['a.test'], exposure: { state: 'live', publicSite: 'service' } }];
    const blocks = parseVhosts(conf, 'n.conf');
    assert.deepStrictEqual(blocks[1].redirects.map((d) => [d.route, d.code, d.conditional]), [['/ error_page 500 502', 301, true]], 'error_page =301 URL is a conditional 301');
    assert.deepStrictEqual(blocks[0].redirects.map((d) => [d.route, d.code]), [['error_page 404', 302]], 'error_page URL is a 302');
    assert.deepStrictEqual(blocks[2].redirects, [], 'an error_page to a path or a named location is internal');
    assert.strictEqual(blocks[0].served, true, 'an error page does not make a served host a redirect');
    assert.strictEqual(blocks[10].redirect, 'https://b.a.test$request_uri', 'a regex location that matches every URI is the whole-host answer');
    const nine = buildInventory({ zones: ['a.test'], manifests: ms, vhosts: blocks });
    const r = Object.fromEntries(nine.hosts.map((h) => [h.host, h]));
    assert.strictEqual(r['a.test'].role, 'redirect', 'a live host behind `location ~ ^/ { return 301 … }` is not canonical');
    assert.strictEqual(r['acme.a.test'].role, 'unknown', 'the acme-challenge location still never makes a host a redirect');
    assert.strictEqual(r['brace.a.test'].listeners.find((l) => l.scheme === 'http').outcome, 'same-host', '${host} is $host');
    assert.deepStrictEqual(nine.problems, [
        '*.far.example: a vhost in n.conf for a host outside the owned zones',
        '*.w.a.test: n.conf redirects off the network to https://stray.example$request_uri',
        '_: n.conf redirects off the network to https://stray.example/',
        'a.test: manifest site-a calls it live, but n.conf redirects it to b.a.test',
        'acme.a.test: n.conf redirects /.well-known/acme-challenge/ off the network to https://stray.example/',
        'e1.a.test: n.conf redirects error_page 404 off the network to https://stray.example/',
        'e2.a.test: n.conf redirects / error_page 500 502 off the network to https://stray.example/oops',
        '~^(?<s>.+)\\.r\\.a\\.test$: n.conf redirects off the network to https://stray.example/',
    ], 'no false problem for ${host}, a wildcard or `_` that keeps the asked-for host, or an internal error page');
    const backward = buildInventory({ zones: ['a.test'], manifests: ms, vhosts: [...blocks].reverse() });
    assert.deepStrictEqual(backward, nine, 'the same rows and problems in any order');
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

// The command itself: its whole --json output reaches a pipe (process.exit() used to cut it at 64 KiB, so
// `--json | jq` read broken JSON), and it exits 0 on this checkout.
{
    const { spawnSync } = require('child_process');
    const script = path.join(__dirname, '..', 'scripts', 'domain-inventory.js');
    const piped = spawnSync('/bin/sh', ['-c', '"$0" "$1" --json | cat', process.execPath, script], { encoding: 'utf8', maxBuffer: 1 << 26 });
    assert.strictEqual(piped.status, 0, piped.stderr);
    assert.deepStrictEqual(JSON.parse(piped.stdout), JSON.parse(JSON.stringify(real)), 'the whole inventory comes through a pipe');
    assert.ok(piped.stdout.length > 65536, 'the output is larger than one pipe buffer, so this checks the cut');
    assert.strictEqual(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 0, 'no problem, exit 0');
}

console.log('domain-inventory: ok');
