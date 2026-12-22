'use strict';
// W3-RIGHTS-03: one owner fence for Levels (server/levels/store.js fence). Awards, Quest credits, the backfill and the
// leaderboard switch lock the owner's account rows (FOR SHARE, id order) before any Levels or wallet row; erasure
// locks the same rows FOR UPDATE in the same order. Everything goes through the real routes: the service-token guard
// on /internal and the session guard (server/auth/session.js) on /api/v1/me/levels.
//
// Part one is deterministic on every store: an erasure, a ban or a fold that lands between a writer's read and its
// write. Part two overlaps real transactions: one is held open just after its Levels write (or erasure's delete)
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
    db.tx = async (fn, opts) => {
        const change = beforeTx.shift();
        if (change) { const rest = beforeTx; beforeTx = []; try { await change(); } finally { beforeTx = rest; } }
        return realTx(fn, opts);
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
        let total = 0;
        for (const t of ['person_levels', 'experience_events']) total += Number((await db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE user_id IN (${ids.map(() => '?').join(',')})`).get(...ids)).n);
        return total;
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
        // A folded account's earn and award count for the account it was folded into.
        const folded = await owner(true);
        const k1 = key('alias');
        assert.equal((await credit(folded.target, k1)).status, 200);
        assert.equal(Number((await earnedKey(k1)).user_id), folded.root.id);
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

        // ── Part two: overlapping transactions, both lock orders ──
        async function waitBlockedBy(pid, settled) {
            const until = Date.now() + 10000;
            // One round trip per turn on another connection, no timer: true once a session waits on the holder.
            while (!(await realPrepare('SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pg_backend_pid() <> pid AND ?::int = ANY(pg_blocking_pids(pid))) AS w').get(pid)).w) {
                assert.ok(!settled(), 'the second transaction finished without waiting on the first one\'s lock');
                assert.ok(Date.now() < until, 'the second transaction never waited on the first one\'s lock');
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
        console.log(`levels erasure fence: backfill skips and re-resolves; quest refusals are 404; the switch follows the session guard; ${cases.length} overlaps (${PG ? 'native lock waits' : 'PGlite turns'}) passed`);
    } finally {
        server.close();
    }
    await globalThis.__ovNetworkTestDbClose?.();
    process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
