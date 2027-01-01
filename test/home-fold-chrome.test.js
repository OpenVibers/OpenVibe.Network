'use strict';
// The home draws what is far below the first screen when the reader gets near it (server/home/render.js FOLD_FIRST,
// openvibe-shared docs/fold.md). The served HTML is whole: the belt and the sections under the hero are marked as blocks of
// the page's root, and nothing on the first screen is one. In real Chrome at 390 (touch), 768 and 1280: what is on the
// first screen is open and what is far below is folded; the belt is not laid out or set moving and the Right now glimpse
// is not drawn while folded; a hard swipe to the bottom never shows a folded block; once open the belt moves and still
// pauses off the screen; the page shifts no more than the same page unfolded as it loads, never scrolls sideways, keeps
// the blocks' places for the next visit, and is not folded on a reload.
//   node test/home-fold-chrome.test.js
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const h = require('openvibe-shared/browser-harness');
const activity = require('../server/home/activity');
const catalog = require('../server/domains/catalog');
const home = require('../server/home/render');
const { LISTED } = require('../server/frame/sites');

const BLOCKS = ['belt', 'now', 'popular', 'network', 'more'];
const json = (body) => Promise.resolve({ ok: true, status: 200, json: async () => body });
const at = '2026-12-29T10:00:00Z';
const vod = (id) => ({ id, username: `u${id}`, display_name: `Channel ${id}`, title: `Recording ${id}`, status: 'ready', visibility: 'public', duration_seconds: 4000, thumbnail_url: `https://openvibe.media/t/${id}.jpg`, view_count: 5, created_at: at });
// What the sources answer, so Right now has its live rail, recordings, pastes and posts as on the real page.
function sourceFetch(url) {
    const u = new URL(String(url));
    if (u.pathname === '/api/streams') return json({ streams: [{ id: 1, is_live: 1, is_nsfw: 0, username: 'alice', display_name: 'Alice', title: 'Live now', thumbnail_url: '/t/a.jpg', viewer_count: 3, category: 'tech' }] });
    if (u.pathname === '/api/vods') return json({ vods: [vod(2), vod(3), vod(4), vod(5)] });
    if (u.pathname === '/api/pastes') return json({ pastes: [1, 2, 3, 4].map((i) => ({ slug: `p${i}`, title: `Paste ${i}`, visibility: 'public', type: i % 2 ? 'code' : 'screenshot', screenshot_url: 'https://openvibe.media/o/s', language: 'js', views: i, created_at: at })) });
    if (u.pathname === '/feed.json') return json({ items: [1, 2, 3].map((i) => ({ id: `b${i}`, url: `https://openvibe.blog/@a/p${i}`, title: `Post ${i}`, summary: 'A post.', date_published: at })) });
    return json({ results: [] });
}
const TOOLS = { updated: '2026-12-29T00:00:00.000Z', families: [1, 2, 3, 4].map((i) => ({ id: `f${i}`, name: `Family ${i}`, tagline: 't', description: 'd', icon: 'tools', url: 'https://openvibe.tools/', path: `/f${i}` })),
    tools: Array.from({ length: 24 }, (_, i) => ({ id: `t${i}`, family: `f${(i % 4) + 1}`, name: `Tool ${i}`, tagline: 't', description: 'd', icon: 'tools', keywords: [], url: `https://t${i}.openvibe.tools/`, hosts: { canonical: `t${i}.openvibe.tools`, short: '', aliases: [], mirrors: [] } })) };

// In the page: each block's state, and what Network's own scripts would have written inside a folded one.
const STATE = `(() => {
    const blocks = [...document.querySelectorAll('[data-ov-fold-root] [data-ov-fold]')].map((b) => {
        const r = b.getBoundingClientRect();
        return { name: b.dataset.ovFold, open: !document.documentElement.hasAttribute('data-ov-folding') || b.hasAttribute('data-ov-open'),
            top: r.top, bottom: r.bottom, shown: [...b.children].some((c) => getComputedStyle(c).display !== 'none') };
    });
    const belt = document.querySelector('.belt'), row = belt.querySelector('.belt-row');
    const anim = row.getAnimations()[0];
    return { folding: document.documentElement.hasAttribute('data-ov-folding'), blocks, vh: innerHeight,
        copies: belt.querySelectorAll('.belt-copy').length, animated: belt.classList.contains('is-animated'),
        moving: anim ? anim.animationName + ' ' + getComputedStyle(row).animationPlayState : 'none',
        glimpse: !!document.querySelector('.nw-now-glimpse'), cls: Math.round(window.__cls * 1000) / 1000,
        wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        kept: (() => { try { return JSON.parse(localStorage.getItem('ov_fold') || '{}')['/'] || null; } catch { return null; } })() };
})()`;
const WATCH = `(() => { window.__cls = 0;
    new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__cls += e.value; }).observe({ type: 'layout-shift', buffered: true }); })()`;
