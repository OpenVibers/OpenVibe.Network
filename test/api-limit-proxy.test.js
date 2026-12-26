'use strict';
// scripts/verify-api-limit.js against a stand-in proxy built from deploy/nginx/openvibe.network.conf itself: the zone's
// key, rate and burst for /api/, and what a refusal answers (the named location, or nginx's bare 503 without it).
// The check must pass on today's file, and fail on the two ways the running proxy has differed from it: the old key
// that charged preflights (a refused reload, 12-09) and a refusal the page cannot read.
//
//   node test/api-limit-proxy.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const verify = require('../scripts/verify-api-limit');

const CONF = fs.readFileSync(path.join(__dirname, '../deploy/nginx/openvibe.network.conf'), 'utf8');

function block(conf, head) {
    const at = conf.indexOf(head);
    assert.ok(at >= 0, `no ${head}`);
    return conf.slice(at, conf.indexOf('\n    }', at));
}

// map $from $name { ~regex value; literal value; default value; } → (vars) => value
function maps(conf) {
    const out = {};
    for (const m of conf.matchAll(/^map \$(\w+) \$(\w+) \{ (.*) \}$/gm)) {
        const entries = m[3].split(/;\s*/).filter(Boolean).map((e) => { const i = e.lastIndexOf(' '); return [e.slice(0, i), e.slice(i + 1)]; });
        out[m[2]] = (vars) => {
            const input = vars[m[1]] || '';
            const hit = entries.find(([k]) => k !== 'default' && (k.startsWith('~') ? new RegExp(k.slice(1)).test(input) : k === input))
                || entries.find(([k]) => k === 'default');
            return hit ? expand(hit[1], vars) : '';
        };
    }
    return out;
}

function expand(value, vars) {
    const v = value.replace(/^"(.*)"$/, '$1');
    return v.startsWith('$') ? (vars[v.slice(1)] ?? '') : v;
}

