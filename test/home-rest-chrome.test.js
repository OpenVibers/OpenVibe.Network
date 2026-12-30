'use strict';
// The Network home at rest (server/home/rest-client.js; the owner, 12-27: "improve performance … for hero pages"; the
// rule: a home page at rest does nothing). Real Chromium at 390 and 1280: while someone is there the showcase steps on
// its own and the lights and scenes move; after a few seconds untouched no endless loop runs, the showcase stays on the
// app it shows, the page hardly restyles or lays out, and one turn of the wheel wakes it all at once.
// The search box's turning hints are Shared's own (tested there; they rest off screen from 4.559.0): blocked here so the
// counts are the home's own pieces.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const h = require('openvibe-shared/browser-harness');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-rest-chrome requires Chrome');
    console.log('home-rest-chrome: skipped (no Chrome)');
    process.exit(0);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// A real wheel turn at the page's left edge (aimed by position, so it needs no focus; nothing there holds the showcase).
const nudge = (p) => p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 2, y: 600, deltaX: 0, deltaY: 2 });
// Endless CSS loops that run now (scroll-driven reveals and Shared's few finite flourishes are not endless).
const LOOPS = `document.getAnimations().filter((a) => a.playState === 'running' && a.animationName
    && a.effect && a.effect.getComputedTiming().iterations === Infinity).map((a) => a.animationName).sort()`;
// Anything still moving on the page's own clock (scroll-driven reveals have their own timeline and cost nothing at rest).
const BUSY = `document.getAnimations().filter((a) => a.playState === 'running' && a.timeline === document.timeline).length`;
// The blocks Shared's fold still holds closed (none on a visit it does not fold).
const FOLDED = `window.OVFold ? OVFold.blocks().filter((b) => !OVFold.isOpen(b)).length : 0`;
const STATE = `(() => {
    const shw = document.querySelector('.shw'), orb = document.querySelector('.bg-orbs .orb');
    const scene = [...document.querySelectorAll('.shw-slide.is-on .shw-vis *')].map((e) => getComputedStyle(e));
    return {
        resting: document.body.classList.contains('is-resting'),
        stepping: shw.classList.contains('is-running'),
        slide: document.querySelector('.shw-slide.is-on').id,
        orb: getComputedStyle(orb).animationName + ' ' + getComputedStyle(orb).animationPlayState,
        scene: scene.filter((cs) => cs.animationName !== 'none').map((cs) => cs.animationPlayState),
        loops: ${LOOPS},
        wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
})()`;