// Each glimpse now-glimpse.js puts in Right now, and whether its block was folded or open at that moment.
const GLIMPSES = `(() => { window.__glimpses = [];
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1 && n.classList.contains('nw-now-glimpse')) {
        const b = n.closest('[data-ov-fold]');
        window.__glimpses.push(document.documentElement.hasAttribute('data-ov-folding') && b && !b.hasAttribute('data-ov-open') ? 'folded' : 'open'); } })
        .observe(document, { childList: true, subtree: true }); })()`;
// Every frame of a swipe: a folded block that is on the screen as the frame is drawn. The fold opens what a fast scroll
// reaches in a frame callback it asks from its scroll listener (ov-fold.js ahead), in the frame it is drawn: it is read by
// one asked from a scroll listener added after the fold's, so it runs after the fold's. A callback asked a frame before
// runs first and saw blocks that were open before the frame was drawn (CI 01-01, a page at 4x its speed here: 3 frames, 1 drawn).
const SAMPLE = `(() => { window.__seen = []; window.__frames = 0; window.__sampling = true; let asked = false;
    const tick = () => { if (!window.__sampling) return; window.__frames++; requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
    addEventListener('scroll', () => { if (asked || !window.__sampling) return; asked = true; requestAnimationFrame(() => { asked = false;
        for (const b of document.querySelectorAll('[data-ov-fold]:not([data-ov-open])')) { const r = b.getBoundingClientRect(); if (r.height && r.top < innerHeight && r.bottom > 0) window.__seen.push(b.dataset.ovFold + '@' + Math.round(scrollY)); } }); }, { passive: true }); })()`;

// In how many frames of a swipe a folded block was on the screen (several blocks in one frame are one).
const framesWith = (swipe) => new Set(swipe.seen.map((x) => x.split('@')[1])).size;

