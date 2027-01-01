'use strict';
// The avatar address draws a name's own picture (server/profile/faces.js), behind the setting faces (letters by
// default, names). Covers each kind of person (a public name, an own picture, an anon, a bot's name, banned, hidden,
// deleted, unknown), both settings, SVG and PNG (the avatar cache, one rasterising for two callers, none on the host),
// the ETag after a turn of the switch, a renamed account, the address version, and letters until Shared has faces.js.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createAvatarService, initialSvg } = require('../server/profile/avatar');
const faces = require('../server/profile/faces');
const { avatarUrl } = require('../server/profile/links');
const { renderPage } = require('../server/profile/public');

// openvibe-shared's faces + name-art when the pin has them; until then a stand-in with the same calls (and the same
// rules for whose name draws: not an own picture, a username of 3 to 24 letters, digits or _).
const STAND_IN = {
    faces: { nameOf: (p) => (p && !p.avatar_url && /^[A-Za-z0-9_]{3,24}$/.test(String(p.username || '')) ? p.username : null) },
    art: { art: (name, o) => `<svg xmlns="http://www.w3.org/2000/svg" width="${o.size}" height="${o.size}" viewBox="0 0 100 100" id="${o.id}" data-still="${!!o.still}"><rect width="100" height="100" fill="#${crypto.createHash('sha256').update(name).digest('hex').slice(0, 6)}"/></svg>` },
};
const LIB = faces.library() || STAND_IN;
const drawingOf = (name, size = 96) => LIB.art.art(name, { size, still: true, id: 'ova' });
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

