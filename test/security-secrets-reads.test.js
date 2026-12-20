'use strict';
// Crawl every GET route for secrets and verify owner-only reads and JWKS.
//
// The crawl is partitioned across forked worker processes (this file re-execs itself with
// OV_M3_PART set): each worker builds its own world, crawls a disjoint slice of the path
// list with the identical assertions, and the parent merges the results and re-asserts the
// totals. Every path x every caller is still requested exactly once -- the partition is a
// split of the work across cores (one process previously ran the client crawl loop, the
// in-process server and PGlite on a single event loop), not a reduction of the matrix.
const assert = require('assert');
const crypto = require('crypto');
const { fork } = require('child_process');
const crawler = require('./security-crawl');
const { withWorld, out, secretsPeople, secretsNeedlesFor, secretsPaths, checkSecretsStored } = require('./security-suite');

const WORKERS = 3;
const PART = process.env.OV_M3_PART === undefined ? null : Number(process.env.OV_M3_PART);
const OF = Number(process.env.OV_M3_OF || WORKERS);

async function crawlAsWorker() {
    let result = null;
    await withWorld('secrets-reads', async (w) => {
        const allPaths = secretsPaths(w);
        const paths = allPaths.filter((_, i) => i % OF === PART);
        const people = secretsPeople(w);
        const needlesFor = secretsNeedlesFor(w, people);
        // GETs are idempotent and the crawl retries transport races; a wider pool is safe here
        // (the completeness assertions below still fail the test on any shrunk crawl).
        const gets = await crawler.crawl(w.srv.base, paths, people, needlesFor, { concurrency: 32 });
        out(`GET crawl part ${PART + 1}/${OF}: ${paths.length} of ${allPaths.length} paths x ${Object.keys(people).length} callers, ${JSON.stringify(gets.statuses)}`);
        // The owner, and only the owner, reads provider secrets and secret-typed registry values in clear.
        const OWNER_READS = /^owner: GET \/api\/admin\/(settings|url-registry)(\?[^ ]*)? \u2192 200 carries (db setting [a-z_.]+|env DEPLOY_CLOUDFLARE_TOKEN) in its body$/;
        for (const p of ['/api/admin/settings', '/api/admin/url-registry']) {
            const r = await w.call(people.owner, 'GET', p);
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('cache-control') || '', /no-store/, `${p}: the owner's clear-text read is never cached`);
            const staff = await w.call(people.admin, 'GET', p);
            assert.ok(staff.status === 403 || (staff.status === 200 && crawler.leaks(staff, needlesFor('admin')).length === 0), `${p}: staff admins get it masked or not at all`);
        }
        const leaked = gets.found.filter((f) => !OWNER_READS.test(f));
        assert.deepStrictEqual(leaked, [], `secrets in GET responses:\n${leaked.join('\n')}`);
        assert.ok(paths.length >= 100 && gets.answered === paths.length * Object.keys(people).length, 'every request was answered');
        assert.ok((gets.statuses['2xx'] || 0) > 100, 'the crawl reached real pages, not only refusals');
        assert.strictEqual(Object.values(gets.byPath).filter((s) => s === 429).length, 0, 'no request was rate-limited away');
        const jwks = await w.call(null, 'GET', '/api/.well-known/jwks');
        assert.strictEqual(jwks.status, 200);
        assert.ok(jwks.body.public_key.includes('BEGIN PUBLIC KEY') && jwks.body.keys.length === 2);
        for (const f of ['d', 'p', 'q', 'dp', 'dq', 'qi']) assert.ok(!(f in jwks.body.keys[0]), `JWKS has no private member ${f}`);
        const jwk = jwks.body.keys[0];
        assert.strictEqual(jwk.kty, 'RSA');
        assert.strictEqual(jwk.kid, 'ov-network-1', 'the kid /api/.well-known/jwks publishes');
        assert.strictEqual(jwk.n, crypto.createPublicKey(w.keys.publicKey).export({ format: 'jwk' }).n, 'the modulus is the configured key\'s');
        const assertionJwk = jwks.body.keys[1];
        assert.strictEqual(assertionJwk.kty, 'EC', 'the assertion key is the EC one');
        assert.strictEqual(assertionJwk.alg, 'ES256');
        assert.strictEqual(assertionJwk.kid, 'ov-network-assertion-1');
        assert.ok(assertionJwk.x && assertionJwk.y, 'the public halves are published');
        assert.ok(!('d' in assertionJwk), 'the private half of the assertion key is not published');
        assert.ok(!/PRIVATE/.test(jwks.text));
        await checkSecretsStored(w, needlesFor);
        result = {
            found: gets.found,
            answered: gets.answered,
            totalPaths: allPaths.length,
            subsetPaths: paths.length,
            callers: Object.keys(people).length,
            statuses: gets.statuses,
            byPath: gets.byPath,
        };
    });
    await new Promise((resolve) => process.send(result, () => { process.disconnect(); resolve(); }));
}

