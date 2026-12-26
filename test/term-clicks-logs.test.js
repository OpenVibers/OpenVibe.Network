'use strict';
// The term click beacon leaves no log line (review of 420b8c26, point 2). POST /api/v1/terms/<id>/click stores
// nothing about who clicked (server/terms/index.js), but the supplied nginx vhosts logged every /api/ request with the
// client address and the URI, and the URI names the term: so an installation using them kept which address clicked
// which term, refused attempts included. This picks the location nginx would serve each click URI from, by nginx's
// own order (exact, then the longest prefix unless it is ^~, then the first regex that matches, then that prefix),
// in every HTTPS block that logs and can receive the URI, and requires it to keep no access log and, where it talks
// to the app, no error log (limit rejections and upstream errors are logged with the client and the request line).
// Every other API path keeps its log.
// Review of a34845c9, point 3: the redirect servers logged it too. The port-80 block and the legacy my.openvibe.network
// block answered with a server-level return, which runs before any location is chosen, so with nginx's default access
// log a beacon sent there recorded the address and the term before the redirect. So every server block in every
// supplied vhost file, redirect or not, is held to the same rule: a click URI is either in a server that logs nothing,
// or answered from a location that keeps no access log, never by a server-level return.
// Review of 33f98daa, point 3: a redirect location kept the inherited error log, and nginx refuses a request before the
// return runs (a body over client_max_body_size gets a 413) with an error line naming the client and the URI. So every
// location a click URI reaches keeps no error log, redirects included, and so does a server that logs no access but
// answers from locations (a 413 there is logged the same way). Point 4: the beacon's own location dropped /api/'s
// refusal, so a page over the shared limit got nginx's bare 503; it answers with the same readable 429 from a named
// location that logs nothing.
//   node test/term-clicks-logs.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const NGINX = path.join(__dirname, '..', 'deploy', 'nginx');