// A proxy that does what the file says for /api/ (the app behind it answers every request that gets through).
function proxyFromConf(conf) {
    const api = block(conf, 'location /api/ {');
    const lim = /limit_req zone=(\w+) burst=(\d+) nodelay;/.exec(api);
    const zone = new RegExp(`limit_req_zone \\$(\\w+) zone=${lim[1]}:\\w+ rate=(\\d+)r/s;`).exec(conf);
    const burst = Number(lim[2]), rate = Number(zone[2]);
    const busyName = /limit_req_status 429;[\s\S]*error_page 429 = (@\w+);/.exec(api);
    const busy = busyName ? block(conf, `location ${busyName[1]} {`) : null;
    const vars = maps(conf);
    const buckets = new Map();
    const server = http.createServer((req, res) => {
        const v = { request_method: req.method, http_origin: req.headers.origin || '', binary_remote_addr: req.socket.remoteAddress };
        for (const [name, fn] of Object.entries(vars)) v[name] = fn(v);
        const key = v[zone[1]];
        if (key) {
            const now = Date.now(), b = buckets.get(key) || { excess: 0, at: now };
            const excess = Math.max(0, b.excess - ((now - b.at) / 1000) * rate) + 1;
            if (excess > burst + 1) {
                if (!busy) { res.writeHead(503, { 'Content-Type': 'text/html' }); return res.end('<html><body>503 Service Temporarily Unavailable</body></html>'); }
                const headers = { 'Content-Type': /default_type (\S+);/.exec(busy)[1] };
                for (const h of busy.matchAll(/add_header ([\w-]+) (\S+) always;/g)) {
                    const value = expand(h[2], v);
                    if (value) headers[h[1]] = value;   // nginx sends no header for an empty value
                }
                const ret = /return (\d+) '(.*)';/.exec(busy);
                res.writeHead(Number(ret[1]), headers);
                return res.end(ret[2]);
            }
            buckets.set(key, { excess, at: now });
        }
        const cors = { 'Access-Control-Allow-Origin': req.headers.origin || '*', 'Access-Control-Allow-Credentials': 'true' };
        if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        res.end('{"ok":true}');
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function run(conf, count = 400, origin = 'https://openvibe.my') {
    const server = await proxyFromConf(conf);
    const lines = [];
    try {
        const code = await verify.main(['--base', `http://127.0.0.1:${server.address().port}`, '--count', String(count), '--origin', origin], (l) => lines.push(l));
        return { code, out: lines.join('\n') };
    } finally { server.close(); }
}

(async () => {
    // Today's file: preflights are free, and a refusal is a 429 the page can read.
    const now = await run(CONF);
    assert.strictEqual(now.code, 0, now.out);
    assert.match(now.out, /ok +preflights \(204×400\): none counted/);
    assert.match(now.out, /ok +refusals \(200×\d+, 429×\d+\): each a readable 429 with Retry-After/);

    // The running proxy kept the old key (the reload was refused): the preflight burst is charged and refused.
    const oldKey = CONF.replace('limit_req_zone $openvibenetwork_api_key zone=', 'limit_req_zone $binary_remote_addr zone=');
    const charged = await run(oldKey);
    assert.strictEqual(charged.code, 1, charged.out);
    assert.match(charged.out, /FAIL preflights \(204×\d+, 429×\d+\): \d+ refused or unanswered, the proxy still counts OPTIONS/);

    // A refusal without the named location is nginx's bare 503: no CORS, no Retry-After.
    const bare = CONF.replace(/\n {8}limit_req_status 429;\n {8}error_page 429 = @openvibenetwork_api_busy;/g, '');
    assert.notStrictEqual(bare, CONF);
    const opaque = await run(bare);
    assert.strictEqual(opaque.code, 1, opaque.out);
    assert.match(opaque.out, /FAIL refusals \(200×\d+, 503×\d+\): status 503, not 429/);

    // A page on openvibe.my reads Retry-After from openvibe.network only when it is exposed (a browser hides any other
    // header cross-origin; the app's own CORS exposes it, server/public-cors.js). Without it the check fails.
    const hidden = CONF.replace(/\n {8}add_header Access-Control-Expose-Headers Retry-After always;/, '');
    assert.notStrictEqual(hidden, CONF);
    const unread = await run(hidden);
    assert.strictEqual(unread.code, 1, unread.out);
    assert.match(unread.out, /FAIL refusals \(200×\d+, 429×\d+\): Retry-After is not in Access-Control-Expose-Headers/);

    // A first-party site off the openvibe.<tld> pattern (open.shoes) sends credentials too (the Frame's account
    // switcher): it must get itself back, not *, which a browser refuses for a credentialed request.
    const shoes = await run(CONF, 400, 'https://open.shoes');
    assert.strictEqual(shoes.code, 0, shoes.out);
    const narrow = CONF.replace(/\(openvibe\\\.\[a-z\]\+\|openre\\\.stream\|open\\\.shoes\)/g, 'openvibe\\.[a-z]+');
    assert.notStrictEqual(narrow, CONF);
    const starred = await run(narrow, 400, 'https://open.shoes');
    assert.strictEqual(starred.code, 1, starred.out);
    assert.match(starred.out, /FAIL refusals \(200×\d+, 429×\d+\): Access-Control-Allow-Origin is \*, not https:\/\/open\.shoes/);

    // Under the limit nothing is proven: inconclusive, never a pass.
    const few = await run(CONF, 20);
    assert.strictEqual(few.code, 2, few.out);
    assert.match(few.out, /the limit was not reached; raise --count/);

    // A request that never answered is a failure, not an empty result.
    const down = await verify.checkPreflights({ base: 'http://127.0.0.1:1', origin: 'https://openvibe.my', path: '/api/health', count: 3 });
    assert.deepStrictEqual([down.ok, down.bad], [false, 3]);
    const downRef = await verify.checkRefusals({ base: 'http://127.0.0.1:1', origin: 'https://openvibe.my', path: '/api/health', count: 3 });
    assert.ok(!downRef.ok && downRef.reached && /^no answer/.test(downRef.problems[0]), JSON.stringify(downRef));

    // An OpenVibe page gets its own origin back with credentials; another origin gets *, with no credentials.
    const busy = block(CONF, 'location @openvibenetwork_api_busy {');
    const vars = maps(CONF);
    const forOrigin = (o) => [vars.openvibenetwork_busy_origin({ http_origin: o }), vars.openvibenetwork_busy_credentials({ http_origin: o })];
    assert.deepStrictEqual(forOrigin('https://openvibe.my'), ['https://openvibe.my', 'true']);
    assert.deepStrictEqual(forOrigin('https://my.openvibe.network'), ['https://my.openvibe.network', 'true']);
    assert.deepStrictEqual(forOrigin('https://evil.example'), ['*', '']);
    assert.deepStrictEqual(forOrigin('https://openvibe.my.evil.example'), ['*', '']);
    assert.deepStrictEqual(forOrigin('http://openvibe.my'), ['*', '']);
    assert.deepStrictEqual(forOrigin('https://evilopen.shoes'), ['*', '']);
    assert.deepStrictEqual(forOrigin('https://open.shoes.evil.example'), ['*', '']);
    // Every first-party origin the app's CORS allows with credentials (the service manifests' domains and the doors,
    // server/first-party-origins.js) gets itself back with credentials from nginx too.
    const firstParty = [...require('../server/first-party-origins').manifestOrigins()];
    assert.ok(firstParty.includes('https://open.shoes') && firstParty.includes('https://ingest.openre.stream'), 'the manifests name the off-pattern sites');
    const missed = firstParty.filter((o) => forOrigin(o).join(' ') !== `${o} true`);
    assert.deepStrictEqual(missed, [], 'first-party origins that would get * from the busy 429');
    assert.match(busy, /add_header Access-Control-Expose-Headers Retry-After always;/);
    assert.match(busy, /add_header Retry-After [1-9]\d* always;/);

    // The other location on the same zone (Link Send) refuses the same way; the app's own answers (its 429s, raw JSON)
    // pass through untouched: nginx never replaces an upstream's error page here.
    assert.match(block(CONF, 'location = /api/v1/link/self/send {'), /limit_req_status 429;\s*error_page 429 = @openvibenetwork_api_busy;/);
    assert.ok(!/proxy_intercept_errors on/.test(CONF), 'upstream errors are not intercepted');

    console.log('api limit on the running proxy: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
