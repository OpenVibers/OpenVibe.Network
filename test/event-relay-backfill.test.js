'use strict';
// The relay's start-up backfill (server/developer/event-relay.js) copies only the dev_audit events the outbox
// does not hold yet, and PostgreSQL runs that check as an anti-join on the outbox's UNIQUE event_id index, so a
// restart stays quick however many sent rows the never-pruned outbox keeps.
//   node test/event-relay-backfill.test.js
const assert = require('assert');
const crypto = require('crypto');
const { getDb } = require('../server/db/database');
const relay = require('../server/developer/event-relay');

(async () => {
    const db = getDb();
    const envelope = (type) => ({ event_id: `evt_${crypto.randomBytes(8).toString('hex')}`, event_type: type, source: 'network' });
    const audit = async (event) => {
        await db.prepare(`INSERT INTO dev_audit (at, project_id, actor, action, target, detail, event_type, event)
                          VALUES (?, NULL, 'system:test', 'app.created', NULL, '{}', ?, ?)`)
            .run(new Date().toISOString(), event && event.event_type, event == null ? null : JSON.stringify(event));
    };
    const outboxRow = async (env, sent) => {
        await db.prepare(`INSERT INTO ${relay.TABLE} (event_id, envelope, traceparent, created_at, next_attempt_at, sent_at) VALUES (?, ?, NULL, ?, 0, ?)`)
            .run(env.event_id, JSON.stringify(env), Date.now(), sent ? Date.now() : null);
    };

    // The outbox already holds sent rows of other kinds, and one audit event that was relayed before.
    for (let i = 0; i < 50; i++) await outboxRow(envelope('network.notification.created'), true);
    const relayed = envelope('network.app.created');
    await audit(relayed);
    await outboxRow(relayed, true);
    // Three audit events written while the relay was off, an audit row without an event, and an old row
    // whose event carries no event_id.
    const waiting = [envelope('network.app.created'), envelope('network.credential.rotated'), envelope('network.grant.changed')];
    for (const e of waiting) await audit(e);
    await audit(null);
    await audit({ event_type: 'network.app.created' });

    const before = (await db.prepare(`SELECT COUNT(*) AS n FROM ${relay.TABLE}`).get()).n;
    // The query backfill() runs, as it runs it.
    const prepare = db.prepare;
    let query = null;
    db.prepare = function (sql, ...rest) {
        if (/FROM dev_audit/.test(sql)) query = sql;
        return prepare.call(this, sql, ...rest);
    };
    let added;
    try { added = await relay.backfill(db); } finally { db.prepare = prepare; }
    assert.strictEqual(added, 3, 'only the events the outbox does not hold are added');
    assert.ok(query, 'backfill reads dev_audit');
    const ids = (await db.prepare(`SELECT event_id FROM ${relay.TABLE} WHERE id > (SELECT MAX(id) - 3 FROM ${relay.TABLE}) ORDER BY id`).all()).map((r) => r.event_id);
    assert.deepStrictEqual(ids, waiting.map((e) => e.event_id), 'added in dev_audit order');
    assert.strictEqual((await db.prepare(`SELECT COUNT(*) AS n FROM ${relay.TABLE}`).get()).n, Number(before) + 3);
    // A restart adds nothing.
    assert.strictEqual(await relay.backfill(db), 0, 'a second start adds nothing');

    // The check is an anti-join, never a list of every outbox id compared row by row.
    const plan = (await db.prepare(`EXPLAIN ${query}`).all()).map((r) => r['QUERY PLAN']).join('\n');
    assert.match(plan, /Anti Join/, plan);
    assert.doesNotMatch(plan, /SubPlan/, plan);

    console.log('event-relay-backfill: a restart copies only missing audit events, through an anti-join: passed');
})().catch((err) => { console.error(err); process.exit(1); });
