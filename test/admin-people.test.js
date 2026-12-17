'use strict';
// UI note #495 (12-11): Admin → AI showed raw usr_ ids in "Charge Credits for these people first" and "Try Balance first".
// GET /api/admin/people names the ids a setting holds (owner only, never an email) and finds one @username's id; the
// page shows each chip as @name and lets the owner add a person by @name.
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const OWNER = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    process.env.OWNER_SUBJECT = OWNER;
    const MIRA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPZ';
    await db.prepare("INSERT INTO users (id, username, display_name, email, password_hash, subject_id, role) VALUES (1, 'alex', 'Alex', 'owner@example.test', 'x', ?, 'admin')").run(OWNER);
    await db.prepare("INSERT INTO users (id, username, display_name, email, password_hash, subject_id, role) VALUES (3, 'mira', NULL, 'mira@example.test', 'x', ?, 'user')").run(MIRA);
    const createAdminRoutes = require('../server/admin/routes');
    const owner = await db.prepare('SELECT * FROM users WHERE id = 1').get();
    const app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRoutes(db, {}, {}, (req, res, next) => { req.user = owner; next(); }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/api/admin`;
    try {
        let r = await fetch(`${base}/people?subjects=${OWNER},${MIRA},usr_bad,notanid`);
        assert.strictEqual(r.status, 200);
        let d = await r.json();
        const names = d.people.map((p) => p.username).sort();
        assert.deepStrictEqual(names, ['alex', 'mira'], 'the two ids are named; the malformed ones are ignored');
        assert.ok(!JSON.stringify(d).includes('@example.test'), 'never an email');
        assert.strictEqual(d.people.find((p) => p.username === 'alex').display_name, 'Alex');
        r = await fetch(`${base}/people?username=${encodeURIComponent('@Mira')}`);
        d = await r.json();
        assert.deepStrictEqual(d.people.map((p) => p.subject_id), [MIRA], 'an @username finds its id, whatever the case');
        r = await fetch(`${base}/people?username=nobody`);
        assert.deepStrictEqual((await r.json()).people, []);
        // The page asks for names after it draws the cards, and adds a person by @name.
        const page = fs.readFileSync(path.join(__dirname, '..', 'public/js/admin/ai.js'), 'utf8');
        assert.match(page, /paiNamePeople\(box\);/, 'the cards ask for the names');
        assert.match(page, /\/api\/admin\/people\?username=/, '@name adds a person');
        console.log('admin-people: usr_ ids named for the owner (no emails), @name finds an id, the page uses both');
    } finally {
        await new Promise((r) => server.close(r));
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
