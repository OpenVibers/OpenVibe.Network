'use strict';
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createAvatarService } = require('../server/profile/avatar');
const pictures = require('../server/profile/pictures');
const { makeRequireAuth } = require('../server/auth/session');

(async () => {
    const db = getDb();
    const subject = 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RM';
    const A = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RN', B = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RP', C = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RQ';
    const media = (id) => `https://openvibe.media/o/${id}`;
    await db.prepare("INSERT INTO users (id, username, display_name, password_hash, subject_id, email) VALUES (71, 'publicface', 'PublicFace', 'x', ?, 'private@example.test'), (72, 'reader', 'Reader', 'x', 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RS', NULL), (73, 'staff', 'Staff', 'x', 'usr_01KZK5GRQ088Y3CW1TMEF4Z4RT', NULL)").run(subject);
    await db.prepare("UPDATE users SET role = 'admin' WHERE id = 73").run();
    const keys = require('crypto').generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' });
    const config = { jwt: { issuer: 'https://openvibe.network' }, services: {} };
    const token = (id, extra = {}) => require('jsonwebtoken').sign({ sub: String(id), role: id === 73 ? 'admin' : 'user', ...extra }, keys.privateKey, { algorithm: 'RS256', issuer: config.jwt.issuer, expiresIn: '1h' });
    const requireAuth = makeRequireAuth(async () => ({ db, publicKey, config }));
    let state = 'image', duringRead = null, heads = 0;
    const fetchImage = async (url, opts) => {
        assert.equal(opts.method, 'HEAD', 'publication checks metadata without copying bytes');
        heads++;
        assert.ok(url.startsWith('https://openvibe.media/o/'));
        if (duringRead) { const fn = duringRead; duringRead = null; await fn(); }
        if (state === 'offline') throw new Error('unavailable');
        return { ok: ['image', 'html'].includes(state), status: state === 'server-error' ? 503 : state === 'gone' ? 404 : 200, headers: new Headers({ 'content-type': state === 'html' ? 'text/html' : 'image/png' }) };
    };
    const avatar = createAvatarService({ db, config, requireAuth });
    // Review of 8d94a093, point 3: the same avatar route over a database that runs `between` after the avatar write
    // (the audit row is written between it and the feed row), as a concurrent request would.
    let between = null;
    const raced = Object.assign(Object.create(db), { prepare(sql) {
        const st = db.prepare(sql);
        if (!/^INSERT INTO audit_log/.test(sql)) return st;
        return Object.assign(Object.create(st), { run: async (...a) => { const fn = between; between = null; if (fn) await fn(); return st.run(...a); } });
    } });
    const racedAvatar = createAvatarService({ db: raced, config, requireAuth });
    const app = express(); app.use(express.json());
    app.use('/pictures', pictures.createPictureRoutes({ db, requireAuth, fetchImpl: fetchImage }));
    app.use('/avatar', avatar.api);
    const feed = require('../server/feed/api').createFeedApi({ db, config, startCollectors: false,
        fetchImpl: async (url, opts) => String(url).startsWith('https://openvibe.media/o/') ? fetchImage(url, opts) : new Response('{}', { headers: { 'content-type': 'application/json' } }) });
    app.use('/feed', feed.router);
    const server = app.listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (path, { method = 'GET', as, body } = {}) => {
        const headers = { 'content-type': 'application/json' };
        if (as) headers.authorization = `Bearer ${as}`;
        const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, headers: res.headers, body: await res.json() };
    };
    const cards = () => db.prepare("SELECT * FROM feed_items WHERE source_service='network' AND source_type='avatar'").all();
    const list = async () => (await call('/pictures')).body.pictures;
    try {
        assert.equal((await call('/avatar/sharing', { as: token(71) })).body.share, true, 'public-feed sharing starts on');
        await avatar.apply(71, 'stale', media(A), 'network');
        let out = await call('/pictures/' + A);
        assert.equal(out.status, 200);
        assert.match(out.headers.get('cache-control'), /no-store/);
        assert.deepStrictEqual(Object.keys(out.body).sort(), ['at', 'name', 'object_id', 'page', 'ref', 'subject', 'url']);
        assert.equal(out.body.name, 'PublicFace');
        assert.equal(out.body.url, media(A));
        assert.deepStrictEqual(out.body.ref, { service: 'network', type: 'avatar', id: A });
        assert.equal((await cards())[0].source_id, out.body.ref.id, 'feed and Pics share the original interaction ref');
        assert.equal((await list()).length, 1);
        for (const route of ['/feed?limit=20', '/feed/wall?limit=20', '/feed/search?q=PublicFace']) {
            heads = 0;
            const answer = await call(route);
            assert.equal(answer.status, 200);
            // Review of 8d94a093, point 5: one Media check per picture per answer, not one per pass.
            assert.equal(heads, 1, `${route} asks Media once for its one picture`);
            assert.equal(answer.body.items.length, 1, route);
            assert.equal(answer.body.items[0].url, `https://openvibe.pics/faces/${A}`);
            // A signed-out answer holding the picture is kept by no cache (withdrawal is immediate); a person's stays private.
            assert.equal(answer.headers.get('cache-control'), 'no-store', `${route} signed out with a shared picture is no-store`);
            const own = await call(route, { as: token(72) });
            assert.equal(own.body.items.length, 1, route);
            assert.equal(own.headers.get('cache-control'), 'private, no-store', `${route} signed in stays private, no-store`);
        }
        heads = 0;
        assert.equal((await call('/feed/examples')).headers.get('cache-control'), 'no-store', 'examples read the picture too');
        assert.equal(heads, 1, 'examples ask Media once for its one picture');
        assert.equal((await call(`/feed/items/ref?service=network&type=avatar&id=${A}`)).status, 200);
        assert.equal((await call('/pictures?by=usr_01KZK5GRQ088Y3CW1TMEF4Z4RS')).body.pictures.length, 0);
        assert.equal((await call('/pictures?by=bad')).status, 400);
        for (state of ['gone', 'html']) {
            assert.equal((await list()).length, 0, 'Media takedown or a non-image removes discovery');
            assert.equal((await call('/pictures/' + A)).status, 404);
            assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0, 'the feed fails closed too');
        }
        for (state of ['offline', 'server-error']) {
            assert.equal((await call('/pictures')).status, 503, 'an outage is not an empty gallery');
            assert.equal((await call('/pictures/' + A)).status, 503, 'an outage is not a deleted picture');
            assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0, 'the feed still hides an unconfirmed image');
        }
        state = 'image';
        for (const as of [undefined, token(72), token(71, { typ: 'service', actor_type: 'service' })]) {
            assert.ok([401, 404].includes((await call('/pictures/' + A, { method: 'DELETE', as })).status));
        }
        assert.equal((await list()).length, 1, 'refused withdrawals change nothing');
        assert.equal((await call('/avatar/sharing', { method: 'PUT', as: token(71), body: { share: 'false' } })).status, 400);
        assert.equal((await call('/avatar/sharing', { method: 'PUT', as: token(71), body: { share: false } })).status, 200);
        assert.equal((await list()).length, 0, 'opting out withdraws the current picture from both places');
        assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0);
        for (const route of ['/feed?limit=20', '/feed/wall?limit=20', '/feed/search?q=PublicFace', '/feed/examples']) {
            const answer = await call(route);
            if (answer.body.items) assert.equal(answer.body.items.length, 0, route);
            assert.equal(answer.headers.get('cache-control'), 'public, max-age=30', `${route} without a shared picture keeps the feed's public cache`);
        }
        assert.equal((await call(`/feed/items/ref?service=network&type=avatar&id=${A}`)).status, 404, 'Community sees the same withdrawal');
        await avatar.apply(71, '', media(B), 'network');
        assert.equal((await list()).length, 0, 'the preference persists for the next picture');
        assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 1, 'future opted-out pictures keep the existing Network-only feed behavior');
        await call('/avatar/sharing', { method: 'PUT', as: token(71), body: { share: true } });
        assert.equal((await list()).length, 0, 'opting back in does not backfill a picture');
        await avatar.apply(71, '', media(C), 'network');
        assert.equal((await list()).length, 1);
        await call('/pictures/' + C, { method: 'DELETE', as: token(71) });
        assert.equal((await list()).length, 0, 'the owner removes both public placements');
        await avatar.apply(71, '', null, 'network');
        await avatar.apply(71, '', media(C), 'network');
        assert.equal((await list()).length, 0, 'selecting a withdrawn object again never republishes it');

        // Review of 8d94a093, point 3: an opt-out that lands after the avatar write read "share on" and before the feed
        // row is written withdraws this picture from both places; the feed keeps no card linking to a Pics page that 404s.
        const E = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RV';
        let optedOut = null;
        between = async () => { optedOut = await call('/avatar/sharing', { method: 'PUT', as: token(71), body: { share: false } }); };
        await racedAvatar.apply(71, '', media(E), 'network');
        assert.equal(optedOut && optedOut.status, 200, 'the opt-out ran between the avatar write and the feed row');
        assert.equal((await list()).length, 0);
        assert.equal((await call('/pictures/' + E)).status, 404);
        for (const route of ['/feed?limit=20', '/feed/wall?limit=20', '/feed/search?q=PublicFace']) {
            assert.deepStrictEqual((await call(route)).body.items, [], `${route} has no card for a picture withdrawn by the opt-out`);
        }
        assert.equal((await call(`/feed/items/ref?service=network&type=avatar&id=${E}`)).status, 404);
        assert.deepStrictEqual((await cards()).filter((c) => c.visibility === 'public'), [], 'no public avatar row is left');
        await call('/avatar/sharing', { method: 'PUT', as: token(71), body: { share: true } });
        assert.equal((await list()).length, 0, 'opting back in does not republish it');
        assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0);
        // The other states the row lock reads again: a private profile between the two writes leaves no row to resurrect.
        const F = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RY';
        between = () => db.prepare('UPDATE users SET profile_public = 0 WHERE id = 71').run();
        await racedAvatar.apply(71, '', media(F), 'network');
        await db.prepare('UPDATE users SET profile_public = 1 WHERE id = 71').run();
        assert.equal((await list()).length, 0, 'making the profile public again does not bring the picture back');
        assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0);

        // Every account writer reaches the database trigger, not just the profile form.
        // Review of 8d94a093, point 4: is_test too; clearing the flag does not bring back the picture.
        for (const [column, value, reset] of [['profile_public', 0, 1], ['is_banned', 1, 0], ['is_test', 1, 0], ['deleted_at', new Date().toISOString(), null], ['merged_into', 72, null]]) {
            const id = 'med_' + String(Math.random()).slice(2).padEnd(26, '0');
            await avatar.apply(71, '', media(id), 'network');
            assert.equal((await list()).length, 1);
            if (column === 'deleted_at') await db.prepare("UPDATE username_registry SET state = 'reserved', reserved_at = ?, expires_at = ? WHERE user_id = 71 AND state = 'active'").run(Date.now(), Date.now() + 86400000);
            await db.prepare(`UPDATE users SET ${column} = ? WHERE id = 71`).run(value);
            assert.equal((await list()).length, 0, `${column} withdraws the picture`);
            assert.equal((await pictures.filterVisible(db, await cards(), fetchImage)).length, 0);
            if (column === 'deleted_at') await db.prepare("UPDATE username_registry SET state = 'active', reserved_at = NULL, expires_at = NULL WHERE user_id = 71 AND canonical = 'publicface'").run();
            await db.prepare(`UPDATE users SET ${column} = ? WHERE id = 71`).run(reset);
            assert.equal((await list()).length, 0, 'restoring the account never resurrects the picture');
        }
        await avatar.apply(71, '', media('med_01KZK5GRQ088Y3CW1TMEF4Z4RX'), 'network');
        assert.equal((await call('/pictures/med_01KZK5GRQ088Y3CW1TMEF4Z4RX', { method: 'DELETE', as: token(73) })).status, 200, 'current staff can take down both placements');
        assert.equal((await list()).length, 0);

        // The migration itself (legacy keys, stale and private rows) is test/profile-pictures-migration.test.js.
        const D = 'med_01KZK5GRQ088Y3CW1TMEF4Z4RW';
        await avatar.apply(71, '', media(D), 'network');
        out = await call('/pictures/' + D);
        assert.equal(out.status, 200);
        duringRead = () => db.prepare('UPDATE users SET profile_public = 0 WHERE id = 71').run();
        assert.equal((await call('/pictures/' + D)).status, 404, 'a withdrawal while Media answers cannot return a stale public snapshot');
        await db.prepare('DELETE FROM users WHERE id = 71').run();
        assert.equal((await cards()).length, 0, 'account erasure leaves no avatar feed reference');
        console.log('One Media object, persistent opt-out, session ownership, one Media check per answer and immediate withdrawal pass');
    } finally { feed.stop(); await new Promise((r) => server.close(r)); }
})().catch((e) => { console.error(e); process.exit(1); });