(async () => {
    activity.setEnabled(false);
    const app = express();
    const html = home.render().html;
    // What moves in the showcase moves by transform and opacity, which the browser does without the page's own thread. One scene
    // lets dashes run along a curve, which only stroke-dashoffset can.
    for (const [, name, body] of html.matchAll(/@keyframes\s+(s[a-z]-[\w-]+|shw-[\w-]+|orb-drift)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
        const moves = new Set([...body.matchAll(/[{;]\s*([a-z-]+)\s*:/g)].map((m) => m[1]));
        for (const what of moves) assert.ok(what === 'transform' || what === 'opacity' || (name === 'se-flow' && what === 'stroke-dashoffset'), `${name} moves ${what}`);
    }
    app.get('/', (_req, res) => res.type('html').send(html));
    app.use('/shared', shared.handler());
    app.use(express.static(path.join(__dirname, '..', 'public')));
    const server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const b = await h.launch({ tmpDir: process.env.TMPDIR });
    try {
        await Promise.all([390, 1280].map(async (width) => {
            const where = width + 'px';
            const p = await h.openPage(b, await b.newContext(), { width, height: 900, block: ['https://*', '*/shared/ov-trending.js*'] });
            try {
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
                await p.goto(base + '/', { maxMs: 20000 });
                // Someone is there (a loaded machine can take the first seconds to load): the showcase steps by itself,
                // the lights and the scene on stage move.
                await nudge(p);
                await h.eventually(async () => {
                    const awake = await p.evaluate(STATE);
                    assert.equal(awake.resting, false, where + ': not resting while someone is there');
                    assert.equal(awake.stepping, true, where + ': the showcase goes through the apps by itself');
                    assert.equal(awake.orb, 'orb-drift running', where + ': the background lights drift');
                    assert.ok(awake.scene.length >= 2 && awake.scene.every((s) => s === 'running'), where + ': the scene on stage moves');
                    assert.equal(awake.wide, false, where + ': no sideways scroll');
                }, { timeout: 3000 });

                // While the lights drift the page itself is hardly asked for frames: 22 style passes a second here without
                // will-change on the lights (65 on the real page), 3 to 5 with it. The least of a few seconds counts: a slide change has its own.
                let least = Infinity;
                for (let i = 0; i < 4; i++) {
                    await nudge(p);
                    const from = await p.metrics();
                    await wait(1000);
                    least = Math.min(least, (await p.metrics()).RecalcStyleCount - from.RecalcStyleCount);
                }
                assert.ok(least <= 12, where + ': the drifting lights ask the page for no frames (' + least + ' style passes a second at the least)');
                console.log('home-rest-chrome: ' + where + ' while the lights drift: ' + least + ' style passes a second');

                // Nobody touches it: a few seconds later the home rests.
                await wait(10000);
                const rest = await h.eventually(async () => {
                    const r = await p.evaluate(STATE);
                    assert.deepEqual(r.loops, [], where + ': no endless animation runs at rest (' + r.loops.join(', ') + ')');
                    assert.equal(r.resting, true, where + ': resting after a few untouched seconds');
                    return r;
                }, { timeout: 5000, every: 250 });
                assert.equal(rest.stepping, false, where + ': the showcase stops stepping');
                assert.equal(rest.orb, 'orb-drift paused', where + ': the lights hold where they are, nothing taken away');
                assert.deepEqual(rest.scene, [], where + ': the scene rests on its finished frame');
                // What is far below the first screen opens once, block by block, when the page has been still for 10 s
                // (Shared's ov-fold.js): on a loaded machine that comes late, inside the 5 s counted below (14 layouts in CI,
                // 12-30). It happens once, then never again: counted after it, not in it.
                await h.eventually(async () => assert.equal(await p.evaluate(FOLDED), 0, where + ': the lower blocks open once the page is still'), { timeout: 20000, every: 250 });
                // Counted once the page has stopped loading and the opening flourishes (the bar's icon plays three times)
                // and the 0.4 s settle glides have ended: before this change the same 5 s held 10 to 13 endless loops,
                // about 100 style passes and 18 to 29 layouts.
                await p.settle({ quietMs: 1000, maxMs: 10000 });
                await h.eventually(async () => assert.equal(await p.evaluate(BUSY), 0, where + ': the opening flourishes end'), { timeout: 15000, every: 250 });
                const a = await p.metrics();
                await wait(5000);
                const z = await p.metrics();
                const still = await p.evaluate(STATE);
                assert.equal(still.slide, rest.slide, where + ': at rest the showcase stays on the app it shows');
                assert.deepEqual(still.loops, [], where + ': still nothing loops');
                const layouts = z.LayoutCount - a.LayoutCount, styles = z.RecalcStyleCount - a.RecalcStyleCount;
                assert.ok(layouts <= 6, where + ': nothing lays out at rest (' + layouts + ' layouts in 5 s)');
                assert.ok(styles <= 15, where + ': nothing restyles at rest (' + styles + ' style passes in 5 s)');
                console.log('home-rest-chrome: ' + where + ' at rest: ' + layouts + ' layouts, ' + styles + ' style passes in 5 s');

                // One turn of the wheel wakes it at once, on the app it showed.
                await nudge(p);
                await h.eventually(async () => {
                    const woke = await p.evaluate(STATE);
                    assert.equal(woke.resting, false, where + ': the wheel wakes the home');
                    assert.equal(woke.slide, rest.slide, where + ': it wakes on the app it showed');
                    assert.equal(woke.stepping, true, where + ': the showcase goes on');
                    assert.equal(woke.orb, 'orb-drift running', where + ': the lights drift again');
                    assert.ok(woke.scene.length >= 2 && woke.scene.every((s) => s === 'running'), where + ': the scene moves again');
                }, { timeout: 2000 });

                // Off stays Off whether someone is there or not.
                await p.evaluate("document.documentElement.setAttribute('data-ov-motion', 'off')");
                await h.eventually(async () => {
                    const off = await p.evaluate(STATE);
                    assert.equal(off.stepping, false, where + ': Off never steps on its own');
                    assert.deepEqual(off.scene, [], where + ': Off shows the finished frame');
                    assert.deepEqual(off.loops, [], where + ': Off runs no loop');
                });
            } finally { await p.close(); }
        }));
        console.log('home-rest-chrome: the home rests when nobody is there and wakes at once, at 390 and 1280 px');
    } finally {
        await b.close().catch(() => {});
        await new Promise((resolve) => server.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
