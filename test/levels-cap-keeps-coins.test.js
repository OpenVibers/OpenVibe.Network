'use strict';
// A Quest earn pays the coins even when the experience it also earns is over a Levels limit. The limits (a person's
// daily experience, the service's daily experience, a person's total, the largest single award) cap the XP ledger
// only: the credit must not fail, the coins must land exactly once, and the refused experience leaves nothing
// behind (no event, no service-day quota used; only its refusal, so the backfill skips it). A refused owner (erased, banned, guest) still refuses the earn whole.
const assert = require('node:assert/strict');
const { getDb } = require('../server/db/database');
const { ids } = require('openvibe-contracts');
const levels = require('../server/levels/store');
const wallet = require('../server/coins/wallet');
const { backfill } = require('../scripts/backfill-levels');

(async () => {
    const db = getDb();
    const person = async (name) => (await db.prepare('INSERT INTO users(username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id')
        .get(name, 'unused', ids.newId('user'))).id;
    const earn = (user_id, amount, key) => wallet.credit(db, { user_id, app_id: 'quest', amount, reason: 'quest:first-follow', idempotency_key: key });
    const coins = async (id) => Number(await wallet.getBalance(db, id));
    const xp = async (id) => (await levels.total(db, id)).xp;
    const quota = async () => Number((await db.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM experience_service_days WHERE service = 'opencoins'").get()).n);

    // The person's daily cap: the second earn of the day goes over it. The coins still land; the XP stays at the first.
    const a = await person('cap_daily');
    await earn(a, levels.PERSON_DAILY - 100, 'cap:a:1');
    const before = await quota();
    const over = await earn(a, 500, 'cap:a:2');
    assert.equal(over.balance, levels.PERSON_DAILY + 400, 'the earn over the daily cap still pays its coins');
    assert.equal(await coins(a), levels.PERSON_DAILY + 400);
    assert.equal(await xp(a), levels.PERSON_DAILY - 100, 'the experience over the cap is not counted');
    assert.equal(await quota(), before, 'a refused experience uses none of the service quota');
    assert.equal(Number((await db.prepare("SELECT COUNT(*) AS n FROM experience_events WHERE idempotency_key = 'coin:cap:a:2'").get()).n), 0);
    // A retry of the same earn is the same answer, never a second payment.
    const again = await earn(a, 500, 'cap:a:2');
    assert.equal(again.deduped, true);
    assert.equal(await coins(a), levels.PERSON_DAILY + 400, 'a retry pays nothing twice');

    // One reward larger than any single award: the coins land, no experience.
    const b = await person('cap_single');
    await earn(b, levels.PERSON_DAILY + 1, 'cap:b:1');
    assert.equal(await coins(b), levels.PERSON_DAILY + 1, 'a big reward still pays');
    assert.equal(await xp(b), 0);

    // The service's daily quota is used up: every earn still pays, and experience for others waits for tomorrow.
    await db.prepare(`INSERT INTO experience_service_days(service, day, amount) VALUES ('opencoins', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::date, ?)
        ON CONFLICT(service, day) DO UPDATE SET amount = EXCLUDED.amount`).run(levels.SERVICE_DAILY);
    const c = await person('cap_service');
    await earn(c, 10, 'cap:c:1');
    assert.equal(await coins(c), 10, 'the service quota never blocks coins');
    assert.equal(await xp(c), 0);

    // Still refused whole: a banned earner gets the contract's 404 and no coins.
    const d = await person('cap_banned');
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(d);
    await assert.rejects(earn(d, 10, 'cap:d:1'), (e) => e.status === 404 && e.body.error === 'user_not_found');
    assert.equal(await coins(d), 0);

    // The backfill counts old ledger rows with no experience yet. An earn whose experience a limit refused is decided:
    // the backfill, which runs without the live limits, must not count it later. A ledger row from before Levels still is.
    const hist = await person('cap_history');
    await db.prepare("INSERT INTO coin_transactions(user_id, app_id, delta, reason, idempotency_key) VALUES (?, 'quest', 7, 'quest:first-follow', 'cap:e:old')").run(hist);
    const dry = await backfill(db);
    assert.equal(dry.refused, 3, 'the three refused earns are counted as decided');
    assert.equal(dry.xp, 7, 'only the row from before Levels would be counted');
    const run = await backfill(db, { apply: true });
    assert.equal(run.awarded, 1);
    assert.equal(await xp(a), levels.PERSON_DAILY - 100, 'the backfill keeps the daily cap the live earn kept');
    assert.equal(await xp(b), 0, 'the backfill keeps the single-award limit');
    assert.equal(await xp(c), 0, 'the backfill keeps the service quota');
    assert.equal(await xp(hist), 7, 'a ledger row from before Levels is still backfilled');

    console.log('levels cap: coins paid over each experience limit, once; no experience or quota left behind; refused owners still refused');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
