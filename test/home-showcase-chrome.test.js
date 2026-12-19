'use strict';
// The home showcase in a real browser (the owner, 12-18 23:3x: "centers in or zooms on each site or service as they go
// by … a cool animated visual"; and the strip above it was "cut off"): at a phone and a desktop width it stays inside
// the page, the tile on stage is centred in its row, Next moves the stage and the headline word with it, the pause
// button says what it does, and with motion Off nothing moves on its own.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const browser = require('openvibe-shared/browser-harness');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-showcase-chrome requires Chrome');
    console.log('home-showcase-chrome: skipped (no Chrome)');
    process.exit(0);
}

const READ = `(() => {
    const shw = document.querySelector('.shw'), track = document.querySelector('.shw-track');
    const on = document.querySelector('.shw-tile.is-on'), slide = document.querySelector('.shw-slide.is-on');
    const t = track.getBoundingClientRect(), o = on.getBoundingClientRect(), s = shw.getBoundingClientRect();
    return {
        js: shw.classList.contains('is-js'), doc: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
        inside: s.left >= 0 && s.right <= document.documentElement.clientWidth + 0.5,
        offCentre: Math.abs((o.left + o.right) / 2 - (t.left + t.right) / 2),
        slide: slide && slide.id, lit: (document.querySelector('.hw.is-lit') || {}).textContent || '',
        visibleSlides: [...document.querySelectorAll('.shw-slide')].filter((x) => getComputedStyle(x).opacity !== '0').length,
        pause: document.querySelector('.shw-pause').getAttribute('aria-pressed'),
    };
})()`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    activity.setEnabled(false);
    const app = express();
    app.get('/', (_req, res) => res.type('html').send(home.render().html));
    app.use('/shared', shared.handler());
    app.use(express.static(path.join(__dirname, '..', 'public')));
    const server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    let b;
    try {
        b = await browser.launch({ tmpDir: process.env.TMPDIR });
        const ctx = await b.newContext();
        for (const width of [390, 1280]) {
            const page = await browser.openPage(b, ctx, { width, height: 900, block: ['https://*'] });
            try {
                await page.goto('http://127.0.0.1:' + server.address().port + '/');
                // Paused first: the timer may have moved on while the page loaded; Next still works when paused.
                await page.evaluate("document.querySelector('.shw-pause').click()");
                await wait(1100);   // the row's centring transition
                let r = await page.evaluate(READ);
                const ORDER = ['shw-expert', 'shw-actor', 'shw-bot', 'shw-codes', 'shw-community', 'shw-compare', 'shw-games', 'shw-live', 'shw-media-hub', 'shw-services', 'shw-exchange'];
                const WORD = ['AI.', 'Agents.', 'Bots.', 'Code.', 'Community.', 'Compare.', 'Games.', 'Live.', 'Video.', 'Services.', 'Exchange.'];
                const at = ORDER.indexOf(r.slide);
                assert.ok(at >= 0, width + ': a slide is on stage');
                assert.ok(r.js, width + ': the script took the showcase');
                assert.equal(r.doc, r.client, width + ': no sideways scroll');
                assert.ok(r.inside, width + ': the showcase stays inside the page');
                assert.ok(r.offCentre <= 3, width + ': the tile on stage is centred in its row (' + r.offCentre.toFixed(1) + ' px off)');
                assert.equal(r.lit, WORD[at], width + ': the headline word of the site on stage is lit');
                assert.equal(r.pause, 'true', width + ': the pause button says it is paused');
                await page.evaluate("document.querySelector('.shw-next').click()");
                await wait(1100);
                r = await page.evaluate(READ);
                assert.equal(r.slide, ORDER[(at + 1) % ORDER.length], width + ': Next puts the next site on stage');
                assert.equal(r.lit, WORD[(at + 1) % ORDER.length], width + ': and lights its word');
                assert.ok(r.offCentre <= 3, width + ': its tile is centred');
                assert.equal(r.visibleSlides, 1, width + ': one slide on stage');
                await page.evaluate("document.querySelector('.shw-pause').click()");
                r = await page.evaluate(READ);
                assert.equal(r.pause, 'false', width + ': pressed again, it plays');
                console.log('home-showcase-chrome: ' + width + 'px centred, Next and the headline move together, pause works');
            } finally {
                await page.close();
            }
        }
        // Motion Off: nothing advances on its own (the step is 5.2 s).
        const page = await browser.openPage(b, ctx, { width: 390, height: 900, block: ['https://*'] });
        try {
            await page.goto('http://127.0.0.1:' + server.address().port + '/');
            await page.evaluate("document.documentElement.dataset.ovMotion = 'off'");
            const before = (await page.evaluate(READ)).slide;
            await wait(6500);
            const r = await page.evaluate(READ);
            assert.equal(r.slide, before, 'motion Off: the showcase does not advance by itself');
            console.log('home-showcase-chrome: motion Off holds the first site');
        } finally {
            await page.close();
        }
    } finally {
        if (b) await b.close();
        await new Promise((resolve) => server.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
