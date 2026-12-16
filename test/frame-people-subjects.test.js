'use strict';
// GET /api/frame/people/subjects?usernames= (12-16, the owner: "users are still missing their hats/equips/name effects …
// applies to user's names everywhere across all sites"): openvibe-shared items.js asks here for the subject of a name a
// page knows only by its username, then dresses it. Public and cached; unknown, banned, deleted, merged and anonymous
// people are left out; names are matched without case; 1 to 100.
//   node --import ./test/helpers/pg-preload.mjs test/frame-people-subjects.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');

(async () => {
    const db = getDb();
    await require('../server/identity/principals').ensureSchema(db);
    const sub = (n) => `usr_01KKT9AC60KM7CRTB3WN1Z8P${String(n).padStart(2, '0')}`;
    const add = (id, username, extra = '') => db.prepare(`INSERT INTO users (id, username, display_name, subject_id, password_hash${extra ? `, ${extra}` : ''}) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'x'${extra ? ', 1' : ''})`)
        .run(id, username, username, sub(id));
    await add(71, 'Alex');
    await add(72, 'maticus');
    await add(73, 'banned_one', 'is_banned');
    await add(74, 'anon_one', 'is_anon');
    const svc = await createFrameService(db, { services: { inventory: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null, {});
    const app = express();
    app.use('/api/frame', svc.router);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/frame/people/subjects`;
    try {
        let r = await fetch(`${base}?usernames=alex,Maticus,nobody,banned_one,anon_one`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'every site may ask');
        assert.match(r.headers.get('cache-control'), /public, max-age=300/);
        const d = await r.json();
        assert.deepStrictEqual(d.subjects, { alex: sub(71), maticus: sub(72) }, 'case aside; unknown, banned and anonymous left out');
        r = await fetch(`${base}?usernames=`);
        assert.strictEqual(r.status, 400, 'at least one name');
        r = await fetch(`${base}?usernames=${encodeURIComponent("x'); DROP TABLE users;--")}`);
        assert.strictEqual(r.status, 400, 'only username shapes');
        const many = Array.from({ length: 150 }, (_, i) => `u${i}`).join(',');
        r = await fetch(`${base}?usernames=${many}`);
        assert.strictEqual(r.status, 200, 'more than 100: the first 100 are read');
        console.log('frame-people-subjects: usernames to subjects for the names everywhere, public, cached, people only');
    } finally { server.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
