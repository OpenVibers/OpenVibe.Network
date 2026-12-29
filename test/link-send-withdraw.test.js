'use strict';
// Link Send: the sender withdraws an item the receiving machine has not accepted yet, so an undo has something to
// call. Covers the machine and page routes, a repeated withdraw, an accept racing the withdraw both ways, items
// already accepted, declined or expired, rows written before this change, the upload finish retry and the quota.
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { ids } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');
const { router, MAX_OWNER_ITEMS } = require('../server/link/send-relay');

(async () => {
    const real = getDb();
    // `hook` runs once, just before the first statement whose SQL matches it: the other request lands right there.
    let hook = null;
    const db = Object.create(real);
    db.prepare = (sql) => {
        const st = real.prepare(sql);
        if (!hook || !hook.match.test(sql)) return st;
        const fire = async () => { const h = hook; hook = null; if (h) await h.run(); };
        return {
            get: async (...a) => { await fire(); return st.get(...a); },
            run: async (...a) => { await fire(); return st.run(...a); },
            all: async (...a) => { await fire(); return st.all(...a); },
        };
    };
    const alice = `usr_${ids.ulid()}`, bob = `usr_${ids.ulid()}`;
    await real.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id) VALUES
        (9411, 'wdalice', 'Alice', 'x', ?), (9412, 'wdbob', 'Bob', 'x', ?)`).run(alice, bob);
    const node = (principal, owner, n) => real.prepare(`INSERT INTO platform_node_principals
        (id, node_id, home_cell, owner_kind, trust, owner_subject, credential_hash, created_by)
        VALUES (?, ?, 'wnam-1', 'user', 'community', ?, ?, ?)`).run(principal, `withdraw-${n}`, owner, `${n}`.padStart(64, '7'), owner);
    const [from, target, stranger] = [`lnk_${ids.ulid()}`, `lnk_${ids.ulid()}`, `lnk_${ids.ulid()}`];
    await node(from, alice, 1); await node(target, alice, 2); await node(stranger, bob, 3);
    await real.prepare(`INSERT INTO link_send_keys (node_id, public_key, key_thumbprint) VALUES (?, '{}'::jsonb, 'x')`).run(target);
    const tokens = new Map([['from', from], ['target', target], ['stranger', stranger]]);
    const send = router({ nodeGuard: (req, res, next) => {
        const principal = tokens.get(req.headers.authorization);
        if (!principal) return res.status(401).end();
        req.principal = { sub: `link:${principal}` }; next();
    }, requireAuth: (req, res, next) => {
        if (req.headers.authorization !== 'alice-session') return res.status(401).end();
        req.user = { id: 9411, subject_id: alice }; next();
    } });
    const app = express(); Object.assign(app.locals, { db });
    app.use('/send', send.self);
    app.use('/me/send', send.web);
    const server = http.createServer(app);
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const go = (path, token, method = 'GET', body) => fetch(base + path, {
        method, headers: { authorization: token, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const call = (url, token, method, body) => go('/send' + url, token, method, body);
    const page = (url, method, body, token = 'alice-session') => go('/me/send' + url, token, method, body);
    const envelope = Buffer.from('opaque Locker bytes').toString('base64');
    const sendOne = async () => {
        const res = await call('/', 'from', 'POST', { target_node: target, envelope });
        assert.equal(res.status, 201);
        return (await res.json()).id;
    };
    const stored = (id) => real.prepare('SELECT state, envelope, accepted_at FROM link_send_items WHERE id = ?').get(id);
    try {
        // The machine that sent it withdraws it: the receiver no longer sees it and cannot take it.
        const first = await sendOne();
        assert.equal((await (await call('/inbox', 'target')).json()).items.length, 1);
        assert.equal((await call(`/${first}`, 'stranger', 'DELETE')).status, 404, 'another owner\'s machine cannot withdraw it');
        assert.equal((await call(`/${first}`, 'target', 'DELETE')).status, 404, 'the receiving machine cannot withdraw it');
        assert.equal((await page(`/${first}`, 'DELETE')).status, 404, 'the page cannot withdraw what a machine sent');
        assert.equal((await stored(first)).state, 'pending', 'a refused withdraw changes nothing');
        let res = await call(`/${first}`, 'from', 'DELETE');
        assert.equal(res.status, 200, 'the sender withdraws a waiting item');
        const withdrawn = await res.json();
        assert.equal(withdrawn.state, 'withdrawn');
        assert.equal((await (await call('/inbox', 'target')).json()).items.length, 0, 'the receiver no longer lists it');
        assert.equal((await call(`/${first}/accept`, 'target', 'POST')).status, 404, 'the receiver cannot accept it');
        assert.equal((await call(`/${first}/decline`, 'target', 'POST')).status, 404, 'nor decline it');
        assert.equal((await call(`/${first}/complete`, 'target', 'POST')).status, 404, 'nor mark it saved');
        assert.equal((await stored(first)).envelope, '', 'the relay drops the ciphertext at once');
        res = await call(`/${first}`, 'from', 'DELETE');
        assert.equal(res.status, 200, 'withdrawing again after a lost reply answers the same');
        assert.deepEqual(await res.json(), withdrawn);
        const out = (await (await call('/outbox', 'from')).json()).items.find((i) => i.id === first);
        assert.equal(out.state, 'withdrawn', 'the sender\'s list says it was withdrawn');

        // An accept and a withdraw at the same moment: whichever writes first decides, and the other is told.
        const raced = await sendOne();
        hook = { match: /SET accepted_at/, run: async () => {
            assert.equal((await call(`/${raced}`, 'from', 'DELETE')).status, 200);
        } };
        res = await call(`/${raced}/accept`, 'target', 'POST');
        assert.equal(hook, null, 'the withdraw landed inside the accept');
        assert.equal(res.status, 404, 'an accept that loses to the withdraw gets no ciphertext');
        assert.equal((await stored(raced)).accepted_at, null, 'and is not recorded as accepted');
        const raced2 = await sendOne();
        hook = { match: /SET state = 'withdrawn'/, run: async () => {
            assert.equal((await call(`/${raced2}/accept`, 'target', 'POST')).status, 200);
        } };
        res = await call(`/${raced2}`, 'from', 'DELETE');
        assert.equal(hook, null, 'the accept landed inside the withdraw');
        assert.equal(res.status, 409, 'a withdraw that loses to the accept says the other machine took it');
        assert.equal((await res.json()).code, 'send.already_accepted');
        assert.equal((await call(`/${raced2}/complete`, 'target', 'POST')).status, 204, 'the receiver still finishes');
        assert.equal((await call(`/${raced2}`, 'from', 'DELETE')).status, 409, 'a saved item cannot be withdrawn');

        // Declined, expired, and a row written before this change (accepted by the old two-step accept).
        const declined = await sendOne();
        assert.equal((await call(`/${declined}/decline`, 'target', 'POST')).status, 204);
        res = await call(`/${declined}`, 'from', 'DELETE');
        assert.equal(res.status, 409);
        assert.equal((await res.json()).code, 'send.already_declined');
        const expired = await sendOne();
        await real.prepare("UPDATE link_send_items SET expires_at = now() - interval '1 minute' WHERE id = ?").run(expired);
        assert.equal((await call(`/${expired}`, 'from', 'DELETE')).status, 404, 'an expired item is gone, not withdrawn');
        const old = await sendOne();
        await real.prepare('UPDATE link_send_items SET accepted_at = now() WHERE id = ?').run(old);
        assert.equal((await call(`/${old}`, 'from', 'DELETE')).status, 409, 'an item accepted before this release stays accepted');
        assert.equal((await call(`/${old}/complete`, 'target', 'POST')).status, 204);
        assert.equal((await call('/nope', 'from', 'DELETE')).status, 404);

        // A finished upload that was withdrawn: finishing again does not hand back the item as sent.
        res = await call('/upload', 'from', 'POST', { target_node: target, bytes: Buffer.byteLength(envelope) });
        const upload = await res.json();
        assert.equal((await call(`/upload/${upload.id}/0`, 'from', 'PUT', { chunk: envelope })).status, 200);
        const finished = await (await call(`/upload/${upload.id}/finish`, 'from', 'POST', {})).json();
        const parts = () => real.prepare('SELECT COUNT(*) AS n FROM link_send_chunks WHERE upload_id = ?').get(upload.id);
        assert.equal(Number((await parts()).n), 1, 'a finished upload keeps its parts for the finish retry');
        assert.equal((await call(`/${finished.id}`, 'from', 'DELETE')).status, 200);
        assert.equal(Number((await parts()).n), 0, 'a withdraw drops the upload\'s parts too: the relay keeps no ciphertext');
        res = await call(`/upload/${upload.id}/finish`, 'from', 'POST', {});
        assert.equal(res.status, 409, 'a late finish retry does not report a withdrawn item as sent');
        assert.equal((await res.json()).code, 'send.withdrawn');

        // The page withdraws what the page sent, and its list shows it.
        assert.equal((await page('/', 'DELETE')).status, 404);
        res = await page('/', 'POST', { target_node: target, envelope });
        assert.equal(res.status, 201);
        const fromPage = (await res.json()).id;
        assert.equal((await call(`/${fromPage}`, 'from', 'DELETE')).status, 404, 'a machine cannot withdraw what the page sent');
        assert.equal((await page(`/${fromPage}`, 'DELETE', undefined, 'nobody')).status, 401);
        assert.equal((await page(`/${fromPage}`, 'DELETE')).status, 200, 'the page withdraws its own waiting item');
        assert.equal((await page(`/${fromPage}`, 'DELETE')).status, 200);
        const listed = (await (await page('/')).json()).items.find((i) => i.id === fromPage);
        assert.equal(listed.state, 'withdrawn');

        // A withdrawn item frees its place in the queue.
        const waiting = Number((await real.prepare(`SELECT COUNT(*) AS n FROM link_send_items WHERE owner_subject = ?
            AND state = 'pending' AND completed_at IS NULL AND expires_at > now()`).get(alice)).n);
        for (let i = waiting; i < MAX_OWNER_ITEMS - 1; i++) {
            await real.prepare(`INSERT INTO link_send_items (id, owner_subject, sender_node, target_node, envelope, expires_at)
                VALUES (?, ?, ?, ?, 'AAAA', now() + interval '1 hour')`).run(`snd_${String(i).padStart(32, 'f')}`, alice, from, target);
        }
        const last = await sendOne();
        assert.equal((await call('/', 'from', 'POST', { target_node: target, envelope })).status, 429, 'the queue is full');
        assert.equal((await call(`/${last}`, 'from', 'DELETE')).status, 200);
        assert.equal((await call('/', 'from', 'POST', { target_node: target, envelope })).status, 201, 'withdrawing made room');
        console.log('link send withdraw: ok');
    } finally { await new Promise((ok) => server.close(ok)); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
