'use strict';
// Community themes (roadmap WS-E task 2): a submission is pending and private to its author until an
// admin approves it; the catalog shows approved themes only; theme values are allow-listed (only the
// shared token names, only colours, numbers, lengths and shadows); a theme exports as an
// openvibe-theme@1 file and imports as a new submission; custom overrides are cleaned the same way; display preferences
// (text size, motion, seasonal themes) are allow-listed too.
//   node test/themes-review.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-themes-'));
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (1, 'ann', 'x', 'user'), (2, 'bob', 'x', 'user'), (3, 'boss', 'x', 'admin')").run();
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const { signToken } = require('../server/auth/routes');
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const requireAdmin = (req, res, next) => (req.user && req.user.role === 'admin' ? next() : res.status(403).json({ error: 'admin only' }));
const themes = require('../server/themes/routes');
const app = express();
app.use(express.json());
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/api/themes', themes);
app.use('/api/admin/themes', requireAuth, requireAdmin, themes.reviewRouter());
const server = http.createServer(app);
const token = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, p, { body, as } = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${await token(as)}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, headers: r.headers, body: await r.json().catch(() => null) }));
    await db.prepare("INSERT INTO themes (id, name, slug, mode, variables, is_builtin, is_public) VALUES ('vibe', 'Vibe', 'vibe', 'dark', '{\"--accent\":\"#5b7cfa\"}', 1, 1) ON CONFLICT DO NOTHING").run();

    // ── Values are allow-listed ──
    const good = { '--accent': '#ff6a3d', '--bg-primary': '#101010', '--accent-rgb': '255, 106, 61', '--shadow': '0 8px 24px rgba(0, 0, 0, .4)' };
    for (const [bad, why] of [[{ '--accent': 'url(https://evil.example/t.png)' }, 'url()'], [{ '--accent': 'red; } body { display: none' }, 'break-out'], [{ '--accent': 'var(--x)' }, 'var()'], [{ '--made-up': '#fff' }, 'unknown token']]) {
        const r = await call('POST', '/api/themes', { as: 1, body: { name: 'Bad', slug: `bad-${why.replace(/\W/g, '')}`, variables: bad } });
        assert.strictEqual(r.status, 422, `${why} is refused`);
    }

    // ── A submission is pending and private to its author ──
    let r = await call('POST', '/api/themes', { as: 1, body: { name: 'Ember Night', slug: 'ember-night', variables: good, tags: ['warm', 'Bad Tag!'] } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.review, 'approved');
    assert.deepStrictEqual(r.body.theme.tags, ['warm'], 'tags are cleaned');
    assert.ok((await call('GET', '/api/themes')).body.themes.some((t) => t.slug === 'ember-night'), 'valid values appear automatically');
    assert.strictEqual((await call('GET', '/api/themes/ember-night', { as: 2 })).status, 200, 'visible after validation');
    assert.strictEqual((await call('GET', '/api/themes/ember-night')).status, 200, 'and to visitors');
    assert.strictEqual((await call('GET', '/api/themes/ember-night', { as: 1 })).status, 200, 'the author sees it');
    assert.strictEqual((await call('PUT', '/api/themes/me', { as: 1, body: { theme_id: 'ember-night' } })).status, 200, 'the author can use it now');
    assert.strictEqual((await call('PUT', '/api/themes/me', { as: 2, body: { theme_id: 'ember-night' } })).status, 200, 'anyone can use a valid theme');
    assert.strictEqual((await call('GET', '/api/themes/me/submissions', { as: 1 })).body.themes[0].review_status, 'approved');

    // ── Export and import ──
    r = await call('GET', '/api/themes/ember-night/export', { as: 1 });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /ember-night\.openvibe-theme\.json/);
    assert.strictEqual(r.body.format, 'openvibe-theme@1');
    const file = { ...r.body, slug: 'ember-night-copy', name: 'Ember Night Copy' };
    assert.strictEqual((await call('POST', '/api/themes/import', { as: 2, body: { ...file, format: 'something-else' } })).status, 400);
    r = await call('POST', '/api/themes/import', { as: 2, body: file });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    assert.strictEqual(r.body.review, 'approved', 'an import is a submission like any other');

    // ── Review ──
    assert.strictEqual((await call('GET', '/api/admin/themes', { as: 1 })).status, 403, 'admins only');
    r = await call('GET', '/api/admin/themes', { as: 3 });
    assert.deepStrictEqual(r.body.themes, [], 'validation leaves no manual approvals');
    assert.strictEqual((await call('POST', '/api/admin/themes/community-ember-night-copy/review', { as: 3, body: { decision: 'reject' } })).status, 400, 'a rejection says why');
    r = await call('POST', '/api/admin/themes/community-ember-night-copy/review', { as: 3, body: { decision: 'reject', note: 'a copy of ember-night', from: 'approved' } });
    assert.strictEqual(r.body.theme.review_status, 'rejected');
    r = await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'approve' } });
    assert.strictEqual(r.status, 409, 'the old approval form is stale');
    assert.ok((await call('GET', '/api/themes')).body.themes.some((t) => t.slug === 'ember-night'), 'approved: in the catalog');
    assert.strictEqual((await call('GET', '/api/themes/ember-night', { as: 2 })).status, 200);
    assert.strictEqual((await call('GET', '/api/themes/ember-night-copy', { as: 3 })).status, 404, 'rejected stays private');
    assert.strictEqual((await call('POST', '/api/admin/themes/vibe/review', { as: 3, body: { decision: 'reject', note: 'x' } })).status, 404, 'built-ins are not reviewed');

    // take-down: an approved theme can still be taken back by an admin who says it is the approved one they mean
    // (`from`); a stale card that still thinks it is pending cannot flip it (409), and nothing changes then.
    r = await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'reject', note: 'stale card' } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'theme.already_decided'], 'a pending-era card does not take it down');
    assert.ok((await call('GET', '/api/themes')).body.themes.some((t) => t.slug === 'ember-night'), 'still public after the stale try');
    r = await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'reject', note: 'its name names a person', from: 'approved' } });
    assert.deepStrictEqual([r.status, r.body.theme && r.body.theme.review_status, r.body.theme && Number(r.body.theme.is_public)], [200, 'rejected', 0], 'an approved theme is taken down');
    assert.ok(!(await call('GET', '/api/themes')).body.themes.some((t) => t.slug === 'ember-night'), 'taken down: not in the catalog');
    assert.strictEqual((await call('GET', '/api/themes/ember-night', { as: 2 })).status, 404, 'taken down: private to its author again');
    r = await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'reject', note: 'again', from: 'approved' } });
    assert.strictEqual(r.status, 409, 'a retried take-down changes nothing');
    assert.strictEqual((await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'approve', from: 'nonsense' } })).status, 400);
    r = await call('POST', '/api/admin/themes/community-ember-night/review', { as: 3, body: { decision: 'approve', from: 'rejected' } });
    assert.deepStrictEqual([r.status, r.body.theme.review_status], [200, 'approved'], 'and approved again on purpose');

    // ── Custom overrides are cleaned the same way; the pending limit holds ──
    assert.strictEqual((await call('PUT', '/api/themes/me', { as: 2, body: { theme_id: 'vibe', custom_variables: { '--accent': 'url(x)' } } })).status, 422);
    r = await call('PUT', '/api/themes/me', { as: 2, body: { theme_id: 'vibe', custom_variables: { '--accent': '#00ff88' } } });
    assert.deepStrictEqual(r.body.custom_variables, { '--accent': '#00ff88' });
    for (let i = 0; i < 5; i++) await call('POST', '/api/themes', { as: 2, body: { name: `Try ${i}`, slug: `try-${i}`, variables: good } });
    assert.strictEqual((await call('POST', '/api/themes', { as: 2, body: { name: 'One more', slug: 'one-more', variables: good } })).status, 429, 'at most five waiting');

    // A retired theme name (Live's imported 'campfire', never a Network theme) answers with the built-in it became, not a
    // 404 on every page of the people whose preferences still name it.
    await db.prepare("INSERT INTO themes (id, name, slug, mode, variables, is_builtin, is_public) VALUES ('ember', 'Ember', 'ember', 'dark', '{\"--accent\":\"#f97316\"}', 1, 1) ON CONFLICT DO NOTHING").run();
    const old = await fetch(`${base}/api/themes/campfire`, { redirect: 'manual' });
    assert.deepStrictEqual([old.status, old.headers.get('location')], [301, '/api/themes/ember']);
    r = await call('GET', '/api/themes/campfire');
    assert.deepStrictEqual([r.status, r.body.theme.slug], [200, 'ember'], 'followed, it is the ember theme');
    assert.strictEqual((await call('GET', '/api/themes/no-such-theme')).status, 404, 'an unknown name is still a 404');

    // ── Display preferences follow the account; only known keys and values are kept ──
    r = await call('PUT', '/api/themes/me/display', { as: 2, body: { text: '112', motion: 'reduced', seasonal: 'off', contrast: 'more', font: 'readable', colors: 'cb-safe', oled: 'on', colour: 'red' } });
    const display = { motion: 'reduced', text: '112', seasonal: 'off', contrast: 'more', font: 'readable', colors: 'cb-safe', oled: 'on' };
    assert.deepStrictEqual(r.body.display, display, 'comfort settings are kept, an unknown key is not');
    assert.deepStrictEqual((await call('GET', '/api/themes/me/active', { as: 2 })).body.display, display, 'saved comfort settings follow the account');
    r = await call('PUT', '/api/themes/me/display', { as: 2, body: { contrast: 'more', font: 'comic-sans' } });
    assert.deepStrictEqual(r.body.display, { contrast: 'more' }, 'an invalid font is dropped');
    r = await call('PUT', '/api/themes/me/display', { as: 2, body: { seasonal: 'maybe' } });
    assert.ok(!('seasonal' in (r.body.display || {})), 'only on or off');
    r = await call('PUT', '/api/themes/me/display', { as: 2, body: { scheme: 'auto' } });
    assert.strictEqual(r.body.display.scheme, 'auto', 'Auto (light or dark by the device) follows the account');
    assert.strictEqual((await call('PUT', '/api/themes/me/display', { as: 2, body: { scheme: 'sepia' } })).body.display.scheme, undefined, 'only manual or auto');
    // Icons (openvibe-shared 4.71.0, plan L56): auto, line or solid follows the account.
    r = await call('PUT', '/api/themes/me/display', { as: 2, body: { icons: 'solid' } });
    assert.strictEqual(r.body.display.icons, 'solid', 'a person who prefers solid icons keeps that on every site');
    assert.strictEqual((await call('GET', '/api/themes/me/active', { as: 2 })).body.display.icons, 'solid');
    assert.strictEqual((await call('PUT', '/api/themes/me/display', { as: 2, body: { icons: 'outline' } })).body.display.icons, undefined, 'only auto, line or solid');
    // Motion (openvibe-shared 4.183.0): auto, full, reduced or off follows the account, and each one reads back.
    for (const motion of ['auto', 'full', 'reduced', 'off']) {
        r = await call('PUT', '/api/themes/me/display', { as: 2, body: { motion } });
        assert.strictEqual(r.body.display.motion, motion, `motion ${motion} is kept`);
        assert.strictEqual((await call('GET', '/api/themes/me/active', { as: 2 })).body.display.motion, motion, `motion ${motion} reads back`);
    }
    assert.strictEqual((await call('PUT', '/api/themes/me/display', { as: 2, body: { motion: 'calm' } })).body.display.motion, undefined, 'only auto, full, reduced or off');

    // ── The site switcher's pinned and recent sites follow the account (migration 0029) ──
    r = await call('GET', '/api/themes/me/sites', { as: 2 });
    assert.deepStrictEqual(r.body, { pinned: [], recent: [] }, 'nothing yet');
    for (const site of ['live', 'chat', 'live', 'tools']) r = await call('POST', '/api/themes/me/sites/visit', { as: 2, body: { site } });
    assert.deepStrictEqual(r.body.recent, ['tools', 'live', 'chat'], 'newest first, each site once');
    r = await call('PUT', '/api/themes/me/sites', { as: 2, body: { pinned: ['design', 'design', 'Bad Id', 'games'] } });
    assert.deepStrictEqual(r.body, { pinned: ['design', 'games'], recent: ['tools', 'live', 'chat'] }, 'pins are clean ids; recent is kept');
    assert.deepStrictEqual((await call('GET', '/api/themes/me/sites', { as: 2 })).body.pinned, ['design', 'games'], 'pins follow the account');
    assert.strictEqual((await call('POST', '/api/themes/me/sites/visit', { as: 2, body: { site: '../x' } })).status, 400, 'only a site id');
    assert.strictEqual((await call('GET', '/api/themes/me/sites')).status, 401, 'yours only, signed in');
    for (let i = 0; i < 12; i++) r = await call('POST', '/api/themes/me/sites/visit', { as: 2, body: { site: `site${i}` } });
    assert.strictEqual(r.body.recent.length, 8, 'at most eight recent');

    // ── Seasons: what stands in for the default theme when, for apps and the SDK ──
    r = await call('GET', '/api/themes/seasons?date=2026-10-25');
    // openvibe-shared 4.588: New Year (12-31 → 01-01) wears winter's Frost and is listed beside the themes' seasons.
    assert.deepStrictEqual(r.body.seasons.map((x) => [x.id, x.theme, x.from, x.to]), [['halloween', 'halloween', '10-01', '10-31'], ['winter', 'frost', '12-01', '12-31'], ['new-year', 'frost', '12-31', '01-01']]);
    // openvibe-shared 4.12: a season names its light half too (Midnight Pumpkin ↔ Hayride).
    assert.deepStrictEqual(r.body.now, { id: 'halloween', name: 'Halloween', theme: 'halloween', light: 'hayride' });
    assert.strictEqual((await call('GET', '/api/themes/seasons?date=2026-11-05')).body.now, null);
    assert.strictEqual((await call('GET', '/api/themes/seasons?date=2026-12-24')).body.now.id, 'winter');
    assert.deepStrictEqual((await call('GET', '/api/themes/seasons?date=2026-12-31')).body.now, { id: 'new-year', name: 'New Year', theme: 'frost', light: 'snowfall' }, 'where winter and New Year meet, the later start wins');
    assert.strictEqual((await call('GET', '/api/themes/seasons?date=2027-01-01')).body.now.id, 'new-year', 'and it runs over New Year');
    const cat = (await call('GET', '/api/themes')).body.themes;
    const pumpkin = cat.find((t) => t.id === 'halloween');
    assert.ok(!pumpkin || (pumpkin.season && pumpkin.season.id === 'halloween'), 'a seasonal theme in the catalog says its season');
    assert.ok(cat.filter((t) => t.season).every((t) => ['halloween', 'hayride', 'frost', 'snowfall'].includes(t.id)), 'and only those (and their light halves)');

    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('themes review: all checks passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
})().catch(err => { console.error(err); process.exit(1); });
