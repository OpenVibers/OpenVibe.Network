'use strict';
// Normal CI covers the actual Network transition, the release verdict and the
// read-only boundary. The cross-repo command must never fetch missing checkouts.
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { walletResult } = require('../scripts/username-proof');
const { run, validate } = require('../scripts/username-proof/read-only');

(async () => {
    const root = path.resolve(__dirname, '..');
    const load = createRequire(path.join(root, 'package.json'));
    const db = globalThis.__ovNetworkTestDb;
    const { before, held, after, legacy } = await require('../scripts/username-proof/network')(load);
    assert.equal(before.a.subject, after.a.subject);
    assert.equal(held.a.username, after.a.username);
    assert.equal(before.a.username, after.b.username);
    assert.equal(legacy.before.subject_id, before.a.subject);
    assert.equal(legacy.held.renamed, true);
    assert.equal(legacy.after, null);
    const ok = { saved: 'A', refreshed: 'A', immutable: true, legacy: 'gone' };
    assert.equal(walletResult(ok), 'PASS');
    for (const out of [undefined, {}, { ...ok, saved: 'B' }, { ...ok, refreshed: 'B' }, { saved: 'A' },
        { saved: 'A', refreshed: 'A' }, { ...ok, immutable: false }, { ...ok, legacy: 'B' }, { ...ok, legacy: undefined }]) {
        assert.match(walletResult(out), /^HOLD/);
    }

    const id = prefix => prefix + '_01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const f = { a: before.a.subject, b: before.b.subject, old: before.a.username, next: after.a.username,
        share: id('shr'), cameraGrant: id('cmg'), repo: id('repo'), request: id('fr'), conductor: id('apr'), task: id('apr'),
        interaction: id('tint'), transaction: id('txn'), dm: '1', room: '2', moderation: '3' };
    for (const bad of [{ a: f.b }, { old: f.next }, { old: 'unexpected/path' }, { room: '0' }, { dm: 2 },
        { cameraGrant: f.a }, { repo: '' }, { transaction: null }, { url: 'unexpected' }]) {
        assert.throws(() => validate({ ...f, ...bad }));
    }
    let count = 0;
    const output = [], closed = [];
    const connect = name => {
        count++;
        if (name === 'Network') return { tx: db.tx.bind(db), async close() { closed.push(name); } };
        return {
            tx(fn, opts) {
                assert.deepEqual(opts, { readOnly: true, isolation: 'repeatable read', retries: 0 });
                return fn({
                    async value(sql) { assert.equal(sql, 'SHOW transaction_read_only'); return 'on'; },
                    async many(sql, args) {
                        assert.match(sql, /^SELECT 1 FROM /);
                        assert.doesNotMatch(sql, /;|\b(ALTER|CREATE|DELETE|INSERT|UPDATE|DROP|COPY)\b/i);
                        assert.ok(args.includes(f.a) || args.includes('user:' + f.a) || args.some(v => String(v).includes(f.a)));
                        if (name === 'Tips') assert.equal(args.at(-1), true);
                        if (name === 'Billing') assert.equal(args.at(-1), 1);
                        return [{}];
                    },
                });
            },
            async close() { closed.push(name); },
        };
    };
    const write = text => output.push(text);
    assert.equal(await run(f, connect, write), true);
    assert.equal(count, 12);
    assert.equal(new Set(closed).size, count);
    // An installation with only 0101 must not pass the reuse release gate.
    // Point the proof's read at the old ledger shape without editing a ledger.
    const oldNetwork = name => name === 'Network'
        ? { async close() {}, tx: (fn, opts) => db.tx(t => fn({ ...t, many: (sql, args) =>
            t.many(sql.replace("id = '0102'", "id = '9999'"), args) }), opts) }
        : (() => { assert.fail('no downstream read before lock-order migration'); })();
    assert.equal(await run(f, oldNetwork, write), false);
    assert.equal(output.at(-1), 'HOLD Network: check the fixture, schema or read-only connection');
    await db.exec('DELETE FROM username_legacy_coverage');
    count = 0;
    assert.equal(await run(f, connect, write), false);
    assert.equal(count, 1, 'unknown baseline blocks the read-only check at Network');
    await db.exec('INSERT INTO username_legacy_coverage VALUES (true)');
    await db.prepare("DELETE FROM username_legacy_links WHERE name_hash = sha256(convert_to(?, 'UTF8'))").run(f.old);
    count = 0;
    assert.equal(await run(f, connect, write), false);
    assert.equal(count, 1, 'missing marker is not proof of reuse protection');
    await db.prepare("INSERT INTO username_legacy_links VALUES (sha256(convert_to(?, 'UTF8')), false)").run(f.old);
    // A genuine account, an incorrect mapping or a lost test-account marker stops
    // all further evidence collection. Nothing is fetched by a bare handle.
    count = 0;
    assert.equal(await run({ ...f, a: f.b, b: f.a }, connect, write), false);
    assert.equal(count, 1);
    await db.prepare('UPDATE users SET is_test = 0 WHERE subject_id = ?').run(f.a);
    assert.equal(await run(f, connect, write), false);
    assert.equal(count, 2);
    assert.equal(await run(f, () => { throw Error('private database diagnostics'); }, write), false);
    for (const secret of [f.a, f.b, f.old, f.next, 'private database diagnostics']) {
        assert.ok(!output.join('\n').includes(secret));
    }

    const cli = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts/username-proof'), ...args],
        { env: {}, input: JSON.stringify(f), encoding: 'utf8', timeout: 10000 });
    assert.equal(cli().status, 2);
    assert.equal(cli('--local').status, 2);
    assert.equal(cli('--read-only', '--local').status, 2);
    const missing = cli('--read-only');
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /HOLD Network/);
    assert.ok(!missing.stdout.includes(f.a));
    console.log('username proof: synthetic reuse, link verdict, read-only bindings and fail-closed command passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
