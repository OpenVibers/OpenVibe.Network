'use strict';
// Plan 372: the forget signal. Stopping agent access, pausing the history or removing any of it tells agents to drop
// what they kept from earlier reads, and a read that crosses such a change sends nothing.
//   node --import ./test/helpers/pg-preload.mjs test/history-agents-forget.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createHistoryRoutes } = require('../server/history/routes');

(async () => {
    const db = getDb();
    await db.prepare("INSERT INTO users (id, username, password_hash) VALUES (41, 'forgetter', 'x'), (42, 'bystander', 'x')").run();
    const users = { a: { id: 41, username: 'forgetter' }, b: { id: 42, username: 'bystander' } };
    const requireAuth = (req, res, next) => { const u = users[req.headers['x-user']]; if (!u) return res.status(401).json({ error: 'no' }); req.user = u; next(); };
    // A one-shot hook lands a change between two of the route's own statements, in order, with no timers.
    let hook = null;
    const hooked = new Proxy(db, { get(target, prop) {
        if (prop !== 'prepare') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
        return (sql) => {
            const st = target.prepare(sql);
            const fire = async () => { if (hook && hook.match.test(sql)) { const h = hook; hook = null; await h.fn(); } };
            return { get: async (...a) => { await fire(); return st.get(...a); }, all: async (...a) => { await fire(); return st.all(...a); }, run: async (...a) => { await fire(); return st.run(...a); } };
        };
    } });
    const app = express();
    app.use(express.json());
    app.use('/api/v1/history', await createHistoryRoutes(hooked, requireAuth));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/history`;
    const call = (method, p, user, body) => fetch(base + p, { method, headers: { 'content-type': 'application/json', 'x-user': user }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
    const signal = async (user = 'a') => (await call('GET', '/agents/forget', user)).body;
    const seq = async (user = 'a') => (await signal(user)).forget.seq;
    const reads = async () => (await call('GET', '', 'a')).body.agents_last_read?.reads || 0;
    const visit = (title, url, type = 'tool') => call('POST', '', 'a', { type, title, url });

    try {
        // ── Born before: every account there is starts at 1. Agents read from 11-09 but a read left a mark only from
        // 12-22, so an account read in between looks unread: one still opted in (43), or turned off since (44). ──
        await db.prepare("UPDATE users SET history_agents_read_at = '2026-12-01 10:00:00', history_agents_reads = 3 WHERE id = 41").run();
        await db.prepare("INSERT INTO users (id, username, password_hash, history_agents_allowed) VALUES (43, 'readunmarked', 'x', 1), (44, 'offsince', 'x', 0)").run();
        const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0140_history_agents_forget.sql'), 'utf8');
        const backfill = migration.split(';').map((x) => x.replace(/^\s*--.*$/gm, '').trim()).filter((x) => /^UPDATE/i.test(x));
        assert.strictEqual(backfill.length, 1, 'the migration carries the backfill');
        await db.prepare(backfill[0]).run();
        await db.prepare(backfill[0]).run();
        assert.strictEqual(await seq('a'), 1, 'a read before this release is forgotten once, even if the backfill ran twice');
        assert.ok((await signal('a')).forget.at, 'and says when');
        const unmarked = async (id) => Number((await db.prepare('SELECT history_agents_forget_seq AS s FROM users WHERE id = ?').get(id)).s);
        assert.strictEqual(await unmarked(43), 1, 'an account read before reads were marked, still opted in, is forgotten once');
        assert.strictEqual(await unmarked(44), 1, 'and one turned off since, so turning it back on later does not keep the old copy');
        assert.strictEqual(await seq('b'), 1, 'an account with no read mark is forgotten once too: an unmarked read cannot be ruled out');

        // ── A read carries the count it was made under ──
        await visit('JSON Formatter', 'https://json.openvibe.tools/');
        await visit('goosely live', 'https://openvibe.live/@goosely', 'stream');
        let r = await call('PUT', '/settings', 'a', { agents_allowed: true });
        assert.strictEqual(await seq(), 1, 'turning agents on raises nothing');
        r = await call('GET', '/agents/recent', 'a');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.items.length, 2);
        assert.deepStrictEqual([r.body.forget.seq, r.body.forget.all], [1, false], 'the read says which count it was made under');
        let s = await signal();
        assert.deepStrictEqual([s.allowed, s.reason, s.forget.seq, s.forget.all], [true, null, 1, false]);
        const readsNow = await reads();
        await signal(); await signal();
        assert.strictEqual(await reads(), readsNow, 'checking the signal is not a read');

        // ── Removing anything raises it; removing nothing, or someone else's row, does not ──
        const id = (await call('GET', '', 'a')).body.items.find((x) => x.title === 'goosely live').id;
        r = await call('DELETE', `/${id}`, 'b');
        assert.strictEqual(r.status, 404);
        assert.strictEqual(await seq(), 1, "another person's attempt raises nothing");
        r = await call('DELETE', `/${id}`, 'a');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(await seq(), 2, 'removing one row tells agents to forget');
        r = await call('DELETE', `/${id}`, 'a');
        assert.strictEqual(r.status, 404);
        assert.strictEqual(await seq(), 2, 'the same removal sent again raises nothing');
        r = await call('DELETE', '/type/search', 'a');
        assert.strictEqual(r.body.deleted, 0);
        assert.strictEqual(await seq(), 2, 'a removal of nothing raises nothing');
        r = await call('DELETE', '/site/tools', 'a');
        assert.strictEqual(r.body.deleted, 1);
        assert.strictEqual(await seq(), 3, 'removing a site raises it');
        await visit('a paste', 'https://pastes.openvibe.tools/p/1', 'paste');
        r = await call('DELETE', '/type/paste', 'a');
        assert.strictEqual(r.body.deleted, 1);
        assert.strictEqual(await seq(), 4, 'removing a kind raises it');
        await visit('a game', 'https://openvibe.games/g/1', 'game');
        const day = (await call('GET', '', 'a')).body.items[0].updated_at.slice(0, 10);
        r = await call('DELETE', `/day/${day}`, 'a');
        assert.strictEqual(r.body.deleted, 1);
        assert.strictEqual(await seq(), 5, 'removing a day raises it');
        await visit('a clip', 'https://openvibe.live/c/1', 'clip');
        r = await call('DELETE', '', 'a');
        assert.strictEqual(r.body.deleted, 1);
        assert.strictEqual(await seq(), 6, 'clearing everything raises it');
        r = await call('DELETE', '', 'a');
        assert.strictEqual(await seq(), 6, 'clearing an empty history again raises nothing');
        assert.strictEqual(await seq('b'), 1, "nobody else's count moves");
        let own = (await call('GET', '', 'a')).body;
        assert.strictEqual(own.agents_forgot_at, (await signal()).forget.at, 'the person sees when agents were last told to forget');

        // ── A removal that lands while an agent reads: the read sends nothing and is not recorded ──
        await visit('stream one', 'https://openvibe.live/@one', 'stream');
        await visit('stream two', 'https://openvibe.live/@two', 'stream');
        let before = await reads();
        hook = { match: /FROM user_history h/, fn: () => call('DELETE', '/site/live', 'a') };
        r = await call('GET', '/agents/recent', 'a');
        assert.strictEqual(hook, null, 'the removal landed before the rows were read');
        assert.strictEqual(r.status, 409); assert.strictEqual(r.body.error, 'forgotten');
        assert.ok(!r.body.items, 'no rows ride along');
        assert.strictEqual(r.body.forget.seq, 7, 'and the answer carries the new count');
        assert.strictEqual(await reads(), before, 'and it is not recorded as a read');
        await visit('stream three', 'https://openvibe.live/@three', 'stream');
        hook = { match: /history_agents_reads = history_agents_reads \+ 1/, fn: () => call('DELETE', '', 'a') };
        r = await call('GET', '/agents/recent', 'a');
        assert.strictEqual(hook, null, 'the clear landed after the rows were read');
        assert.strictEqual(r.status, 409, 'a clear during the read withholds the rows already read');
        assert.ok(!r.body.items);
        assert.strictEqual(await reads(), before);

        // ── Stopping agents, or pausing, raises it once and tells agents to drop everything ──
        await visit('stream four', 'https://openvibe.live/@four', 'stream');
        const n = await seq();
        r = await call('PUT', '/settings', 'a', { keep_private: true });
        assert.strictEqual(await seq(), n, 'an unrelated setting raises nothing');
        r = await call('PUT', '/settings', 'a', { agents_allowed: false });
        assert.strictEqual(r.body.agents_allowed, false);
        assert.strictEqual(await seq(), n + 1, 'turning agents off tells agents to forget');
        assert.ok(r.body.agents_forgot_at, 'the settings answer says when');
        r = await call('PUT', '/settings', 'a', { agents_allowed: false });
        assert.strictEqual(await seq(), n + 1, 'pressing off twice raises it once');
        s = await signal();
        assert.deepStrictEqual([s.allowed, s.reason, s.forget.all], [false, 'not_allowed', true], 'agents off: drop everything');
        r = await call('GET', '/agents/recent', 'a');
        assert.strictEqual(r.status, 403);
        assert.strictEqual(r.body.forget.all, true, 'a refused read tells the agent to drop everything');
        await call('PUT', '/settings', 'a', { agents_allowed: true });
        assert.strictEqual(await seq(), n + 1, 'turning agents back on raises nothing');
        await call('PUT', '/settings', 'a', { keep_history: false });
        assert.strictEqual(await seq(), n + 2, 'pausing tells agents to forget');
        await call('PUT', '/settings', 'a', { paused: true });
        assert.strictEqual(await seq(), n + 2, 'pausing twice raises it once');
        s = await signal();
        assert.deepStrictEqual([s.allowed, s.reason, s.forget.all], [false, 'paused', true]);
        await call('PUT', '/settings', 'a', { keep_history: true });
        assert.strictEqual(await seq(), n + 2, 'resuming raises nothing');

        // A stop that lands while an agent reads: refused, everything dropped, nothing recorded.
        before = await reads();
        hook = { match: /history_agents_reads = history_agents_reads \+ 1/, fn: () => call('PUT', '/settings', 'a', { agents_allowed: false }) };
        r = await call('GET', '/agents/recent', 'a');
        assert.strictEqual(hook, null);
        assert.strictEqual(r.status, 403); assert.strictEqual(r.body.error, 'not_allowed');
        assert.strictEqual(r.body.forget.all, true); assert.strictEqual(r.body.forget.seq, n + 3);
        assert.ok(!r.body.items);
        assert.strictEqual(await reads(), before);

        // The export carries the signal with the other history settings.
        const { networkPart } = require('../server/identity/account-data');
        const account = (await networkPart(db, 41)).files.find((f) => f.name === 'account.json').content;
        assert.strictEqual(Number(account.history_agents_forget_seq), n + 3, 'the export has the count');
        assert.ok(account.history_agents_forget_at, 'and the time');
        console.log('history forget signal: all checks passed');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