function runWorkers() {
    const jobs = Array.from({ length: OF }, (_, i) => new Promise((resolve, reject) => {
        const child = fork(__filename, [], { env: { ...process.env, OV_M3_PART: String(i), OV_M3_OF: String(OF) } });
        let settled = false;
        const timer = setTimeout(() => { if (!settled) { settled = true; child.kill('SIGKILL'); reject(new Error(`crawl worker ${i} timed out`)); } }, 280000);
        child.on('message', (m) => { if (!settled) { settled = true; clearTimeout(timer); resolve(m); } });
        child.on('exit', (code) => { if (!settled) { settled = true; clearTimeout(timer); reject(new Error(`crawl worker ${i} exited ${code} without a result`)); } });
        child.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    }));
    return Promise.allSettled(jobs).then((settled) => {
        const bad = settled.find((s) => s.status === 'rejected');
        if (bad) throw bad.reason;
        return settled.map((s) => s.value);
    });
}

async function runParent() {
    const parts = await runWorkers();
    const totalPaths = parts[0].totalPaths;
    for (const p of parts) assert.strictEqual(p.totalPaths, totalPaths, 'workers agree on the full path list');
    const callers = parts[0].callers;
    const gets = { found: [], answered: 0, statuses: {}, byPath: {} };
    for (const p of parts) {
        gets.found.push(...p.found);
        gets.answered += p.answered;
        for (const [k, v] of Object.entries(p.statuses)) gets.statuses[k] = (gets.statuses[k] || 0) + v;
        Object.assign(gets.byPath, p.byPath);
    }
    out(`GET crawl: ${totalPaths} paths x ${callers} callers, ${JSON.stringify(gets.statuses)}`);
    const OWNER_READS = /^owner: GET \/api\/admin\/(settings|url-registry)(\?[^ ]*)? \u2192 200 carries (db setting [a-z_.]+|env DEPLOY_CLOUDFLARE_TOKEN) in its body$/;
    const ownerReads = gets.found.filter((f) => OWNER_READS.test(f));
    assert.ok(ownerReads.length > 0, 'the owner exception is still exercised');
    const leaked = gets.found.filter((f) => !OWNER_READS.test(f));
    assert.deepStrictEqual(leaked, [], `secrets in GET responses:\n${leaked.join('\n')}`);
    assert.ok(totalPaths >= 300 && gets.answered === totalPaths * callers, 'every request was answered');
    assert.ok((gets.statuses['2xx'] || 0) > 500, 'the crawl reached real pages, not only refusals');
    assert.strictEqual(Object.values(gets.byPath).filter((s) => s === 429).length, 0, 'no request was rate-limited away');
    const st = (who, p) => gets.byPath[`${who} GET ${p}`];
    assert.strictEqual(st('user', '/api/auth/me'), 200);
    assert.strictEqual(st('anonymous', '/api/auth/me'), 401);
    assert.strictEqual(st('admin', '/api/admin/url-registry'), 200);
    assert.strictEqual(st('admin', '/api/admin/settings'), 403, 'settings are the owner\'s');
    assert.strictEqual(st('user', '/api/admin/url-registry'), 403);
    assert.strictEqual(st('owner', '/api/admin/secrets'), 200);
    assert.strictEqual(st('owner', '/api/admin/settings'), 200);
    assert.strictEqual(st('service', '/internal/url-registry/resolved'), 200, 'live may read the resolved registry');
    assert.strictEqual(st('key', '/internal/url-registry/resolved'), 401, 'the retired shared key opens nothing');
    assert.strictEqual(st('anonymous', '/internal/url-registry/resolved'), 401, 'and nobody without a service token gets in');
    // JWKS + owner-cache asserts run in each worker against its own world (keys are per-world);
    // the merged checks above cover the crawl itself.
}

(PART === null ? runParent() : crawlAsWorker()).then(() => { if (PART === null) process.exit(0); }).catch((err) => { console.error(err); process.exit(1); });
