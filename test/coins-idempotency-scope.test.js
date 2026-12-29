'use strict';
// OpenCoins idempotency keys are scoped by app (server/coins/wallet.js, migrations/0141_coin_keys_per_app.sql).
// Two apps may use the same key text and each gets its own movement; a key reused for another person, amount or
// direction is 409 idempotency_mismatch with no balance and nothing moved; an exact retry is still answered from its
// own row with its own person's balance. Credits, debits and transfers go through the real /internal routes and the
// service-token guard; Games (no grant is seeded for it) goes through the wallet itself.
//   node --import ./test/helpers/pg-preload.mjs test/coins-idempotency-scope.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const wallet = require('../server/coins/wallet');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config: { jwt: { issuer: ISSUER } }, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/internal', require('../server/internal/routes'));
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const now = Math.floor(Date.now() / 1000);
    const token = (svc, cap) => serviceAuth.signServiceToken({ iss: ISSUER, sub: `svc:${svc}`, actor_type: 'service', aud: ['openvibe.network'],
        cap, ns: [svc], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(12).toString('hex')}` }, keys.privateKey);
    const live = token('live', ['network.coins.credit', 'network.coins.debit', 'network.coins.transfer']);
    const quest = token('quest', ['network.coins.credit']);
    const call = async (path, tok, body) => {
        const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${tok}` }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() };
    };
    let n = 0;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`${name}_${++n}`, 'x', newUserSubjectId());
    const balance = async u => Number((await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(u.id))?.balance || 0);
    const rows = async k => (await db.prepare("SELECT COALESCE(app_id, '') AS app, user_id, delta FROM coin_transactions WHERE idempotency_key = ? ORDER BY id").all(k))
        .map(r => `${r.app}:${Number(r.user_id)}:${Number(r.delta)}`);
    const refused = (r, label) => {
        assert.equal(r.status, 409, `${label}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.error, 'idempotency_mismatch', label);
        for (const k of ['balance', 'from_balance', 'to_balance']) assert.ok(!(k in r.body), `${label}: no ${k} in the answer`);
    };

    try {
        const ann = await mk('scope_ann'); const bob = await mk('scope_bob'); const cid = await mk('scope_cid');
        const credit = (u, amount, key, tok = live, extra = {}) => call('/internal/coins/credit', tok, { user_id: u.id, app_id: tok === quest ? 'quest' : 'live', amount, reason: 'test', idempotency_key: key, ...extra });
        const debit = (u, amount, key) => call('/internal/coins/debit', live, { user_id: u.id, app_id: 'live', amount, reason: 'test', idempotency_key: key });

        // Live pays Ann 50 under "order-1"; Bob has 30 of his own.
        assert.deepEqual(await credit(ann, 50, 'order-1'), { status: 200, body: { balance: 50 } });
        assert.deepEqual(await credit(bob, 30, 'seed-bob'), { status: 200, body: { balance: 30 } });

        // (1) Another app with the same key text: its own movement on its own person, never Ann's row or balance.
        const games = await wallet.debit(db, { user_id: bob.id, app_id: 'games', amount: 10, reason: 'test', idempotency_key: 'order-1' });
        assert.deepEqual(games, { balance: 20, deduped: false }, 'Games charges Bob');
        assert.equal(await balance(bob), 20);
        assert.deepEqual(await credit(bob, 5, 'order-1', quest), { status: 200, body: { balance: 25 } }, 'Quest pays Bob under the same text');
        assert.deepEqual(await rows('order-1'), [`live:${ann.id}:50`, `games:${bob.id}:-10`, `quest:${bob.id}:5`]);
        // Each app's exact retry is answered from its own row.
        assert.deepEqual(await wallet.debit(db, { user_id: bob.id, app_id: 'games', amount: 10, reason: 'test', idempotency_key: 'order-1' }), { balance: 20, deduped: true });
        assert.deepEqual(await credit(ann, 50, 'order-1'), { status: 200, body: { balance: 50 } }, 'Live retry: Ann\'s own balance');

        // (2) Live reuses its key for something else: refused, no balance, nothing moved.
        refused(await debit(ann, 50, 'order-1'), 'a credit\'s key for a debit');
        refused(await credit(ann, 60, 'order-1'), 'another amount');
        refused(await credit(bob, 50, 'order-1'), 'another person');
        await assert.rejects(wallet.debit(db, { user_id: ann.id, app_id: 'games', amount: 10, reason: 'test', idempotency_key: 'order-1' }),
            e => e.status === 409 && e.body.error === 'idempotency_mismatch', 'Games, the same key for Ann');
        assert.equal(await balance(ann), 50); assert.equal(await balance(bob), 25);
        assert.equal((await rows('order-1')).length, 3, 'no new row');

        // (3) Transfers check both rows.
        const transfer = (from, to, amount, key) => call('/internal/coins/transfer', live, { from_user_id: from.id, to_user_id: to.id, app_id: 'live', amount, reason: 'test', idempotency_key: key });
        assert.deepEqual(await transfer(ann, bob, 5, 'tr-1'), { status: 200, body: { from_balance: 45, to_balance: 30 } });
        assert.deepEqual(await transfer(ann, bob, 5, 'tr-1'), { status: 200, body: { from_balance: 45, to_balance: 30 } }, 'exact retry');
        refused(await transfer(ann, bob, 6, 'tr-1'), 'transfer, another amount');
        refused(await transfer(ann, cid, 5, 'tr-1'), 'transfer, another receiver');
        refused(await transfer(cid, bob, 5, 'tr-1'), 'transfer, another sender');
        refused(await transfer(bob, ann, 5, 'tr-1'), 'transfer, turned around');
        refused(await credit(ann, 5, 'tr-1'), 'a credit under the sending half\'s key');
        refused(await debit(bob, 5, 'tr-1:in'), 'a debit under the receiving half\'s key');
        // A key whose receiving half is already some other row is refused, not a 500, and nothing moves.
        assert.equal((await credit(cid, 7, 'tr-2:in')).status, 200);
        refused(await transfer(ann, bob, 5, 'tr-2'), 'transfer onto a taken :in key');
        assert.deepEqual([await balance(ann), await balance(bob), await balance(cid)], [45, 30, 7]);

        // (4) A Quest earn for a folded account lands on the account it was folded into; its exact retry is answered.
        const root = await mk('scope_root'); const alias = await mk('scope_alias');
        await db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(root.id, alias.id);
        const earn = (u, k) => credit(u, 10, k, quest, { reason: 'quest:first-follow' });
        assert.deepEqual(await earn(alias, 'q-1'), { status: 200, body: { balance: 10 } });
        assert.deepEqual(await rows('q-1'), [`quest:${root.id}:10`]);
        assert.deepEqual(await earn(alias, 'q-1'), { status: 200, body: { balance: 10 } }, 'retry for the folded account');
        assert.deepEqual(await earn(root, 'q-1'), { status: 200, body: { balance: 10 } }, 'retry for the owner');
        refused(await earn(cid, 'q-1'), 'a Quest earn key for someone outside the fold');
        assert.equal(await balance(cid), 7);

        // (5) The same request twice at once: one row, both answered with that row's balance.
        const twins = await Promise.all([credit(cid, 3, 'twin-1'), credit(cid, 3, 'twin-1')]);
        assert.deepEqual(twins.map(t => t.status), [200, 200], JSON.stringify(twins));
        assert.deepEqual(twins.map(t => t.body.balance), [10, 10]);
        assert.deepEqual(await rows('twin-1'), [`live:${cid.id}:3`]);

        console.log('coins idempotency scope: two apps share a key text; a reused key for another person, amount or direction is 409 idempotency_mismatch; exact retries, transfers and folded Quest earns are answered from their own rows');
    } finally {
        server.close();
    }
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