(async () => {
    const db = getDb();
    const M = 'https://openvibe.media/o/med_01KZK5GRQ088Y3CW1TMEF4Z4RN';
    const S = { velvet: 'usr_01KZK5GRQ088Y3CW1TMEF4Z4R1', hidden: 'usr_01KZK5GRQ088Y3CW1TMEF4Z4R2' };
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, avatar_url, subject_id, profile_public, is_anon, is_banned) VALUES
        (11, 'VelvetComet', 'VelvetComet', 'x', NULL, ?, 1, 0, 0),
        (12, 'Pictured', 'Pictured', 'x', ?, NULL, 1, 0, 0),
        (13, 'anon_4242', 'anon_4242', 'x', NULL, NULL, 1, 1, 0),
        (14, 'BannedFox', 'BannedFox', 'x', NULL, NULL, 1, 0, 1),
        (15, 'HiddenOwl', 'HiddenOwl', 'x', NULL, ?, 0, 0, 0)`).run(S.velvet, M, S.hidden);
    await db.prepare("INSERT INTO users (id, username, display_name, password_hash, deleted_at) VALUES (16, 'GoneDeer', 'GoneDeer', 'x', '2026-12-01 00:00:00')").run();
    const setFaces = (v) => db.prepare("UPDATE site_settings SET value = ? WHERE key = 'faces'").run(v);

    // The setting is seeded letters, and reads letters while the installed Shared has no faces.js.
    assert.strictEqual(await db.getSetting('faces'), 'letters', 'the switch is seeded letters');
    await setFaces('names');
    assert.strictEqual(await faces.mode(db), faces.library() ? 'names' : 'letters', 'until the pin has faces.js the switch reads as letters');
    assert.strictEqual(await faces.mode(db, null), 'letters', 'no library: letters');
    await setFaces('letters');

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-avatar-faces-'));
    const rasterised = [];
    let rasterOn = true;
    const rasterise = async (svg, px) => { rasterised.push(px); await new Promise((r) => setTimeout(r, 30)); return rasterOn ? Buffer.concat([PNG, Buffer.from(`${px}:${svg.length}`)]) : null; };
    const drawings = faces.createFaces({ lib: LIB, cacheDir, rasterise });
    const svc = createAvatarService({ db, config: { services: {} }, requireAuth: (_q, _s, next) => next(), faces: drawings });
    const app = express(); app.use('/avatar', svc.pub);
    const srv = app.listen(0);
    const base = `http://127.0.0.1:${srv.address().port}/avatar/`;
    const get = async (p, headers = {}) => { const r = await fetch(base + p, { redirect: 'manual', headers }); return { r, body: Buffer.from(await r.arrayBuffer()) }; };
    const BROWSER = { accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8' };
    try {
        // letters (the default): everything is exactly today's.
        let { r, body } = await get('velvetcomet');
        assert.strictEqual(body.toString(), initialSvg('velvetcomet'), 'letters: the letter as today');
        const letterTag = r.headers.get('etag');

        await setFaces('names');
        // A public name without a picture: the drawing the page draws, as SVG.
        ({ r, body } = await get('velvetcomet', BROWSER));
        assert.match(r.headers.get('content-type'), /^image\/svg\+xml/);
        assert.strictEqual(body.toString(), drawingOf('VelvetComet'), 'the same drawing as the page (the name as it is written)');
        assert.deepStrictEqual([r.headers.get('cache-control'), r.headers.get('cross-origin-resource-policy'), r.headers.get('access-control-allow-origin')], ['no-store', 'cross-origin', '*'], 'cache as today');
        assert.match(r.headers.get('vary') || '', /Accept/i, 'SVG or PNG by what the caller takes');
        const drawnTag = r.headers.get('etag');
        assert.ok(drawnTag && drawnTag !== letterTag, 'a new ETag when the switch turns');
        assert.strictEqual((await get('velvetcomet', BROWSER)).r.headers.get('etag'), drawnTag, 'the same name is the same bytes, the same ETag');
        ({ body } = await get(`u/${S.velvet}?s=48`, BROWSER));
        assert.strictEqual(body.toString(), drawingOf('VelvetComet', 48), 'by subject too, at the size asked');

        // An own picture, an anon, a bot's or service's name, banned, hidden, deleted: as today.
        ({ r } = await get('pictured'));
        assert.deepStrictEqual([r.status, r.headers.get('location')], [302, M], 'an own picture as today');
        const unknown = (await get('nobodyhere')).body.toString();
        assert.strictEqual(unknown, initialSvg('nobodyhere'), 'an unknown name keeps its letter');
        for (const [p, key] of [['anon_4242', 'anon_4242'], ['openvibelivebot', 'openvibelivebot'], ['bannedfox', 'bannedfox'], ['hiddenowl', 'hiddenowl'], ['gonedeer', 'gonedeer'], ['bannedfox.png', 'bannedfox'], ['hiddenowl?s=256', 'hiddenowl']]) {
            ({ r, body } = await get(p));
            assert.strictEqual(r.status, 200, p);
            assert.strictEqual(body.toString(), initialSvg(key, /s=(\d+)/.exec(p)?.[1]), `${p}: answered as an unknown name, its drawing never tells it`);
        }
        assert.strictEqual((await get(`u/${S.hidden}`)).body.toString(), initialSvg('?'), 'a hidden subject as today');

        // PNG: for .png, and for a size asked by a caller that does not take SVG (a mail program, a link preview).
        ({ r, body } = await get('velvetcomet.png'));
        assert.match(r.headers.get('content-type'), /^image\/png/);
        assert.ok(body.subarray(0, 8).equals(PNG), 'a PNG');
        assert.deepStrictEqual(rasterised, [192], '96 px drawn at twice that');
        assert.strictEqual(fs.readdirSync(cacheDir).filter((f) => f.endsWith('.png')).length, 1, 'kept in the avatar cache');
        assert.ok((await get('velvetcomet.png')).body.equals(body), 'the same PNG again');
        assert.deepStrictEqual(rasterised, [192], 'from the cache, not rasterised again');
        const [a, b] = await Promise.all([get('velvetcomet?s=200', { accept: '*/*' }), get(`u/${S.velvet}.png?s=256`)]);
        assert.deepStrictEqual([a.r.headers.get('content-type'), b.r.headers.get('content-type')].map((t) => t.split(';')[0]), ['image/png', 'image/png']);
        assert.ok(a.body.equals(b.body), '200 and 256 snap to one size');
        assert.deepStrictEqual(rasterised, [192, 512], 'two callers at once: rasterised once');
        ({ r } = await get('velvetcomet?s=200', BROWSER));
        assert.match(r.headers.get('content-type'), /^image\/svg\+xml/, 'a browser takes SVG');
        // svg-quality-zero: a caller that names SVG at q=0 declines it (RFC 9110 §12.4.2), so a size gets the PNG.
        for (const [accept, want] of [['image/png, image/svg+xml;q=0', 'image/png'], ['image/png', 'image/png'],
            ['IMAGE/SVG+XML ; Q=0.000, */*', 'image/png'], ['image/svg+xml;q=bad', 'image/png'],
            ['image/png, image/svg+xml;q=0.5', 'image/svg+xml'], ['image/svg+xml;q=0, image/svg+xml;q=0.1', 'image/svg+xml']]) {
            ({ r } = await get('velvetcomet?s=200', { accept }));
            assert.strictEqual(r.headers.get('content-type').split(';')[0], want, `Accept: ${accept}`);
        }
        ({ r } = await get('velvetcomet.svg?s=200', { accept: '*/*' }));
        assert.match(r.headers.get('content-type'), /^image\/svg\+xml/, '.svg is SVG');
        rasterOn = false;
        ({ r, body } = await get('velvetcomet.png?s=32'));
        assert.deepStrictEqual([r.headers.get('content-type').split(';')[0], body.toString()], ['image/svg+xml', drawingOf('VelvetComet', 32)], 'nothing to rasterise with: the drawing as SVG');
        rasterOn = true;

        // The switch turns back: the letter, a new ETag, and an old ETag is not a match.
        await setFaces('letters');
        ({ r, body } = await get('velvetcomet', { 'if-none-match': drawnTag }));
        assert.deepStrictEqual([r.status, body.toString()], [200, initialSvg('velvetcomet')], 'letters again, the old drawing is not kept');
        assert.strictEqual(r.headers.get('etag'), letterTag);
        ({ r } = await get('velvetcomet.png'));
        assert.match(r.headers.get('content-type'), /^image\/svg\+xml/, 'letters: no PNG drawing from the cache');
        await setFaces('names');
        assert.strictEqual((await get('velvetcomet', BROWSER)).r.headers.get('etag'), drawnTag, 'and the drawing comes back the same');

        // A renamed account: the new name draws, the old one is a name like any other not in use.
        await db.tx(async (t) => {
            await t.prepare("UPDATE username_registry SET state = 'reserved', reserved_at = ?, expires_at = ? WHERE canonical = 'velvetcomet'").run(Date.now(), Date.now() + 86400000);
            await t.prepare("INSERT INTO username_registry (canonical, user_id, state) VALUES ('quietharbor', 11, 'active')").run();
            await t.prepare("UPDATE users SET username = 'QuietHarbor', display_name = 'QuietHarbor' WHERE id = 11").run();
        });
        assert.strictEqual((await get('velvetcomet', BROWSER)).body.toString(), initialSvg('velvetcomet'), 'the old name: its letter');
        assert.strictEqual((await get('quietharbor', BROWSER)).body.toString(), drawingOf('QuietHarbor'), 'the new name draws');
        assert.strictEqual((await get(`u/${S.velvet}`, BROWSER)).body.toString(), drawingOf('QuietHarbor'), 'the subject wears the new name');
        await get(`u/${S.velvet}.png`);
        assert.deepStrictEqual(rasterised.slice(-1), [192], 'the new name is a new PNG, never the old name\'s');

        // The address version: f=n while names is on, today's address otherwise (the profile page's picture and preview).
        const u = { username: 'QuietHarbor', subject_id: S.velvet, profile_public: 1 };
        assert.strictEqual(avatarUrl(u, 256), `https://openvibe.network/avatar/u/${S.velvet}?s=256`);
        assert.strictEqual(avatarUrl(u, 256, 'names'), `https://openvibe.network/avatar/u/${S.velvet}?s=256&f=n`);
        const page = renderPage({ ...u, display_name: 'QuietHarbor', created_at: '2026-11-01 10:00:00' }, null, undefined, undefined, null, [], { faces: 'names' });
        assert.ok(page.includes(`<meta property="og:image" content="https://openvibe.network/avatar/u/${S.velvet}?s=256&amp;f=n">`), 'the preview picture has the new address');
        assert.ok(!renderPage({ ...u, display_name: 'QuietHarbor', created_at: '2026-11-01 10:00:00' }, null).includes('f=n'), 'letters: the address as today');

        // The host's rasteriser: the first tool it has, the drawing on stdin and a PNG on stdout; none, no PNG.
        const none = faces.hostRasteriser({ tools: [['ov-no-such-rasteriser', () => []]] });
        assert.strictEqual(await none('<svg/>', 64), null, 'no rasteriser on the host');
        const echoArgs = (px) => ['-e',
            `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.stdout.write(Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),Buffer.from(process.argv[1]+':'+d.length)])))`, px];
        const echo = faces.hostRasteriser({ tools: [['ov-no-such-rasteriser', () => []], [process.execPath, echoArgs]] });
        const out = await echo('<svg></svg>', 128);
        assert.ok(out && out.subarray(0, 8).equals(PNG) && out.subarray(8).toString() === '128:11', 'the drawing goes in, the PNG comes out');

        // cold-two-sizes: on a cold host rasteriser, two callers at once both wait for the one look for the tool (the
        // second used to read "none" while the first was still asking --version, and answered SVG).
        const ECHO = [process.execPath, echoArgs];
        const cold = async (tools, paths, { together = true } = {}) => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-avatar-faces-cold-'));
            const coldApp = express();
            coldApp.use('/avatar', createAvatarService({ db, config: { services: {} }, requireAuth: (_q, _s, next) => next(),
                faces: faces.createFaces({ lib: LIB, cacheDir: dir, rasterise: faces.hostRasteriser({ tools }) }) }).pub);
            const coldSrv = coldApp.listen(0);
            const at = `http://127.0.0.1:${coldSrv.address().port}/avatar/`;
            const one = async (p) => { const res = await fetch(at + p, { redirect: 'manual', headers: { accept: '*/*' } }); return { type: res.headers.get('content-type').split(';')[0], body: Buffer.from(await res.arrayBuffer()) }; };
            try {
                if (together) return await Promise.all(paths.map(one));
                const got = [];
                for (const p of paths) got.push(await one(p));
                return got;
            } finally { coldSrv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
        };
        const MISSING = ['ov-no-such-rasteriser', () => []];
        let pair = await cold([MISSING, ECHO], ['quietharbor?s=200', `u/${S.velvet}.png?s=257`]);
        assert.deepStrictEqual(pair.map((x) => x.type), ['image/png', 'image/png'], 'cold, 200 and 257 at once: both PNG');
        assert.deepStrictEqual(pair.map((x) => x.body.subarray(8).toString().split(':')[0]), ['512', '1024'], 'each at its own size');
        for (const second of [255, 256]) {
            pair = await cold([MISSING, ECHO], ['quietharbor?s=200', `u/${S.velvet}.png?s=${second}`]);
            assert.deepStrictEqual(pair.map((x) => x.type), ['image/png', 'image/png'], `cold, 200 and ${second} at once: both PNG`);
            assert.ok(pair[0].body.equals(pair[1].body), `200 and ${second}: one key, one PNG`);
        }
        pair = await cold([MISSING, ECHO], ['quietharbor?s=200', `u/${S.velvet}.png?s=257`], { together: false });
        assert.deepStrictEqual(pair.map((x) => x.type), ['image/png', 'image/png'], 'cold, 200 then 257: both PNG');
        pair = await cold([MISSING], ['quietharbor?s=200', `u/${S.velvet}.png?s=257`]);
        assert.deepStrictEqual(pair.map((x) => [x.type, x.body.toString()]), [['image/svg+xml', drawingOf('QuietHarbor', 200)], ['image/svg+xml', drawingOf('QuietHarbor', 257)]], 'no tool on the host: both the drawing as SVG');
        console.log('avatar-faces: all checks passed');
    } finally {
        srv.close();
        fs.rmSync(cacheDir, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exit(1); });
