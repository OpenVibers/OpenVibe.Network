'use strict';
// The share events as Contracts share.v1 and openvibe-sdk/share emit them: typed subjects and a nested
// transfer. Network used to parse only flat string fixtures, so the real consumer dropped typed members
// and every nested transfer (and would have treated an audience metadata event as a self-grant).
//   node test/share-events-contract.test.js
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { getDb } = require('../server/db/database');
const { applyShareEvent } = require('../server/sharing/events');

(async () => {
    const db = getDb();
    const ALICE = ids.newId('user'), BOB = ids.newId('user');
    const aliceUser = await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email, email_verified) VALUES (11, 'alice', 'Alice', 'x', ?, 'alice@example.test', 1) RETURNING *").get(ALICE);
    const bobUser = await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email, email_verified) VALUES (12, 'bob', 'Bob', 'x', ?, NULL, 0) RETURNING *").get(BOB);
    const created = [];
    const ctx = {
        db,
        notifications: { create: async (data) => { created.push(data); return { id: `ntf_${created.length}`, ...data }; } },
        config: { baseUrl: 'https://openvibe.network' },
        serviceBase: () => 'http://127.0.0.1:9',
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => null }),
    };
    const at = '2026-12-22T01:00:00.000Z';
    const ref = (id) => ({ service: 'wiki', kind: 'page', id });
    const typed = (user) => ({ type: 'user', id: user });
    const event = (type, payload) => {
        const v = contracts.validate(type, payload);
        assert.ok(v.valid, `${type} is contract-shaped: ${JSON.stringify(v.errors)}`);
        return { event_id: ids.newId('event'), event_type: type, version: 1, source: 'wiki', actor: payload.actor, timestamp: payload.occurred_at, subject: { type: 'page', id: payload.ref.id }, payload };
    };
    const apply = async (type, payload) => {
        { const ve = contracts.validate('events.event-envelope', event(type, payload)); assert.ok(ve.valid, `${type} envelope is valid: ${JSON.stringify(ve.errors)}`); }
        return await applyShareEvent(ctx, event(type, payload));
    };
    const count = async (sql, args = []) => Number((await db.prepare(sql).get(...args)).n);
    const grant = async (page, subject, extra = {}) => await apply('share.granted', {
        ref: ref(page), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(subject), occurred_at: at,
        role: 'viewer', reason: 'member_added', ...extra,
    });
    const offer = async (page, id, extra = {}) => await apply('share.transfer.requested', {
        ref: ref(page), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: at,
        transfer: { id, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: at, expires_at: '2026-12-29T01:00:00.000Z', state: 'pending' }, ...extra,
    });

    // An audience metadata event targets the owner; it is not a self-grant and sends no notification.
    assert.strictEqual((await apply('share.granted', {
        ref: ref('audience'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'private', subject: typed(ALICE), occurred_at: at, reason: 'audience_changed',
    })).outcome, 'ignored:audience');
    assert.strictEqual(await count('SELECT count(*)::int AS n FROM share_grants'), 0);
    assert.strictEqual(created.length, 0);

    // Typed member grant and revocation from the real SDK event shape.
    assert.strictEqual((await grant('one', BOB)).outcome, 'notified');
    let row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.deepStrictEqual([row.service, row.kind, row.item_id, row.owner_subject, row.role, row.revoked_at], ['wiki', 'page', 'one', ALICE, 'viewer', null]);
    assert.deepStrictEqual([created.length, created[0].user_id, created[0].type], [1, bobUser.id, 'share.added']);

    assert.strictEqual((await apply('share.revoked', {
        ref: ref('one'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: at, reason: 'member_removed',
    })).outcome, 'revoked');
    row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.ok(row.revoked_at, 'revocation lands on the typed member row');
    assert.strictEqual(created.length, 1, 'a removal tells nobody');

    // Offers and answers arrive with the transfer nested under payload.transfer (typed from/to, stable id).
    assert.strictEqual((await grant('two', BOB)).outcome, 'notified');
    const tr1 = '00000000-0000-4000-8000-000000000001';
    assert.strictEqual((await offer('two', tr1)).outcome, 'notified');
    let tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr1);
    assert.deepStrictEqual([tr.service, tr.kind, tr.item_id, tr.from_subject, tr.to_subject, tr.keep_access, tr.state, tr.requested_at, tr.expires_at],
        ['wiki', 'page', 'two', ALICE, BOB, 0, 'pending', at, '2026-12-29T01:00:00.000Z']);
    assert.strictEqual(created.at(-1).type, 'share.transfer.requested');
    assert.strictEqual(created.at(-1).user_id, bobUser.id);

    // A cancelled preview is not a deleted membership: the transfer cancels, the independent grant stays.
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('two'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: at,
        reason: 'transfer_cancelled', transfer_id: tr1,
    })).outcome, 'revoked');
    tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr1);
    assert.strictEqual(tr.state, 'cancelled');
    row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(BOB, 'two');
    assert.strictEqual(row.revoked_at, null, 'cancelling an offer keeps the person\'s independent membership');

    // Accepted with keep_access true: transfer accepted, old owner keeps viewer access to the new owner's item.
    const tr2 = '00000000-0000-4000-8000-000000000002';
    assert.strictEqual((await offer('three', tr2, { transfer: { id: tr2, from: typed(ALICE), to: typed(BOB), keep_access: true, requested_at: at, expires_at: '2026-12-29T01:00:00.000Z', state: 'pending' } })).outcome, 'notified');
    assert.strictEqual((await apply('share.transfer.accepted', {
        ref: ref('three'), actor: typed(BOB), owner_subject: typed(BOB), audience: 'people', subject: typed(BOB), occurred_at: at,
        transfer: { id: tr2, from: typed(ALICE), to: typed(BOB), keep_access: true, requested_at: at, expires_at: '2026-12-29T01:00:00.000Z', state: 'accepted' },
    })).outcome, 'notified');
    tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr2);
    assert.deepStrictEqual([tr.state, tr.keep_access, tr.from_subject, tr.to_subject, tr.answered_at], ['accepted', 1, ALICE, BOB, at]);
    const kept = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(ALICE, 'three');
    assert.deepStrictEqual([kept && kept.owner_subject, kept && kept.revoked_at], [BOB, null], 'the old owner keeps viewer access');
    assert.strictEqual(created.at(-1).type, 'share.transfer.answered');
    assert.strictEqual(created.at(-1).user_id, aliceUser.id);

    // Declined: the transfer records declined and the old owner is told.
    const tr3 = '00000000-0000-4000-8000-000000000003';
    await offer('four', tr3);
    const beforeDecline = created.length;
    assert.strictEqual((await apply('share.transfer.declined', {
        ref: ref('four'), actor: typed(BOB), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: at,
        transfer: { id: tr3, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: at, expires_at: '2026-12-29T01:00:00.000Z', state: 'declined' },
    })).outcome, 'notified');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr3)).state, 'declined');
    assert.strictEqual(created.length, beforeDecline + 1);
    assert.strictEqual(created.at(-1).user_id, aliceUser.id);

    // Expired and cancelled via share.revoked update the preview row without touching membership.
    const tr4 = '00000000-0000-4000-8000-000000000004';
    await offer('five', tr4);
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('five'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: at,
        reason: 'transfer_expired', transfer_id: tr4,
    })).outcome, 'revoked');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr4)).state, 'expired');

    // Audience metadata revocation is not a member removal; ownership_changed is handled by acceptance.
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('two'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'private', subject: typed(ALICE), occurred_at: at, reason: 'audience_changed',
    })).outcome, 'ignored:audience_changed');
    assert.strictEqual((await db.prepare('SELECT revoked_at FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(BOB, 'two')).revoked_at, null);

    console.log('share events: typed members, nested transfers, cancel/expiry and audience metadata');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