/** The top-level server { } blocks of a vhost file. */
function servers(text) {
    const out = [];
    const re = /^server \{$/gm;
    let m;
    while ((m = re.exec(text))) {
        let depth = 0;
        for (let i = m.index; i < text.length; i++) {
            if (text[i] === '{') depth++;
            else if (text[i] === '}' && --depth === 0) { out.push(text.slice(m.index, i + 1)); break; }
        }
    }
    return out;
}

/** The locations directly inside a server block: { mod, pattern, body }, in file order. */
function locations(server) {
    const out = [];
    const re = /^ {4}location\s+(=|\^~|~\*|~)?\s*("[^"]+"|\S+)\s*\{/gm;
    let m;
    while ((m = re.exec(server))) {
        let depth = 0;
        let end = server.length;
        for (let i = server.indexOf('{', m.index); i < server.length; i++) {
            if (server[i] === '{') depth++;
            else if (server[i] === '}' && --depth === 0) { end = i + 1; break; }
        }
        out.push({ mod: m[1] || '', pattern: m[2].replace(/^"|"$/g, ''), body: server.slice(m.index, end) });
    }
    return out;
}

/** The location nginx serves `uri` from. */
function pick(server, uri) {
    const locs = locations(server);
    const exact = locs.find((l) => l.mod === '=' && l.pattern === uri);
    if (exact) return exact;
    const prefix = locs.filter((l) => (l.mod === '' || l.mod === '^~') && uri.startsWith(l.pattern))
        .sort((a, b) => b.pattern.length - a.pattern.length)[0];
    if (prefix && prefix.mod === '^~') return prefix;
    const regex = locs.find((l) => (l.mod === '~' || l.mod === '~*') && new RegExp(l.pattern, l.mod === '~*' ? 'i' : '').test(uri));
    return regex || prefix || null;
}

/** A location's own directives called `name` (not a nested if's), one-line blocks included: their arguments. */
const directive = (block, name) => {
    let inner = block.slice(block.indexOf('{') + 1, block.lastIndexOf('}')).replace(/^\s*#.*$/gm, '');
    while (/\{[^{}]*\}/.test(inner)) inner = inner.replace(/\{[^{}]*\}/g, ';');
    return inner.split(';').map((d) => d.trim().replace(/\s+/g, ' ')).filter((d) => d.startsWith(`${name} `)).map((d) => d.slice(name.length + 1));
};

const network = servers(fs.readFileSync(path.join(NGINX, 'openvibe.network.conf'), 'utf8'));
const parked = servers(fs.readFileSync(path.join(NGINX, 'parked-domains.conf'), 'utf8'));
const block = (list, name) => {
    const b = list.find((s) => new RegExp(`server_name ${name.replace(/\./g, '\\.')};`).test(s) && /listen 443 ssl;/.test(s));
    assert.ok(b, `the HTTPS block for ${name}`);
    assert.match(b, /^ {4}access_log \/var\/log\/nginx\/[^;]+;$/m, `${name} keeps an access log for everything else`);
    return b;
};
const VHOSTS = [
    { name: 'openvibe.network', server: block(network, 'openvibe.network'), proxied: true },
    { name: 'openvibe.my', server: block(parked, 'openvibe.my'), proxied: true },
    { name: 'openvibe.link', server: block(parked, 'openvibe.link'), proxied: false },
];

// The URIs Express routes to the click handler: any term id, any case, an optional trailing slash, and the unknown
// term (a refused attempt names the term it tried just the same).
const CLICKS = ['/api/v1/terms/connect/click', '/api/v1/terms/site:live/click', '/API/V1/Terms/connect/Click',
    '/api/v1/terms/connect/click/', '/api/v1/terms/no-such-term/click', '/api/v1/terms/tool:yt/click'];

for (const v of VHOSTS) {
    for (const uri of CLICKS) {
        const loc = pick(v.server, uri);
        assert.ok(loc, `${v.name}: ${uri} has a location`);
        assert.deepStrictEqual(directive(loc.body, 'access_log'), ['off'], `${v.name}: ${uri} keeps no access log (location ${loc.mod} ${loc.pattern})`);
        assert.deepStrictEqual(directive(loc.body, 'error_log'), ['/dev/null'], `${v.name}: ${uri} keeps no error log either`);
    }
}

// Every server block of every vhost file here, the redirects included (HTTP → HTTPS, legacy my., the subdomains,
// parked names): none may log a click URI. A server-level return answers before a location is chosen, so it is
// logged by the server's own settings (nginx's default access log when it sets none).
const FILES = fs.readdirSync(NGINX).filter((f) => f.endsWith('.conf'));
assert.ok(FILES.includes('network-subdomains.conf') && FILES.length >= 3, 'every vhost file is read');
let redirects = 0;
for (const f of FILES) {
    for (const server of servers(fs.readFileSync(path.join(NGINX, f), 'utf8'))) {
        const name = `${f}: ${(/server_name ([^;]+);/.exec(server) || [, '?'])[1]} (${(/listen (\S+?)[ ;]/.exec(server) || [, '?'])[1]})`;
        const own = directive(server, 'access_log');
        if (own.includes('off')) {
            // A server-level return answers in the server's rewrite phase, before a location or its body limit applies:
            // nothing is logged. A server that answers from locations can still refuse the beacon with a logged 413.
            if (directive(server, 'return').length) continue;
            for (const uri of CLICKS) {
                const loc = pick(server, uri);
                assert.ok(loc, `${name}: ${uri} has a location`);
                assert.ok(!directive(loc.body, 'access_log').some((d) => d !== 'off'), `${name}: ${uri} keeps no access log`);
                assert.deepStrictEqual(directive(loc.body, 'error_log'), ['/dev/null'], `${name}: ${uri} keeps no error log (location ${loc.mod} ${loc.pattern})`);
            }
            continue;
        }
        if (!/proxy_pass/.test(server)) redirects++;
        assert.deepStrictEqual(directive(server, 'return'), [], `${name}: answers from locations, not a server-level return that is logged`);
        for (const uri of CLICKS) {
            const loc = pick(server, uri);
            assert.ok(loc, `${name}: ${uri} has a location`);
            assert.deepStrictEqual(directive(loc.body, 'access_log'), ['off'], `${name}: ${uri} keeps no access log (location ${loc.mod} ${loc.pattern})`);
            assert.deepStrictEqual(directive(loc.body, 'error_log'), ['/dev/null'], `${name}: ${uri} keeps no error log either (location ${loc.mod} ${loc.pattern})`);
            // The redirect itself is unchanged: the beacon gets the answer every other path of that server gets.
            const other = pick(server, '/api/v1/terms/connect');
            if (other && directive(other.body, 'return').length) {
                assert.deepStrictEqual(directive(loc.body, 'return'), directive(other.body, 'return'), `${name}: ${uri} is redirected like the rest`);
            }
        }
        for (const uri of ['/api/v1/terms/connect', '/api/v1/terms/connect/click/x', '/']) {
            const loc = pick(server, uri);
            assert.ok(!loc || !directive(loc.body, 'access_log').includes('off'), `${name}: ${uri} is still logged`);
        }
    }
}
assert.ok(redirects >= 6, `the logging redirect servers are checked (${redirects})`);

// On openvibe.network the beacon still reaches the app the way /api/ does: the same per-address limit and the
// forwarded address the app's own limit reads (req.ip under trust proxy).
const net = VHOSTS[0].server;
const beacon = pick(net, CLICKS[0]);
const api = pick(net, '/api/v1/me');
assert.strictEqual(api.pattern, '/api/', 'other API paths are served by /api/');
assert.deepStrictEqual(directive(api.body, 'access_log'), [], '/api/ keeps the server\'s access log');
for (const d of ['limit_req', 'limit_req_status', 'proxy_pass', 'proxy_set_header']) {
    assert.deepStrictEqual(directive(beacon.body, d), directive(api.body, d), `the beacon keeps /api/'s ${d}`);
}
// Over that limit the beacon gets /api/'s refusal (a 429 with CORS and Retry-After a first-party page can read, not
// nginx's bare 503), from a named location of its own that keeps no access or error log: after error_page the named
// location's log settings apply, and /api/'s logs the address and the request line.
const named = (n) => locations(net).find((l) => l.mod === '' && l.pattern === n);
const [apiBusy] = directive(api.body, 'error_page').map((d) => /^429 = (@\w+)$/.exec(d)?.[1]);
const [clickBusy] = directive(beacon.body, 'error_page').map((d) => /^429 = (@\w+)$/.exec(d)?.[1]);
assert.ok(apiBusy && named(apiBusy), '/api/ answers its refusal from a named location');
assert.ok(clickBusy && named(clickBusy), 'the beacon answers its refusal from a named location');
assert.notStrictEqual(clickBusy, apiBusy, 'the beacon\'s refusal does not go through /api/\'s logged one');
const busy = named(clickBusy).body;
assert.deepStrictEqual(directive(busy, 'access_log'), ['off'], `${clickBusy} keeps no access log`);
assert.deepStrictEqual(directive(busy, 'error_log'), ['/dev/null'], `${clickBusy} keeps no error log`);
for (const d of ['default_type', 'add_header', 'return']) {
    assert.deepStrictEqual(directive(busy, d), directive(named(apiBusy).body, d), `${clickBusy} answers with /api/'s ${d}`);
}
const body429 = (b) => (/^\s*return 429 '(.*)';$/m.exec(b) || [])[1];
assert.ok(body429(busy) && body429(busy) === body429(named(apiBusy).body), 'a 429 with /api/\'s problem body');
assert.ok(directive(busy, 'add_header').includes('Access-Control-Expose-Headers Retry-After always'), 'Retry-After is readable');
// The openvibe.link block sends it on to openvibe.network like every other path it does not serve.
assert.deepStrictEqual(directive(pick(VHOSTS[2].server, CLICKS[0]).body, 'return'), directive(pick(VHOSTS[2].server, '/api/v1/terms').body, 'return'));

// Only the beacon: the term list, a term's detail, the requests and other API paths are still logged.
for (const v of VHOSTS) {
    for (const uri of ['/api/v1/terms', '/api/v1/terms/connect', '/api/v1/terms/requests', '/api/v1/terms/connect/clicks',
        '/api/v1/terms/connect/click/x', '/api/v1/terms/request']) {
        const loc = pick(v.server, uri);
        assert.ok(!loc || !directive(loc.body, 'access_log').includes('off'), `${v.name}: ${uri} is still logged`);
    }
}

console.log('term-clicks-logs: the click beacon leaves no access or error log line in any supplied vhost, redirects and refusals included');
