'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');
(async () => {
    const db = getDb();
    await require('../server/identity/principals').ensureSchema(db);
    const subject = n => `usr_01JZ0000000000000000000A${String(n).padStart(2, '0')}`;
    for (let n = 1; n <= 5; n++) {
        await db.prepare(`INSERT INTO users (id, username, display_name, subject_id, password_hash, deleted_at) OVERRIDING SYSTEM VALUE VALUES (?, ?, ?, ?, 'unused', ?)`).run(800 + n, `person${n}`, `Person${n}`, subject(n), n === 4 ? '2026-12-26' : null);
    }
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = 802').run();
    await db.prepare('UPDATE users SET is_anon = 1 WHERE id = 803').run();
    await db.prepare('UPDATE users SET merged_into = 801 WHERE id = 805').run();
    let reads = 0;
    const inventory = http.createServer((req, res) => {
        reads++;
        const subjects = new URL(req.url, 'http://localhost').searchParams.get('subjects').split(',');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ equipped: subjects.map(s => ({ subject: s, username: 'upstream', display_name: 'Upstream', slots: {} })) }));
    });
    await new Promise(resolve => inventory.listen(0, '127.0.0.1', resolve));
    const svc = await createFrameService(db, { services: { inventory: { internalUrl: `http://127.0.0.1:${inventory.address().port}` }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null, {});
    const app = express(); app.use('/api/frame', svc.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    try {
        const url = `http://127.0.0.1:${server.address().port}/api/frame/items/equipped?subjects=${[1, 2, 3, 4, 5, 6].map(subject).join(',')}`;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('access-control-allow-origin'), '*');
        assert.equal(response.headers.get('cache-control'), 'public, max-age=30');
        const body = await response.json();
        assert.deepEqual(body.equipped[0], { subject: subject(1), username: 'person1', display_name: 'Person1', slots: {} }, 'only public identity fields join the equipped set');
        for (const set of body.equipped.slice(1)) assert.deepEqual(Object.keys(set).sort(), ['slots', 'subject'], 'unavailable people disclose no spelling');
        assert.deepEqual(await (await fetch(url)).json(), body);
        assert.equal(reads, 1, 'same request and cache as equipped items');
        console.log('Equipped items include eligible public display spelling in one cached response');
    } finally { server.close(); inventory.close(); }
})().catch(error => { console.error(error); process.exit(1); });
