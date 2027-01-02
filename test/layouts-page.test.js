'use strict';
// The pages a shared layout opens (server/layouts/page.js): /layouts/s/:token for a share link and /layouts for the
// gallery, read through the same store as the JSON routes. A share link is the page on Network's own address; a
// layout taken back is gone at once; the account never shows; a failed store answers 503, never "nothing here".
//   node --import ./test/helpers/pg-preload.mjs test/layouts-page.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const layoutsMod = require('../server/layouts');
const { pages, preview } = require('../server/layouts/page');

(async () => {
const db = getDb();
const quiet = { error: () => {}, warn: () => {}, log: () => {} };

const mk = async (name, display) => {
    const id = (await db.prepare('INSERT INTO users (username, email, password_hash, display_name) VALUES (?, ?, ?, ?) RETURNING id').run(name, `${name}@example.test`, 'x', display)).lastInsertRowid;
    await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
};
// The display name the person chose is what a share shows; markup in it must stay text.
const cleo = { ...(await mk('lytpagecleo', null)), display_name: 'Cleo & <b>Co</b>' };

const catalog = {
    id: 'bot.controls', version: 1, name: 'Robot controls', devices: ['phone', 'tablet', 'computer'],
    grid: { columns: { phone: 4, tablet: 8, computer: 12 }, cell_px: { phone: 44, tablet: 44, computer: 44 } },
    theme_tokens: ['danger', 'surface', 'text'],
    parts: [
        { id: 'stop', name: 'Stop', kind: 'button', required: true, pressed: true, min: { w: 2, h: 2, px: 64 },
            styles: { tints: ['danger'], shapes: ['round'], opacity: { min: 0.7, max: 1 }, label: true },
            bindings: { keys: ['Space'], gamepad: ['south'] }, never_covers: [] },
        { id: 'battery', name: 'Battery', kind: 'readout', required: false, pressed: false, min: { w: 1, h: 1 },
            styles: { tints: ['text'], shapes: ['pill'], opacity: { min: 0.4, max: 1 }, label: true },
            bindings: { keys: [], gamepad: [] }, never_covers: [] },
    ],
};
const layout = {
    surface: 'bot.controls', surface_version: 1, device: 'phone', name: 'Big Stop', author: { name: 'x' }, sharing: 'private',
    parts: [
        { id: 'stop', visible: true, place: { x: 0, y: 0, w: 2, h: 2 }, style: { tint: 'danger', shape: 'round', opacity: 1, label: true }, bindings: { keys: ['Space'], gamepad: ['south'] } },
        { id: 'battery', visible: false, place: { x: 2, y: 0, w: 1, h: 1 }, style: { tint: 'text', shape: 'pill', opacity: 1, label: true }, bindings: { keys: [], gamepad: [] } },
    ],
};

const store = layoutsMod.createLayouts({ db, baseUrl: 'https://openvibe.network/' });
let broken = null;   // when set, the store call throws this: a database that failed
const layouts = {
    gallery: async (q) => { if (broken) throw broken; return store.gallery(q); },
    shared: async (t, opts) => { if (broken) throw broken; return store.shared(t, opts); },
};
const app = express();
app.use(pages({ layouts, baseUrl: 'https://openvibe.network', log: quiet }));
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (path) => { const r = await fetch(base + path); return { status: r.status, html: await r.text(), headers: r.headers }; };

try {
    const saved = await store.setActive(cleo, 'bot.controls', 'phone', { catalog, layout });

    // Share: the link is the page, absolute on Network, and it shows the layout read-only.
    const shared = await store.share(cleo, saved.id);
    assert.strictEqual(shared.url, `https://openvibe.network/layouts/s/${shared.token}`);
    assert.strictEqual(shared.api_url, `/api/v1/layouts/shared/${shared.token}`);
    assert.strictEqual((await store.share(cleo, saved.id)).url, shared.url, 'sharing again keeps the same link');
    let r = await get(new URL(shared.url).pathname);
    assert.strictEqual(r.status, 200, r.html.slice(0, 300));
    assert.match(r.headers.get('content-type'), /text\/html/);
    assert.match(r.html, /<h2>Big Stop<\/h2>/);
    assert.ok(r.html.includes('By Cleo &amp; &lt;b&gt;Co&lt;/b&gt; · Bot controls · Phone'), 'the author line is escaped');
    assert.ok(!r.html.includes('<b>Co</b>'), 'no markup from a display name');
    assert.ok(!r.html.includes(cleo.subject_id), 'no account in a share page');
    assert.match(r.html, /class="lyt-part" style="grid-column:1 \/ span 2;grid-row:1 \/ span 2"><span>Stop</);
    assert.ok(r.html.includes('<li>Battery: hidden</li>'), 'a hidden part is named, not drawn');
    assert.ok(!/class="lyt-part"[^>]*><span>Battery</.test(r.html));
    assert.strictEqual(r.headers.get('cache-control'), 'no-store', 'taking a link back is never cached away');
    assert.strictEqual(r.headers.get('referrer-policy'), 'no-referrer', 'the token never leaves in a Referer');
    assert.match(r.headers.get('x-robots-tag'), /noindex/);

    // The preview's grid is as wide as the furthest part reaches, so each box keeps its share of the row.
    const look = (id, place, visible = true) => ({ id, visible, place });
    const drawn = preview({ parts: [look('stop', { x: 0, y: 0, w: 2, h: 2 }), look('stick', { x: 2, y: 0, w: 2, h: 2 }), look('battery', { x: 0, y: 2, w: 1, h: 1 }), look('tilt', { dock: 'right', order: 0, w: 1, h: 1 })] });
    assert.ok(drawn.includes('style="--lyt-cols:4"'), drawn.slice(0, 120));
    assert.ok(drawn.includes('<li>tilt: right edge</li>'), 'a docked part names its edge');

    // Not in the gallery until its maker puts it there.
    r = await get('/layouts');
    assert.strictEqual(r.status, 200);
    assert.ok(!r.html.includes('Big Stop'), 'a link share is not a gallery entry');
    assert.ok(r.html.includes('No layouts here yet'));

    // Published: listed, filtered by device, with the same escaped author and no account.
    await store.publish(cleo, saved.id);
    r = await get('/layouts');
    assert.ok(r.html.includes('<h2>Big Stop</h2>'), 'the gallery lists it');
    assert.ok(!r.html.includes(cleo.subject_id));
    r = await get('/layouts?device=phone&surface=bot.controls');
    assert.ok(r.html.includes('Big Stop'));
    assert.match(r.html, /href="\/layouts\?surface=bot\.controls&amp;device=phone" aria-current="page"><span>Phone<\/span>/, 'the chosen device is marked');
    r = await get('/layouts?device=tablet');
    assert.ok(!r.html.includes('Big Stop'), 'another device does not list it');
    assert.strictEqual((await get('/layouts?device=watch')).status, 400);
    assert.strictEqual((await get('/layouts?surface=Bad%20Name')).status, 400);

    // Taken back: gone from the gallery and the link at once.
    await store.unshare(cleo, saved.id);
    r = await get('/layouts');
    assert.ok(!r.html.includes('Big Stop'), 'unshared leaves the gallery');
    r = await get(`/layouts/s/${shared.token}`);
    assert.strictEqual(r.status, 404);
    assert.ok(r.html.includes('This link is gone'));
    assert.strictEqual((await get('/layouts/s/short')).status, 404);

    // A store that fails is an error, never an empty gallery or a gone link.
    broken = new Error('connection refused');
    r = await get('/layouts');
    assert.strictEqual(r.status, 503);
    assert.ok(!r.html.includes('No layouts here yet'), 'a failed read is not "nothing here"');
    r = await get(`/layouts/s/${shared.token}`);
    assert.strictEqual(r.status, 503);
    assert.ok(!r.html.includes('This link is gone'), 'a failed read is not "gone"');
    broken = null;

    // Share pressed twice at once: one token, so the link each answer carries opens the page.
    const twice = await store.save(cleo, { catalog, layout: { ...layout, name: 'Twice' } });
    const [first, second] = await Promise.all([store.share(cleo, twice.id), store.share(cleo, twice.id)]);
    assert.strictEqual(first.token, second.token, 'two shares at once give one link');
    assert.strictEqual((await get(new URL(first.url).pathname)).status, 200, 'the first answer\'s link opens');
    assert.strictEqual((await get(new URL(second.url).pathname)).status, 200, 'the second answer\'s link opens');

    // Sharing a layout that is in the gallery gives its link and leaves it in the gallery.
    const listed = await store.save(cleo, { catalog, layout: { ...layout, name: 'Listed' } });
    await store.publish(cleo, listed.id);
    const link = await store.share(cleo, listed.id);
    assert.strictEqual(link.layout.sharing, 'gallery', 'sharing does not take it out of the gallery');
    assert.ok((await get('/layouts')).html.includes('<h2>Listed</h2>'), 'still in the gallery after Share');
    assert.ok((await get(new URL(link.url).pathname)).html.includes('<h2>Listed</h2>'), 'and its link opens');

    // A banned account is hidden here as on its profile: off the gallery, its links gone, nothing to copy.
    const dan = await mk('lytpagedan', null);
    await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(cleo.id);
    r = await get('/layouts');
    assert.ok(!r.html.includes('Listed'), 'a banned account\'s layout leaves the gallery');
    assert.strictEqual((await get(new URL(link.url).pathname)).status, 404, 'a banned account\'s link is gone');
    assert.strictEqual((await get(new URL(first.url).pathname)).status, 404);
    await assert.rejects(store.copy(dan, listed.id), (e) => e.status === 404, 'nothing to copy from a banned account');
    await db.prepare('UPDATE users SET is_banned = 0 WHERE id = ?').run(cleo.id);
    assert.ok((await get('/layouts')).html.includes('<h2>Listed</h2>'), 'lifting the ban shows it again');

    console.log('layouts pages: share link page, gallery, filters, take-back, escaping and failures passed');
} finally {
    await new Promise((r) => server.close(r));
    await globalThis.__ovNetworkTestDbClose?.();
}
})().catch((err) => { console.error(err); process.exit(1); });
