'use strict';
// The showcase's Play button plays (recheck of #1508). Pressing Pause, then Play, leaves focus on the button, and with a
// mouse the pointer is still over the card: both "hold" the rotation, so Play used to change its label and do nothing
// until the person clicked somewhere else. An explicit Play wins over those holds. Real mouse and touch input, no blur.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const browser = require('openvibe-shared/browser-harness');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-showcase-play-chrome requires Chrome');
    console.log('home-showcase-play-chrome: skipped (no Chrome)');
    process.exit(0);
}

const READ = `(() => {
    const shw = document.querySelector('.shw'), pause = shw.querySelector('.shw-pause');
    return { running: shw.classList.contains('is-running'), pressed: pause.getAttribute('aria-pressed'),
        focused: document.activeElement === pause, slide: shw.querySelector('.shw-slide.is-on').id };
})()`;

async function point(p, selector) {
    await p.evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: 'center', behavior: 'instant' })`);
    return browser.eventually(async () => {
        const r = await p.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}), r = el.getBoundingClientRect();
            const x = (r.left + r.right) / 2, y = (r.top + r.bottom) / 2; return { x, y, hit: el.contains(document.elementFromPoint(x, y)) }; })()`);
        assert.ok(r.hit, selector + ' is hit-tested');
        return r;
    });
}
async function press(p, selector, touch) {
    const { x, y } = await point(p, selector);
    if (touch) {
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    }
}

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
        const base = 'http://127.0.0.1:' + server.address().port;
        for (const [width, touch] of [[1280, false], [390, true]]) {
            const where = width + 'px ' + (touch ? 'touch' : 'mouse');
            const ctx = await b.newContext();
            const page = await browser.openPage(b, ctx, { width, height: 900, block: ['https://*'] });
            try {
                if (touch) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
                await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'localStorage.setItem("ov_display", JSON.stringify({ motion: "full" }));' });
                await page.goto(base + '/', { quietMs: 120, minMs: 80, maxMs: 7000 });
                await press(page, '.shw-pause', touch);
                await browser.eventually(async () => {
                    const r = await page.evaluate(READ);
                    assert.equal(r.pressed, 'true', where + ': Pause pressed');
                    assert.equal(r.running, false, where + ': paused');
                });
                await press(page, '.shw-pause', touch);
                const played = await browser.eventually(async () => {
                    const r = await page.evaluate(READ);
                    assert.equal(r.pressed, 'false', where + ': Play pressed');
                    // Focus stays on the button (and the mouse over the card): the case a person meets.
                    if (!touch) assert.equal(r.focused, true, where + ': focus is still on the button');
                    assert.equal(r.running, true, where + ': Play actually plays, focus and hover notwithstanding');
                    return r;
                });
                await browser.eventually(async () => {
                    const r = await page.evaluate(READ);
                    assert.notEqual(r.slide, played.slide, where + ': the next site comes on by itself after Play');
                }, { timeout: 8000, every: 200 });
                if (!touch) {
                    // After Play the pointer is still inside the card, so moving it onto the stage fires no pointerenter.
                    // Pointing at the slide's own link must still hold it: it must not swap to another site under the
                    // pointer just before the click.
                    const { x, y } = await point(page, '.shw-slide.is-on .shw-go');
                    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
                    const pointed = await browser.eventually(async () => {
                        const r = await page.evaluate(READ);
                        assert.equal(r.running, false, where + ': pointing at the slide after Play holds it');
                        return r;
                    });
                    await press(page, '.shw-pause', touch);
                    await press(page, '.shw-pause', touch);
                    await browser.eventually(async () => {
                        const r = await page.evaluate(READ);
                        assert.equal(r.pressed, 'false', where + ': Play pressed again');
                        assert.equal(r.running, true, where + ': Play plays again with the pointer back on the button');
                        assert.equal(r.slide, pointed.slide, where + ': the pointed slide stayed while held');
                    });
                }
                // Leaving and coming back still holds it (hover and focus keep their meaning after Play).
                if (!touch) {
                    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
                    const { x, y } = await point(page, '.shw-next');
                    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
                    await browser.eventually(async () => assert.equal((await page.evaluate(READ)).running, false, where + ': a new hover holds it again'));
                }
                console.log('home-showcase-play-chrome: ' + where + ' Pause then Play plays with focus on the button');
            } finally { await page.close(); await ctx.dispose(); }
        }
    } finally {
        if (b) await b.close();
        await new Promise((resolve) => server.close(resolve));
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
