'use strict';
// Refused and malformed write routes must never reveal secrets.
//
// Partitioned across forked worker processes like the reads crawl (see
// security-secrets-reads.test.js): each worker builds its own world and runs every
// batch (method x body x caller) plus the wrong-caller GET batch and the oauth probes
// against its disjoint slice of each path list, with the identical per-batch
// answered-in-full asserts; the parent merges the counts and the found list and
// re-asserts the totals. Every route x method x identity is still exercised exactly
// once -- the split is across cores, not a reduction of the matrix.
const assert = require('assert');
const jwt = require('jsonwebtoken');
const { fork } = require('child_process');
const crawler = require('./security-crawl');
const { withWorld, out, secretsValues, secretsPeople, secretsNeedlesFor, secretsPaths, checkSecretsStored } = require('./security-suite');

const WORKERS = 3;
const PART = process.env.OV_M3_PART === undefined ? null : Number(process.env.OV_M3_PART);
const OF = Number(process.env.OV_M3_OF || WORKERS);
const slice = (list) => list.filter((_, i) => i % OF === PART);

async function crawlAsWorker() {
    let result = null;
    await withWorld('secrets-writes', async (w) => {
        const { users, dev } = w;
        const paths = secretsPaths(w);
        const people = secretsPeople(w);
        const needlesFor = secretsNeedlesFor(w, people);
        const writes = {};
        for (const m of ['post', 'put', 'patch', 'delete']) writes[m] = slice(crawler.pathsFor(w.routes, (name) => secretsValues(w, name), { method: m }));
        const found = [];
        let sent = 0;
        for (const [m, list] of Object.entries(writes)) {
            const M = m.toUpperCase();
            for (const [body, callers] of [
                ['{"broken": ', people],
                ['{}', { anonymous: {}, app: people.app || {} }],
            ]) {
                // concurrency 32 (as the reads crawl): one bounded pool for the whole batch; the crawl's
                // per-request unique IP keeps the API limiter out of it and the answered-in-full assert
                // below still fails the test on any shrunk batch.
                const r = await crawler.crawl(w.srv.base, list, callers, needlesFor, { method: M, body, concurrency: 32 });
                assert.strictEqual(r.answered, list.length * Object.keys(callers).length, `${M} batch answered in full`);
                sent += list.length * Object.keys(callers).length;
                found.push(...r.found);
            }
        }
        const wrong = {
            'retired internal key': { 'x-internal-key': 'retired-key' },
            'forged bearer': { authorization: `Bearer ${jwt.sign({ sub: users.owner.id, id: users.owner.id }, 'guess', { issuer: w.issuer })}` },
            'none alg bearer': { authorization: `Bearer ${jwt.sign({ sub: users.owner.id, id: users.owner.id }, null, { algorithm: 'none' })}` },
            'setup token guess': { 'x-setup-token': 'x', authorization: 'Bearer [REDACTED]' },
        };
        const wrPaths = slice([...writes.post.filter((p) => /^\/(internal|oauth|api\/setup|api\/admin)/.test(p)), ...paths.filter((p) => /^\/(internal|api\/admin)/.test(p))]);
        const wr = await crawler.crawl(w.srv.base, wrPaths, wrong, needlesFor, { method: 'GET', concurrency: 32 });
        assert.strictEqual(wr.answered, wrPaths.length * Object.keys(wrong).length, 'wrong-caller GET batch answered in full');
        found.push(...wr.found);
        for (const [grant, form] of [
            ['client_credentials', { client_id: 'live', client_secret: 'wrong' }],
            ['client_credentials', { client_id: dev.PA.clientId, client_secret: 'ovsec_wrong' }],
            ['authorization_code', { client_id: 'live', client_secret: w.clientSecrets.live, code: 'nope', redirect_uri: 'https://evil.test/' }],
            ['refresh_token', { client_id: 'live', client_secret: w.clientSecrets.live, refresh_token: 'f'.repeat(96) }],
        ]) {
            const r = await w.call(null, 'POST', '/oauth/token', new URLSearchParams({ grant_type: grant, ...form }));
            assert.ok(r.status >= 400, `${grant} with wrong material is refused`);
            for (const l of crawler.leaks(r, needlesFor('anonymous'))) found.push(`oauth ${grant} refusal carries ${l.label}`);
        }
        assert.deepStrictEqual(found, [], `secrets in error responses:\n${found.join('\n')}`);
        await checkSecretsStored(w, needlesFor);
        result = { sent, found };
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
    let sent = 0;
    const found = [];
    for (const p of parts) { sent += p.sent; found.push(...p.found); }
    out(`write/error crawl: ${sent} requests`);
    assert.deepStrictEqual(found, [], `secrets in error responses:\n${found.join('\n')}`);
}

(PART === null ? runParent() : crawlAsWorker()).then(() => { if (PART === null) process.exit(0); }).catch((err) => { console.error(err); process.exit(1); });