(async () => {
    activity.setEnabled(false);
    await activity.refresh({ fetch: sourceFetch });
    catalog._setFetch(async () => json(TOOLS));
    await catalog.refresh();
    const html = home.render().html;

    // The served HTML: one root, the five blocks once each, none in the hero above the belt, and all of it there.
    assert.match(html, /<div class="page" data-ov-fold-root="\/">/, 'the page names its fold root, for / only');
    for (const name of BLOCKS) assert.equal((html.match(new RegExp(`<[a-z]+ [^<>]*data-ov-fold="${name}"`, 'g')) || []).length, 1, `${name} is a block once`);
    const hero = html.slice(html.indexOf('<section class="hero">'), html.indexOf('<div class="belt"'));
    assert.ok(hero.length > 1000 && !/data-ov-fold=/.test(hero), 'nothing in the hero above the belt is folded');
    for (const site of LISTED.filter((s) => s.status === 'open')) assert.ok(html.includes(`class="belt-app" href="https://${site.host}/"`), `the belt links ${site.host}`);
    for (const id of ['popular', 'network', 'tools', 'account', 'faq', 'developers']) assert.ok(html.includes(`id="${id}"`), `#${id} is in the HTML`);
    assert.match(html, /Live now[\s\S]*Latest recordings[\s\S]*Paste 1/, 'Right now is drawn on the server');
    if (!home.FOLD_FIRST) {
        assert.ok(!html.includes('ov-fold-first'), 'a Shared without the part gets no head line');
        console.log('home-fold-chrome: openvibe-shared before 4.578.0 has no ov-fold-first.js; nothing folds, the browser part waits for it');
        return;
    }
    const line = `<script src="${home.FOLD_FIRST}"></script>`;
    assert.ok(html.indexOf(line) > html.indexOf('kit.css') && html.indexOf(line) < html.indexOf('</head>'), 'the head line comes after the stylesheets, in <head>, not deferred');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
        if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-fold-chrome requires Chrome');
        console.log('home-fold-chrome: browser part skipped (no Chrome)');
        return;
    }

    const serve = async (page) => {
        const app = express();
        app.get('/', (_req, res) => res.type('html').send(page));
        app.get(/^\/img\//, (_req, res) => res.type('gif').send(Buffer.from('R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'base64')));
        app.use('/shared', shared.handler());
        app.use(express.static(path.join(__dirname, '..', 'public')));
        return new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    };
    // Pictures come from here, so a blocked host never loops an image's fallback.
    const local = html.replace(/(src|data-fallback|data-full)="https:\/\//g, '$1="/img/');
    const folded = await serve(local), unfolded = await serve(local.replace(line, ''));
    const url = (s) => `http://127.0.0.1:${s.address().port}/`;
    const b = await h.launch({ tmpDir: process.env.TMPDIR });
    try {
        // The belt is about 2 screens down at 390 and 1280 and 2.5 at 768: folded at the load on at least one width.
        let beltFolded = 0;
        for (const width of [390, 768, 1280]) {
            const where = `${width}px`, height = width < 700 ? 844 : 900;
            // One visit: load, then a hard swipe to the bottom at 6000 px/s, as in Shared's own test (the default source: headless Chrome scrolls no
            // synthesized touch; the part reads the scroll's speed whatever moves it). → the states after the load and the swipe.
            const visit = async (p, to) => {
                await p.goto(to, { maxMs: 20000 });
                const loaded = await p.evaluate(STATE);
                await p.evaluate(SAMPLE);
                const total = await p.evaluate('document.documentElement.scrollHeight');
                await p.send('Input.synthesizeScrollGesture', { x: Math.round(width / 2), y: Math.round(height * 0.7), yDistance: -total, speed: 6000 }, 30000);
                await p.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
                const swipe = await p.evaluate('(() => { window.__sampling = false; return { seen: window.__seen, frames: window.__frames, y: scrollY }; })()');
                const after = await p.evaluate(STATE);
                return { loaded, swipe, after, moved: Math.round((after.cls - loaded.cls) * 1000) / 1000 };
            };
            const tab = async () => {
                const t = await h.openPage(b, await b.newContext(), { width, height, block: ['https://*', '*/shared/ov-trending.js*'] });
                await t.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
                await t.send('Page.addScriptToEvaluateOnNewDocument', { source: WATCH });
                return t;
            };
            const p = await tab();
            try {
                const { loaded: s, swipe, after } = await visit(p, url(folded));
                assert.equal(s.folding, true, `${where}: a fresh visit folds`);
                for (const blk of s.blocks) {
                    if (blk.top < s.vh && blk.bottom > 0) assert.ok(blk.open && blk.shown, `${where}: ${blk.name} is on the first screen and open`);
                    if (blk.top > s.vh * 2.2) assert.ok(!blk.open && !blk.shown, `${where}: ${blk.name}, far below the first screen, is folded (top ${Math.round(blk.top)})`);
                }
                const beltOpen = s.blocks.find((x) => x.name === 'belt').open, nowOpen = s.blocks.find((x) => x.name === 'now').open;
                if (!beltOpen) { beltFolded++; assert.deepEqual([s.copies, s.animated, s.moving], [0, false, 'none'], `${where}: the folded belt is not laid out or moving`); }
                if (!nowOpen) assert.equal(s.glimpse, false, `${where}: the folded Right now is not filled`);
                assert.equal(s.wide, false, `${where}: no sideways scroll`);

                assert.ok(swipe.frames >= 5 && swipe.y > 1000, `${where}: the swipe ran (${swipe.frames} frames, at ${swipe.y})`);
                // Two frames at most, as on OpenVibe.Live: a machine at twice its load once drew a single one (12-29).
                assert.ok(framesWith(swipe) <= 2, `${where}: a hard swipe never shows a folded block: ${swipe.seen}`);
                assert.ok(after.blocks.every((x) => x.open && x.shown), `${where}: every block passed is open`);
                assert.equal(after.copies, 2, `${where}: the belt is laid out once open`);
                assert.equal(after.animated, true, `${where}: the belt moves once open`);
                assert.equal(after.wide, false, `${where}: no sideways scroll once open`);
                // At the bottom the belt is off the screen: it pauses (Shared's theme-loader), and moves again in view.
                await h.eventually(async () => assert.equal((await p.evaluate(STATE)).moving, 'belt-l paused', `${where}: the belt pauses off the screen`), { timeout: 4000 });
                await p.evaluate("document.querySelector('.belt').scrollIntoView({ block: 'center', behavior: 'instant' })");
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
                await h.eventually(async () => assert.equal((await p.evaluate(STATE)).moving, 'belt-l running', `${where}: the belt moves in view`), { timeout: 4000 });

                // The same visit unfolded: the folded page shifts no more as it loads.
                const q = await tab();
                let plain;
                try { plain = await visit(q, url(unfolded)); } finally { await q.close(); }
                assert.equal(plain.loaded.folding, false);
                assert.ok(s.cls <= plain.loaded.cls + 0.005, `${where}: layout shift at the load ${s.cls} folded, ${plain.loaded.cls} unfolded`);

                // Leaving keeps each block's place at this width, and the next visit takes it. A reload is never folded.
                // (The shifts during a hard swipe are only reported: on a loaded machine the unfolded page shifts in it too.)
                const { loaded: next, swipe: swipe2, moved } = await visit(p, url(folded));
                // (A block that opens exactly as tall as its guess is not kept: its size never changed. It keeps the guess.)
                const kept = (next.kept || {})[`w${width}`] || {};
                assert.ok(next.folding && Object.keys(kept).length >= 3, `${where}: the blocks' places are kept for the next visit (${Object.keys(kept)})`);
                // At 390 Shared's server-drawn navbar is 420 px wide until navbar.js starts, so the head reads the places kept
                // under w420 (none): a phone takes the guesses, which are its heights (public/index.html).
                if (width > 390) for (const x of next.blocks.filter((y) => !y.open && kept[y.name])) assert.ok(Math.abs(x.bottom - x.top - kept[x.name][0]) <= 1, `${where}: folded again, ${x.name} takes the place it took open (${Math.round(x.bottom - x.top)}, ${kept[x.name][0]})`);
                assert.ok(framesWith(swipe2) <= 2, `${where}: the next visit's hard swipe shows no folded block either: ${swipe2.seen}`);
                await p.send('Page.reload');
                await h.eventually(async () => assert.equal(await p.evaluate('document.readyState'), 'complete'), { timeout: 15000 });
                const again = await p.evaluate(STATE);
                assert.ok(!again.folding && again.blocks.every((x) => x.shown), `${where}: a reload is not folded`);
                console.log(`home-fold-chrome ${where}: ok (folded at load: ${s.blocks.filter((x) => !x.open).map((x) => x.name).join(', ') || 'none'}; swipe ${swipe.frames} frames; shift at load ${s.cls} vs ${plain.loaded.cls}, in the swipe ${Math.round((after.cls - s.cls) * 1000) / 1000} first visit, ${moved} next, ${plain.moved} unfolded)`);
            } finally { await p.close(); }
        }
        assert.ok(beltFolded >= 1, 'the folded belt was checked at one width at least');

        // Right now's glimpse waits for its block. now-glimpse.js asks for the feed once the section is within 800 px, and
        // the fold opens a block within one screen: on a screen shorter than 800 px (a phone turned sideways) the feed comes
        // while the block is still folded. Brought 600 px under the screen at a reading pace (under the fast-scroll speed),
        // the feed's script loads, nothing is drawn into the folded block, and the glimpse is drawn once the block opens.
        // On a busy machine the scroll arrives in a few big steps: to the fold a fast swipe, and it rightly opens the block
        // early. Then there is nothing to see here and the walk starts again on a new page, three times at most.
        for (let walk = 1, seen = false; !seen; walk++) {
            const p = await h.openPage(b, await b.newContext(), { width: 844, height: 390, block: ['https://*', '*/shared/ov-trending.js*'] });
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: GLIMPSES });
            try {
                await p.goto(url(folded), { maxMs: 20000 });
                const gap = "Math.round(document.querySelector('[data-ov-fold=\"now\"]').getBoundingClientRect().top - innerHeight)";
                for (let i = 0, d; i < 4 && Math.abs(d = (await p.evaluate(gap)) - 600) > 60; i++) {
                    await p.send('Input.synthesizeScrollGesture', { x: 422, y: 200, yDistance: -d, speed: 500 }, 30000);
                }
                const at = await p.evaluate(gap);
                assert.ok(at > 390 + 60 && at < 800 - 60, `glimpse: Right now is between the fold's reach and the feed's (${at} px under the screen)`);
                await h.eventually(async () => assert.equal(await p.evaluate('!!document.querySelector("script[data-ov-home]") && typeof window.OpenVibeHome'), 'object', 'glimpse: the feed\'s script came'), { timeout: 8000 });
                await p.evaluate('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
                const folds = await p.evaluate(STATE);
                const early = folds.blocks.find((x) => x.name === 'now').open;
                assert.ok(!early || walk < 3, 'glimpse: Right now is still folded, in one walk of three');
                if (early) continue;
                assert.deepEqual(await p.evaluate('window.__glimpses'), [], 'glimpse: nothing is drawn into the folded Right now');
                await p.evaluate("document.querySelector('[data-ov-fold=\"now\"]').scrollIntoView({ block: 'start', behavior: 'instant' })");
                await h.eventually(async () => assert.deepEqual(await p.evaluate('window.__glimpses'), ['open'], 'glimpse: drawn once Right now opens'), { timeout: 4000 });
                seen = true;
                console.log(`home-fold-chrome glimpse: ok (the feed came at ${at} px under the screen; drawn when Right now opened; walk ${walk})`);
            } finally { await p.close(); }
        }
    } finally {
        await b.close();
        folded.close(); unfolded.close();
    }
    console.log('home-fold-chrome: ok');
})().catch((e) => { console.error(e); process.exit(1); });
