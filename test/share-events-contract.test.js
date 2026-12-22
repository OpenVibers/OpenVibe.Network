'use strict';
// The share events as Contracts share.v1 and openvibe-sdk/share emit them: typed subjects, a nested
// transfer, producer binding, terminal-event ordering and ownership transfer in the index. Network
// only projects the ACL index; the owning service's share worker sends the notifications, so a
// silent grant or role edit never becomes a second notice here.
//   node test/share-events-contract.test.js
const assert = require('assert');
const contracts = require('openvibe-contracts');
const { ids } = contracts;
const { getDb } = require('../server/db/database');
const { applyShareEvent } = require('../server/sharing/events');

(async () => {
    const db = getDb();
    const ALICE = ids.newId('user'), BOB = ids.newId('user'), CAROL = ids.newId('user');
    const aliceUser = await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email, email_verified) VALUES (11, 'alice', 'Alice', 'x', ?, 'alice@example.test', 1) RETURNING *").get(ALICE);
    await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email, email_verified) VALUES (12, 'bob', 'Bob', 'x', ?, NULL, 0) RETURNING *").get(BOB);
    await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email, email_verified) VALUES (13, 'carol', 'Carol', 'x', ?, NULL, 0) RETURNING *").get(CAROL);
    const created = [];
    const ctx = {
        db,
        notifications: { create: async (data) => { created.push(data); return { id: `ntf_${created.length}`, ...data }; } },
        config: { baseUrl: 'https://openvibe.network' },
        serviceBase: () => 'http://127.0.0.1:9',
        fetchImpl: async () => ({ ok: false, status: 404, json: async () => null }),
    };
    const t0 = '2026-12-22T01:00:00.000Z';
    const t1 = '2026-12-22T01:05:00.000Z';
    const t2 = '2026-12-22T01:10:00.000Z';
    const ref = (id) => ({ service: 'wiki', kind: 'page', id });
    const typed = (user) => ({ type: 'user', id: user });
    const event = (type, payload, over = {}) => {
        const v = contracts.validate(type, payload);
        assert.ok(v.valid, `${type} is contract-shaped: ${JSON.stringify(v.errors)}`);
        return { event_id: ids.newId('event'), event_type: type, version: 1, source: over.source || 'wiki', actor: payload.actor, timestamp: payload.occurred_at, subject: { type: 'page', id: payload.ref.id }, payload };
    };
    const apply = async (type, payload, over = {}) => {
        { const ve = contracts.validate('events.event-envelope', event(type, payload, over)); assert.ok(ve.valid, `${type} envelope is valid: ${JSON.stringify(ve.errors)}`); }
        return await applyShareEvent(ctx, event(type, payload, over));
    };
    const count = async (sql, args = []) => Number((await db.prepare(sql).get(...args)).n);
    const grant = async (page, subject, extra = {}, when = t0, over = {}) => await apply('share.granted', {
        ref: ref(page), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(subject), occurred_at: when,
        role: 'viewer', reason: 'member_added', ...extra,
    }, over);
    const offer = async (page, id, extra = {}, when = t0, over = {}) => await apply('share.transfer.requested', {
        ref: ref(page), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: when,
        transfer: { id, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: when, expires_at: '2026-12-29T01:00:00.000Z', state: 'pending' }, ...extra,
    }, over);

    // An audience metadata event targets the owner; it is not a self-grant and sends no notification.
    assert.strictEqual((await apply('share.granted', {
        ref: ref('audience'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'private', subject: typed(ALICE), occurred_at: t0, reason: 'audience_changed',
    })).outcome, 'ignored:audience');
    assert.strictEqual(await count('SELECT count(*)::int AS n FROM share_grants'), 0);
    assert.strictEqual(created.length, 0);

    // Typed member grant and revocation from the real SDK event shape; Network projects only.
    assert.strictEqual((await grant('one', BOB)).outcome, 'indexed');
    let row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.deepStrictEqual([row.service, row.kind, row.item_id, row.owner_subject, row.role, row.revoked_at], ['wiki', 'page', 'one', ALICE, 'viewer', null]);
    assert.strictEqual(created.length, 0, 'Network never sends the owning service\'s notification');

    // A role edit updates the index silently (no new member, no notice).
    assert.strictEqual((await grant('one', BOB, { role: 'editor' })).outcome, 'indexed');
    row = await db.prepare('SELECT role FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.strictEqual(row.role, 'editor');
    assert.strictEqual(created.length, 0);

    assert.strictEqual((await apply('share.revoked', {
        ref: ref('one'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t2, reason: 'member_removed',
    })).outcome, 'revoked');
    row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.ok(row.revoked_at, 'revocation lands on the typed member row');
    assert.strictEqual(row.revoked_at, t2);

    // A late grant (older than its revocation) never reopens the revoked membership.
    assert.strictEqual((await grant('one', BOB, {}, t1)).outcome, 'ignored:late');
    row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ?').get(BOB);
    assert.strictEqual(row.revoked_at, t2, 'the revoked grant stays revoked');
    assert.strictEqual(created.length, 0);

    // Offers and answers arrive with the transfer nested under payload.transfer (typed from/to, stable id).
    assert.strictEqual((await grant('two', BOB, {}, t0)).outcome, 'indexed');
    const tr1 = '00000000-0000-4000-8000-000000000001';
    assert.strictEqual((await offer('two', tr1, {}, t0)).outcome, 'indexed');
    let tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr1);
    assert.deepStrictEqual([tr.service, tr.kind, tr.item_id, tr.from_subject, tr.to_subject, tr.keep_access, tr.state, tr.requested_at, tr.expires_at],
        ['wiki', 'page', 'two', ALICE, BOB, 0, 'pending', t0, '2026-12-29T01:00:00.000Z']);

    // A cancelled preview is not a deleted membership: the transfer cancels, the independent grant stays.
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('two'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t1,
        reason: 'transfer_cancelled', transfer_id: tr1,
    })).outcome, 'revoked');
    tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr1);
    assert.strictEqual(tr.state, 'cancelled');
    row = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(BOB, 'two');
    assert.strictEqual(row.revoked_at, null, 'cancelling an offer keeps the person\'s independent membership');
    // A late request cannot reopen the terminal transfer.
    assert.strictEqual((await apply('share.transfer.requested', {
        ref: ref('two'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t1,
        transfer: { id: tr1, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'pending' },
    })).outcome, 'ignored:terminal');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr1)).state, 'cancelled');

    // Accepted with keep_access true: transfer accepted, old owner keeps viewer access to the new owner's item.
    const tr2 = '00000000-0000-4000-8000-000000000002';
    assert.strictEqual((await offer('three', tr2, { transfer: { id: tr2, from: typed(ALICE), to: typed(BOB), keep_access: true, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'pending' } }, t0)).outcome, 'indexed');
    assert.strictEqual((await apply('share.transfer.accepted', {
        ref: ref('three'), actor: typed(BOB), owner_subject: typed(BOB), audience: 'people', subject: typed(BOB), occurred_at: t1,
        transfer: { id: tr2, from: typed(ALICE), to: typed(BOB), keep_access: true, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'accepted' },
    })).outcome, 'indexed');
    tr = await db.prepare('SELECT * FROM share_transfers WHERE id = ?').get(tr2);
    assert.deepStrictEqual([tr.state, tr.keep_access, tr.from_subject, tr.to_subject, tr.answered_at], ['accepted', 1, ALICE, BOB, t1]);
    const kept = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(ALICE, 'three');
    assert.deepStrictEqual([kept && kept.owner_subject, kept && kept.role, kept && kept.revoked_at], [BOB, 'viewer', null], 'the old owner keeps viewer access under the new owner');

    // Declined: the transfer records declined and changes nothing in the grants.
    const tr3 = '00000000-0000-4000-8000-000000000003';
    await offer('four', tr3, {}, t0);
    assert.strictEqual((await apply('share.transfer.declined', {
        ref: ref('four'), actor: typed(BOB), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t1,
        transfer: { id: tr3, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'declined' },
    })).outcome, 'indexed');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr3)).state, 'declined');
    // A late accept after the decline cannot reopen the terminal transfer or grant access.
    assert.strictEqual((await apply('share.transfer.accepted', {
        ref: ref('four'), actor: typed(BOB), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t1,
        transfer: { id: tr3, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'accepted' },
    })).outcome, 'ignored:terminal');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr3)).state, 'declined');

    // Expired and cancelled via share.revoked update the preview row without touching membership.
    const tr4 = '00000000-0000-4000-8000-000000000004';
    await offer('five', tr4, {}, t0);
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('five'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'people', subject: typed(BOB), occurred_at: t1,
        reason: 'transfer_expired', transfer_id: tr4,
    })).outcome, 'revoked');
    assert.strictEqual((await db.prepare('SELECT state FROM share_transfers WHERE id = ?').get(tr4)).state, 'expired');

    // Audience metadata revocation is not a member removal.
    assert.strictEqual((await apply('share.revoked', {
        ref: ref('two'), actor: typed(ALICE), owner_subject: typed(ALICE), audience: 'private', subject: typed(ALICE), occurred_at: t1, reason: 'audience_changed',
    })).outcome, 'ignored:audience_changed');
    assert.strictEqual((await db.prepare('SELECT revoked_at FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(BOB, 'two')).revoked_at, null);

    // Acceptance removes the incoming owner's obsolete membership grant and moves remaining members to the new owner.
    const tr5 = '00000000-0000-4000-8000-000000000005';
    await grant('move', BOB, {}, t0);
    await grant('move', CAROL, { role: 'editor' }, t0);
    await offer('move', tr5, {}, t0);
    assert.strictEqual((await apply('share.transfer.accepted', {
        ref: ref('move'), actor: typed(BOB), owner_subject: typed(BOB), audience: 'people', subject: typed(BOB), occurred_at: t2,
        transfer: { id: tr5, from: typed(ALICE), to: typed(BOB), keep_access: false, requested_at: t0, expires_at: '2026-12-29T01:00:00.000Z', state: 'accepted' },
    })).outcome, 'indexed');
    const incoming = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(BOB, 'move');
    assert.ok(incoming.revoked_at, 'the new owner\'s obsolete incoming membership is revoked');
    const member = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(CAROL, 'move');
    assert.deepStrictEqual([member.owner_subject, member.role, member.revoked_at], [BOB, 'editor', null], 'remaining members now belong to the new owner');
    const oldOwner = await db.prepare('SELECT * FROM share_grants WHERE recipient_subject = ? AND item_id = ?').get(ALICE, 'move');
    assert.ok(!oldOwner || oldOwner.revoked_at, 'the old owner without keep_access has no active grant');

    // Producer/resource binding: another source cannot write a share event for a wiki resource.
    assert.strictEqual((await grant('spoof', BOB, {}, t0, { source: 'community' })).outcome, 'ignored:source');
    assert.strictEqual(await count("SELECT count(*)::int AS n FROM share_grants WHERE item_id = 'spoof'"), 0);
    assert.strictEqual(created.length, 0, 'no share event ever became a Network notification');

    console.log('share events: typed members, nested transfers, silent edits, terminal ordering, acceptance reattribution and producer binding');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
