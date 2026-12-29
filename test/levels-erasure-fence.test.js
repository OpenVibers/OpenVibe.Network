'use strict';
// W3-RIGHTS-03: one owner fence for Levels (server/levels/store.js fence). Awards, Quest credits, the backfill and the
// leaderboard switch lock the owner's account rows (FOR SHARE, id order) before any Levels or wallet row; erasure
// locks the same rows FOR UPDATE in the same order. Everything goes through the real routes: the service-token guard
// on /internal and the session guard (server/auth/session.js) on /api/v1/me/levels.
//
// Part one is deterministic on every store: an erasure, a ban or a fold that lands between a writer's read and its
// write; a folded account's Quest earn paying one owner (coins, notice and XP); and a fold that lands between a
// writer's (or erasure's) read of the account set and its lock, which restarts the transaction instead of locking a
// second owner on top of the first. Part two overlaps real transactions: one is held open just after its Levels write (or erasure's delete)
// while the other runs, for each writer in both orders, for a plain and a folded owner, and with either side
// rolling back. On PostgreSQL (npm run test:pg) the second really waits on the first one's row lock, and the test
// fails unless pg_blocking_pids shows that wait; on PGlite, one connection, the second waits its turn.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { serviceAuth } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const accounts = require('../server/identity/account-data');
const levels = require('../server/levels/store');
const { settingsRouter } = require('../server/levels/routes');
const { makeRequireAuth } = require('../server/auth/session');
const { backfill } = require('../scripts/backfill-levels');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = await getDb();
    const PG = process.env.NETWORK_TEST_STORE === 'pg';
    const ISSUER = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };

    // Every statement can be held: the first one matching `hold.match` (after it ran) parks its transaction.
    const realPrepare = db.prepare;
    let hold = null;
    db.prepare = (sql) => {
        const st = realPrepare(sql);
        for (const m of ['get', 'all', 'run']) {
            const f = st[m];
            st[m] = async (...params) => {
                const out = await f.apply(st, params);
                const h = hold;
                if (h && !h.taken && h.match(sql, params)) {
                    h.taken = true;
                    h.pid = PG ? Number((await realPrepare('SELECT pg_backend_pid() AS pid').get()).pid) : null;
                    h.entered();
                    await h.gate;
                    if (h.rollback) throw new Error('injected rollback');
                }
                return out;
            };
        }
        return st;
    };
    // A queue of changes to make just before the backfill opens its next write transaction.
    const realTx = db.tx;
    // The change itself runs with the queue set aside, so its own transactions do not take the next entry.
    let beforeTx = [];
    // Every outermost transaction gets a number, so the lock log below can tell one transaction from its restart.
    let txSeq = 0;
    db.tx = async (fn, opts) => {
        const change = beforeTx.shift();
        if (change) { const rest = beforeTx; beforeTx = []; try { await change(); } finally { beforeTx = rest; } }
        if (!db.inTransaction()) txSeq++;
        return realTx(fn, opts);
    };
    // Under db.prepare (and its pluck form, which skips the wrapper above) every statement is a db.query. `lockLog`
    // records each users-row lock with its transaction's number; `stale` answers one read inside a transaction as it
    // was before a fold that has already committed, which is what a fold landing between a read and a lock looks like.
    const realQuery = db.query;
    let lockLog = null; let stale = null;
    db.query = async (q, values) => {
        if (stale && typeof q === 'string' && db.inTransaction()) {
            const rows = stale(q, values || []);
            if (rows) { stale = null; return { rows, rowCount: rows.length }; }
        }
        const out = await realQuery.call(db, q, values);
        if (lockLog && typeof q === 'string' && /\bFROM users\b[\s\S]*\bFOR (SHARE|UPDATE)\s*$/.test(q.trim())) {
            lockLog.push({ tx: txSeq, mode: /FOR UPDATE\s*$/.test(q.trim()) ? 'update' : 'share', ids: (values || []).map(Number) });
        }
        return out;
    };
    // The rule the review asked for: a transaction locks one owner's account set. Every later users lock in the same
    // transaction is a subset of what it already holds; a changed set is locked only by a new (restarted) transaction.
    const oneOwnerPerTx = (log, label) => {
        const held = new Map();
        for (const e of log) {
            const have = held.get(e.tx);
            if (have) assert.ok(e.ids.every(id => have.has(id)), `${label}: transaction ${e.tx} locked [${e.ids}] on top of [${[...have]}] instead of restarting`);
            else held.set(e.tx, new Set(e.ids));
        }
        return held;
    };

    let afterGuard = null;
    const requireAuth = makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), null);
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/internal', require('../server/internal/routes'));
    app.use('/api/v1/me/levels', settingsRouter({ db, requireAuth: (req, res, next) => requireAuth(req, res, async () => {
        if (afterGuard) await afterGuard(req);
        next();
    }) }));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const now = Math.floor(Date.now() / 1000);
    const quest = serviceAuth.signServiceToken({ iss: ISSUER, sub: 'svc:quest', actor_type: 'service', aud: ['openvibe.network'],
        cap: ['network.coins.credit', 'network.levels.award'], ns: ['quest'], iat: now, exp: now + 3600, jti: `tok_${crypto.randomBytes(12).toString('hex')}` }, keys.privateKey);
    const session = u => jwt.sign({ sub: u.id, id: u.id }, keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    const call = async (method, path, token, body) => {
        const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
        const text = await r.text();
        let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
        return { status: r.status, body: json };
    };

    let n = 0;
    const key = p => `fence:${p}:${++n}`;
    const mk = async (name) => db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING *').get(`${name}_${++n}`, 'x', newUserSubjectId());
    const fold = (from, into) => db.prepare('UPDATE users SET merged_into = ? WHERE id = ?').run(into.id, from.id);
    const owner = async (folded) => {
        const root = await mk('fence_root');
        if (!folded) return { root, target: root, ids: [root.id] };
        const alias = await mk('fence_alias');
        await fold(alias, root);
        return { root, target: alias, ids: [root.id, alias.id] };
    };
    const levelRows = async ids => {
        // One snapshot/round trip for the same two counts, not two queries per assertion.
        const marks = ids.map(() => '?').join(',');
        return Number((await db.prepare(`SELECT (SELECT COUNT(*) FROM person_levels WHERE user_id IN (${marks}))
            + (SELECT COUNT(*) FROM experience_events WHERE user_id IN (${marks})) AS n`).get(...ids, ...ids)).n);
    };
    const xp = async id => (await levels.person(db, id)).xp;
    const coinRow = async k => db.prepare('SELECT 1 FROM coin_transactions WHERE idempotency_key = ?').get(k);
    const claims = { auth_time: Math.floor(Date.now() / 1000) };
    const schedule = async (u) => {
        const s = await accounts.scheduleDeletion(db, u, claims, u.username);
        const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(s.body.deletion_id);
        return () => accounts.erase(db, work, { now: Date.parse(work.delete_after) });
    };
    const award = (u, k = key('award')) => call('POST', '/internal/levels/award', quest, { subject: u.subject_id, reason: 'quest.completed', amount: 25, idempotency_key: k });
    const credit = (u, k = key('quest')) => call('POST', '/internal/coins/credit', quest, { user_id: u.id, app_id: 'quest', amount: 10, reason: 'quest:first-follow', idempotency_key: k });
    const oldEarn = (u, k = key('old')) => db.prepare("INSERT INTO coin_transactions (user_id, app_id, delta, reason, idempotency_key) VALUES (?, 'quest', 40, 'quest:first-follow', ?)").run(u.id, k);
    const putBoard = (u, on) => call('PUT', '/api/v1/me/levels', session(u), { leaderboard: on });
    const earnedKey = async k => db.prepare("SELECT user_id FROM experience_events WHERE service = 'opencoins' AND idempotency_key = ?").get(`coin:${k}`);
    const coinOwners = async k => (await db.prepare('SELECT user_id FROM coin_transactions WHERE idempotency_key = ? ORDER BY id').all(k)).map(r => Number(r.user_id));
    const balance = async id => Number((await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(id))?.balance || 0);
    // The subjects of the balance notices for Quest earns of this delta queued since the last call.
    let noticeMark = 0;
    const notices = async (delta) => {
        const rows = await db.prepare("SELECT id, envelope FROM network_event_outbox WHERE id > ? AND envelope->>'event_type' = 'network.balance.changed' ORDER BY id").all(noticeMark);
        if (rows.length) noticeMark = Number(rows[rows.length - 1].id);
        return rows.filter(r => r.envelope.payload.app_id === 'quest' && r.envelope.payload.delta === delta).map(r => r.envelope.subject.id);
    };

    try {
        // ── Part one: what lands between a writer's read and its write ──

        // (1) The backfill: an erasure and a fold between its owner read and its write skip one row and re-resolve
        // the other, and the rest of the ledger still runs.
        assert.equal((await backfill(db, { apply: true })).skipped, 0);
        const gone = await mk('fence_gone'); const eraseGone = await schedule(gone);
        const movedFrom = await mk('fence_moved_from'); const movedRoot = await mk('fence_moved_root'); const movedTo = await mk('fence_moved_to');
        await fold(movedFrom, movedRoot);
        const bystander = await mk('fence_bystander');
        const goneKey = key('gone'); const movedKey = key('moved'); const byKey = key('by');
        await oldEarn(gone, goneKey); await oldEarn(movedFrom, movedKey); await oldEarn(bystander, byKey);
        beforeTx.push(async () => assert.ok(await eraseGone(), 'erased mid-backfill'), () => fold(movedRoot, movedTo));
        const run = await backfill(db, { apply: true });
        assert.equal(beforeTx.length, 0);
        assert.deepEqual([run.skipped, run.awarded, run.eligible, run.xp], [1, 2, 2, 80], JSON.stringify(run));
        assert.equal(await levelRows([gone.id]), 0, 'the erased owner gets nothing back');
        assert.equal(Number((await earnedKey(movedKey)).user_id), movedTo.id, 'a fold that moved meanwhile earns for the new owner');
        assert.equal(await levelRows([movedFrom.id, movedRoot.id]), 0);
        assert.equal(Number((await earnedKey(byKey)).user_id), bystander.id, 'the unrelated row after them still runs');

        // (2) Quest credit: an erased, banned or guest earner is the contract's 404 user_not_found, and no coins move.
        const erased = await mk('fence_erased'); await (await schedule(erased))();
        const banned = await mk('fence_banned'); await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(banned.id);
        for (const u of [erased, banned]) {
            const k = key('refused');
            const r = await credit(u, k);
            assert.deepEqual([r.status, r.body], [404, { error: 'user_not_found', user_id: u.id }], `${u.username}: ${JSON.stringify(r.body)}`);
            assert.ok(!await coinRow(k), 'no coins move');
            assert.equal(await levelRows([u.id]), 0);
        }
        // A folded account's earn and award count for the account it was folded into: the coins, the balance notice
        // and the XP all land on that one owner, nothing on the folded account.
        const folded = await owner(true);
        const k1 = key('alias');
        await notices(10);
        const paid = await credit(folded.target, k1);
        assert.deepEqual([paid.status, paid.body], [200, { balance: 10 }], JSON.stringify(paid.body));
        assert.equal(Number((await earnedKey(k1)).user_id), folded.root.id);
        assert.deepEqual(await coinOwners(k1), [folded.root.id], 'the coins go to the owner');
        assert.deepEqual([await balance(folded.root.id), await balance(folded.target.id)], [10, 0]);
        assert.deepEqual(await notices(10), [folded.root.subject_id], 'the balance notice names the owner');
        const aw = await award(folded.target);
        assert.equal(aw.status, 201, JSON.stringify(aw.body)); assert.equal(aw.body.xp, 35);
        assert.equal(await xp(folded.root.id), 35); assert.equal(await levelRows([folded.target.id]), 0);

        // (3) The leaderboard switch through the real session guard. A ban is refused by the guard itself (there is no
        // banned opt-out; a banned person is off the board anyway), and a ban, an erasure or a fold that lands after
        // the guard is refused under the lock. A live person still switches.
        const live = await mk('fence_live');
        assert.equal((await putBoard(live, false)).status, 200);
        assert.equal((await db.prepare('SELECT leaderboard FROM person_levels WHERE user_id = ?').get(live.id)).leaderboard, false);
        let r = await putBoard(banned, false);
        assert.deepEqual([r.status, r.body.error], [403, 'Account banned']);
        assert.equal(await levelRows([banned.id]), 0, 'a banned person writes no preference');
        const late = [
            ['ban', u => db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(u.id), 403, 'levels.account_banned'],
            ['erasure', async u => (await schedule(u))(), 404, 'levels.person_not_found'],
            ['fold', async u => fold(u, live), 404, 'levels.person_not_found'],
        ];
        for (const [what, change, status, code] of late) {
            const u = await mk(`fence_late_${what}`);
            const due = what === 'erasure' ? await schedule(u) : null;
            afterGuard = async () => { afterGuard = null; await (due ? due() : change(u)); };
            r = await putBoard(u, false);
            assert.deepEqual([r.status, r.body.code], [status, code], `${what} after the guard: ${JSON.stringify(r.body)}`);
            assert.equal(await levelRows([u.id]), 0, `${what}: no preference row`);
        }

        // (4) A fold that lands while a writer or an erasure waits for its locks. Each reads the account set, then
        // locks it; here that read answers as it was just before a fold that has already committed. The transaction
        // must not lock the new owner on top of the old ones (a lower id after higher ones, the order erasure never
        // uses): it rolls back, starts again, and every effect lands once, on the new owner.
        const staleOwner = (r) => (q, v) => (q === 'SELECT id, merged_into FROM users WHERE id = $1' && Number(v[0]) === r.id ? [{ id: r.id, merged_into: null }] : null);
        const restarts = [
            ['quest', async (c) => {
                const k = key('moved_quest'); await notices(10);
                const res = await credit(c.a, k);
                assert.deepEqual([res.status, res.body], [200, { balance: 10 }], JSON.stringify(res.body));
                assert.deepEqual(await coinOwners(k), [c.s.id], 'one coin row, on the new owner');
                assert.deepEqual([await balance(c.s.id), await balance(c.r.id), await balance(c.a.id)], [10, 0, 0]);
                assert.deepEqual(await notices(10), [c.s.subject_id], 'one balance notice, for the new owner');
                assert.equal(Number((await earnedKey(k)).user_id), c.s.id);
            }],
            ['award', async (c) => {
                const res = await award(c.a);
                assert.equal(res.status, 201, JSON.stringify(res.body));
                assert.equal(await xp(c.s.id), 25);
            }],
            ['backfill', async (c) => {
                const k = key('moved_bf'); await oldEarn(c.a, k);
                const res = await backfill(db, { apply: true });
                assert.equal(res.skipped, 0, JSON.stringify(res));
                assert.equal(Number((await earnedKey(k)).user_id), c.s.id);
            }],
        ];
        for (const [what, check] of restarts) {
            // The new owner has the lowest id; the old owner and its alias were made after it.
            const c = { s: await mk('fence_new_root'), r: await mk('fence_old_root'), a: await mk('fence_old_alias') };
            await fold(c.a, c.r);
            await fold(c.r, c.s);
            lockLog = []; stale = staleOwner(c.r);
            try { await check(c); } finally { stale = null; }
            const held = oneOwnerPerTx(lockLog, what); lockLog = null;
            assert.ok(held.size >= 2, `${what}: the transaction restarted`);
            assert.ok([...held.values()].some(set => set.has(c.s.id)), `${what}: the new owner was locked`);
            assert.equal(await levelRows([c.r.id, c.a.id]), 0, `${what}: nothing on the old owner or its alias`);
        }
        {
            // Erasure, the same: an account folded in after erasure read its set and before it locked it.
            const root = await mk('fence_erase_root'); const late = await mk('fence_erase_late');
            const due = await schedule(root);
            await fold(late, root);
            lockLog = []; stale = (q, v) => (/^WITH RECURSIVE tree\(id\) AS/.test(q.trim()) && Number(v[0]) === root.id ? [{ id: root.id }] : null);
            let out; try { out = await due(); } finally { stale = null; }
            const held = oneOwnerPerTx(lockLog, 'erasure'); lockLog = null;
            assert.ok(out, 'the erasure went through after restarting');
            assert.ok(held.size >= 2, 'the erasure restarted');
            for (const u of [root, late]) assert.ok((await db.prepare('SELECT deleted_at FROM users WHERE id = ?').get(u.id)).deleted_at, `${u.username} erased`);
        }
        // The leaderboard switch never follows a fold (a folded account is refused): it locks the session's own row.
        lockLog = [];
        assert.equal((await putBoard(live, true)).status, 200);
        assert.deepEqual(lockLog.map(e => e.ids), [[live.id]]); lockLog = null;

        // ── Part two: overlapping transactions, both lock orders ──
        async function waitBlockedBy(pid, settled) {
            const until = performance.now() + 30000;
            // Poll the observed lock wait, yielding a turn between probes rather than spinning under load.
            while (!(await realPrepare('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() <> pid AND ?::int = ANY(pg_blocking_pids(pid))) AS w').get(pid)).w) {
                assert.ok(!settled(), 'the second transaction finished without waiting on the first one\'s lock');
                assert.ok(performance.now() < until, 'the second transaction never waited on the first one\'s lock');
                await new Promise(resolve => setImmediate(resolve));
            }
        }
        async function interleave({ first, match, second, rollback = false }) {
            let entered, release;
            const reached = new Promise(res => { entered = res; });
            const gate = new Promise(res => { release = res; });
            hold = { match, taken: false, entered, gate, rollback, pid: null };
            let one, two;
            try {
                one = first();
                await Promise.race([reached, one.then(() => { throw new Error('the first transaction ended before its hold point'); })]);
                let settled = false;
                two = second();
                two.then(() => { settled = true; }, () => { settled = true; });
                if (PG) await waitBlockedBy(hold.pid, () => settled);
                release();
                return await Promise.allSettled([one, two]);
            } finally {
                release();
                if (one || two) await Promise.allSettled([one, two].filter(Boolean));
                hold = null;
            }
        }
        const erasedAt = (ids) => (sql, params) => /^DELETE FROM person_levels WHERE user_id IN/.test(sql) && params.map(Number).includes(ids[0]);
        const wroteFor = (id) => (sql, params) => (/^UPDATE person_levels SET xp/.test(sql) && Number(params[2]) === id)
            || (/^INSERT INTO person_levels\(user_id, leaderboard\)/.test(sql) && Number(params[0]) === id);

        // Each writer: set up for its owner, run it, and what success and refusal look like.
        const writers = {
            award: {
                setup: () => ({}),
                run: (o) => award(o.target),
                ok: (r) => assert.equal(r.status, 201, JSON.stringify(r.body)),
                refused: (r) => assert.deepEqual([r.status, r.body.code], [404, 'levels.person_not_found']),
            },
            quest: {
                setup: () => ({ k: key('quest') }),
                run: (o, s) => credit(o.target, s.k),
                ok: (r) => assert.equal(r.status, 200, JSON.stringify(r.body)),
                refused: async (r, s) => { assert.deepEqual([r.status, r.body.error], [404, 'user_not_found']); assert.ok(!await coinRow(s.k), 'no coins move'); },
            },
            backfill: {
                setup: async (o) => { const s = { k: key('bf'), by: await mk('fence_bf_by'), byKey: key('bfby') }; await oldEarn(o.target, s.k); await oldEarn(s.by, s.byKey); return s; },
                run: () => backfill(db, { apply: true }),
                ok: (r) => assert.ok(r.awarded >= 1, JSON.stringify(r)),
                refused: async (r, s) => assert.ok(!await earnedKey(s.k), 'the erased owner\'s row is not awarded'),
                after: async (r, s) => assert.equal(Number((await earnedKey(s.byKey)).user_id), s.by.id, 'the unrelated row still runs'),
            },
            settings: {
                setup: () => ({}),
                run: (o) => putBoard(o.target, false),
                ok: (r) => assert.equal(r.status, 200, JSON.stringify(r.body)),
                // Overlapped on PostgreSQL, the guard read the live row and the fence refuses. On PGlite, or after the
                // erasure, the session guard itself refuses the tombstone (401 Account deleted).
                refused: (r, _s, overlapped) => (overlapped && PG ? assert.deepEqual([r.status, r.body.code], [404, 'levels.person_not_found'])
                    : assert.deepEqual([r.status, r.body.error || r.body.code], r.status === 401 ? [401, 'Account deleted'] : [404, 'levels.person_not_found'])),
            },
        };
        const cases = [];
        for (const name of ['award', 'quest', 'backfill']) for (const isFolded of [false, true]) for (const order of ['erasure first', 'writer first']) cases.push({ name, isFolded, order });
        for (const order of ['erasure first', 'writer first']) cases.push({ name: 'settings', isFolded: false, order });
        for (const name of ['award', 'quest', 'backfill', 'settings']) for (const order of ['erasure first', 'writer first']) cases.push({ name, isFolded: name !== 'settings', order, rollback: true });

        for (const c of cases) {
            const label = `${c.name}, ${c.isFolded ? 'folded' : 'plain'} owner, ${c.order}${c.rollback ? ', rolled back' : ''}`;
            const w = writers[c.name];
            const o = await owner(c.isFolded);
            const erase = await schedule(o.root);
            const s = await w.setup(o);
            const writerFirst = c.order === 'writer first';
            const [first, second] = await interleave({
                first: writerFirst ? () => w.run(o, s) : erase,
                match: writerFirst ? wroteFor(o.root.id) : erasedAt(o.ids),
                second: writerFirst ? erase : () => w.run(o, s),
                rollback: c.rollback,
            });
            const [wr, er] = writerFirst ? [first, second] : [second, first];
            const gone = (await db.prepare('SELECT deleted_at FROM users WHERE id = ?').get(o.root.id)).deleted_at;
            if (c.rollback && !writerFirst) {
                // The erasure rolled back: the person is live and the waiting writer goes through.
                assert.equal(er.status, 'rejected', label); assert.equal(er.reason.message, 'injected rollback', label);
                assert.ok(!gone, label);
                assert.equal(wr.status, 'fulfilled', `${label}: ${wr.reason}`); await w.ok(wr.value, s);
                assert.ok(await levelRows(o.ids) > 0, `${label}: the write landed`);
                if (w.after) await w.after(wr.value, s);
                continue;
            }
            if (c.rollback) {
                // The writer rolled back: the waiting erasure goes through and nothing of the write is left.
                if (wr.status === 'fulfilled') assert.equal(wr.value.status, 500, label);
                else assert.equal(wr.reason.message, 'injected rollback', label);
                if (c.name === 'quest') assert.ok(!await coinRow(s.k), `${label}: no coins move`);
            } else {
                assert.equal(wr.status, 'fulfilled', `${label}: ${wr.reason}`);
                if (writerFirst) await w.ok(wr.value, s); else await w.refused(wr.value, s, true);
                if (w.after) await w.after(wr.value, s);
            }
            assert.equal(er.status, 'fulfilled', `${label}: ${er.reason}`); assert.ok(er.value, `${label}: erased`);
            assert.ok(gone, label);
            assert.equal(await levelRows(o.ids), 0, `${label}: no Levels row after the erasure`);
            assert.equal((await levels.person(db, o.root.id)).rank, null, `${label}: no rank`);
            // A late writer after the erasure brings nothing back either.
            const again = await w.setup(o);
            await w.refused(await w.run(o, again), again, false);
            assert.equal(await levelRows(o.ids), 0, `${label}: nothing after a late write`);
        }
        assert.ok(!(await levels.board(db, null)).all_time.top.some(x => x.username.startsWith('deleted-')), 'no tombstone on the board');
        console.log(`levels erasure fence: backfill skips and re-resolves; quest refusals are 404; a folded earn pays one owner; a fold mid-lock restarts the transaction; the switch follows the session guard; ${cases.length} overlaps (${PG ? 'native lock waits' : 'PGlite turns'}) passed`);
    } finally {
        await new Promise(resolve => server.close(resolve));
    }
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
