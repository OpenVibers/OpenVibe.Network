'use strict';
// The Action Center after Cancel (server/actions): the answer to Cancel and every read after it show the task as it is
// now, even when the person's list was kept a moment before, a read was still asking while they tapped, or Actor's
// answer came too late to read. Approve keeps the same rule. Actor is a stub; no database, no network.
//   node test/actions-cancel-fresh.test.js
const assert = require('assert');
const { createActions } = require('../server/actions');

const T0 = Date.parse('2026-12-27T15:00:00Z');
const iso = (min) => new Date(T0 - min * 60000).toISOString();
const task = (over = {}) => ({
    service: 'actor', id: 'tsk_1', kind: 'agent_task', title: 'Find three cheap flights', summary: 'Read 4 pages', bucket: 'running', state: 'running',
    agent: 'deepseek-flash', cost_usd: 0.004, steps: 6, error: null, created_at: iso(10), updated_at: iso(2), next_run_at: null,
    href: 'https://openvibe.actor/tasks/tsk_1', actions: ['open', 'cancel'], ...over,
});
const db = { prepare: () => ({ get: async () => null, all: async () => [], run: async () => ({ changes: 1 }) }) };
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function actorStub() {
    const s = { stopped: false, approved: false, listDelay: null, decideDelay: null, cancelLate: false, lists: 0 };
    s.fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/actions') {
            s.lists++;
            // The list as it is when Actor reads it, sent after the delay the test chose.
            const items = [s.stopped ? task({ bucket: 'failed', state: 'cancelled', actions: ['open'], updated_at: iso(1) }) : task(),
                task({ id: 'apr_1', kind: 'approval', title: 'Spend $0.40', bucket: s.approved ? 'done' : 'waiting', state: s.approved ? 'approved' : 'pending', actions: s.approved ? ['open'] : ['approve', 'decline', 'open'], href: 'https://openvibe.actor/me/approvals' })];
            if (s.listDelay) await s.listDelay;
            return reply(200, { items });
        }
        if (u.pathname === '/api/v1/tasks/tsk_1/cancel') {
            s.stopped = true;
            if (s.cancelLate) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
            return reply(200, { id: 'tsk_1', state: 'cancelled' });
        }
        if (u.pathname === '/api/v1/approvals/apr_1/decide') { if (s.decideDelay) await s.decideDelay; s.approved = true; return reply(200, task({ id: 'apr_1', kind: 'approval', bucket: 'done', state: 'approved', actions: ['open'] })); }
        return reply(404, {});
    };
    return s;
}
const make = (s) => createActions({
    db, urls: { actor: 'https://actor.test' }, fetchImpl: s.fetchImpl, now: () => T0, timeoutMs: 1000,
    selfToken: (aud, caps) => `tok:${aud}:${caps.join(',')}`, confirmationsImpl: { list: async () => ({ confirmations: [], agents: {} }) }, log: { warn() {} },
});
const me = { subject: 'usr_cancel1' };
const where = (doc, id) => { for (const [b, items] of Object.entries(doc.buckets)) { const it = items.find((x) => x.id === id); if (it) return [b, it.state, it.actions.includes('cancel')]; } return null; };
const later = () => { let open; const p = new Promise((r) => { open = r; }); return [p, open]; };

(async () => {
    // The Dock was opened a moment ago (the list is kept), then Cancel is tapped.
    {
        const s = actorStub(); const a = make(s);
        assert.deepStrictEqual(where(await a.forPerson(me), 'tsk_1'), ['running', 'running', true]);
        const item = await a.act(me, 'actor', 'tsk_1', 'cancel', {});
        assert.deepStrictEqual([item.bucket, item.state, item.actions.includes('cancel')], ['failed', 'cancelled', false], 'Cancel answers with the task stopped, Cancel no longer offered');
        assert.strictEqual(where(await a.forPerson(me), 'tsk_1'), null, 'the next read shows it stopped: a cancelled task leaves the list');
    }
    // A read was still asking Actor when Cancel was tapped: it answers, but its older list is not kept.
    {
        const s = actorStub(); const a = make(s);
        const [wait, open] = later();
        s.listDelay = wait;
        const reading = a.forPerson(me);
        await new Promise((r) => setImmediate(r));
        s.listDelay = null;
        await a.act(me, 'actor', 'tsk_1', 'cancel', {});
        open();
        assert.deepStrictEqual(where(await reading, 'tsk_1'), ['running', 'running', true], 'the read that began first saw it running');
        assert.strictEqual(where(await a.forPerson(me), 'tsk_1'), null, 'the read after Cancel asks again');
    }
    // Actor stopped the task but its answer came too late: the kept list is not read again either.
    {
        const s = actorStub(); const a = make(s);
        await a.forPerson(me);
        s.cancelLate = true;
        await assert.rejects(a.act(me, 'actor', 'tsk_1', 'cancel', {}), /timed out/);
        assert.strictEqual(where(await a.forPerson(me), 'tsk_1'), null, 'read again after a late answer');
    }
    // Approve: a read made while Actor was still deciding is not kept as the person's list.
    {
        const s = actorStub(); const a = make(s);
        const [wait, open] = later();
        s.decideDelay = wait;
        const deciding = a.act(me, 'actor', 'apr_1', 'approve', {});
        await new Promise((r) => setImmediate(r));
        assert.deepStrictEqual(where(await a.forPerson(me), 'apr_1'), ['waiting', 'pending', false], 'read while it was being decided');
        open();
        await deciding;
        assert.deepStrictEqual(where(await a.forPerson(me), 'apr_1'), ['done', 'approved', false], 'the read after Approve shows it decided');
    }
    // Nothing acted on: the list is still kept, one read for ten seconds.
    {
        const s = actorStub(); const a = make(s);
        await a.forPerson(me); await a.forPerson(me);
        assert.strictEqual(s.lists, 1, 'kept between acts');
    }
    console.log('actions-cancel-fresh: ok');
})().catch((e) => { console.error(e); process.exit(1); });
