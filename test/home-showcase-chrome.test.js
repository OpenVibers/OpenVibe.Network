'use strict';
// Chromium at the two shipped breakpoints. Pause, Next and swipes use native input, not DOM clicks or scrollLeft assignments.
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

const modes = [
    // Real Shared choices: Auto (device requests reduced motion), Full, Calm ("reduced"), Off.
    { setting: 'auto', device: 'reduce', attr: 'reduced', step: '8000ms', speed: '1.7' },
    { setting: 'full', device: 'reduce', attr: 'full', step: '5200ms', speed: '' },
    { setting: 'reduced', device: 'no-preference', attr: 'reduced', step: '8000ms', speed: '1.7' },
    { setting: 'off', device: 'no-preference', attr: 'off', step: '5200ms', speed: '' },
];
const ORDER = ['shw-expert', 'shw-actor', 'shw-bot', 'shw-codes', 'shw-community', 'shw-compare', 'shw-games', 'shw-live', 'shw-media-hub', 'shw-services', 'shw-exchange'];
const WORD = ['AI.', 'Agents.', 'Bots.', 'Code.', 'Community.', 'Compare.', 'Games.', 'Live.', 'Video.', 'Services.', 'Exchange.'];
const evalFn = (tab, f, ...args) => tab.evaluate('(' + f.toString() + ')(...' + JSON.stringify(args) + ')');
const READ = () => {
    const shw = document.querySelector('.shw'), track = document.querySelector('.shw-track');
    const tile = shw.querySelector('.shw-tile.is-on'), slide = shw.querySelector('.shw-slide.is-on');
    const pause = shw.querySelector('.shw-pause'), dot = shw.querySelector('.shw-dot.is-on');
    const t = track.getBoundingClientRect(), o = tile.getBoundingClientRect(), s = shw.getBoundingClientRect();
    const visible = (el, clip) => {
        if (!el) return false;
        const r = el.getBoundingClientRect(), v = visualViewport;
        const x = v?.offsetLeft || 0, y = v?.offsetTop || 0;
        return r.width > 0 && r.height > 0
            && r.right > Math.max(clip.left, x) && r.left < Math.min(clip.right, x + (v?.width || innerWidth))
            && r.bottom > Math.max(clip.top, y) && r.top < Math.min(clip.bottom, y + (v?.height || innerHeight));
    };
    const scene = slide.querySelector('.shw-vis');
    // Shared deliberately pauses infinite loops clipped outside the viewport. Only the active
    // scene/tile belong to this assertion, not offstage slides or the offscreen Live icon.
    const loops = [...scene.querySelectorAll('*')]
        .filter((e) => visible(e, scene.getBoundingClientRect()) && !e.hasAttribute('data-ov-offscreen'))
        .map((e) => getComputedStyle(e));
    loops.push(getComputedStyle(tile, '::after'));
    const liveDot = tile.querySelector('.shw-bd-live>i');
    const badge = visible(liveDot, t) ? getComputedStyle(liveDot) : null;
    const animated = loops.filter((cs) => cs.animationName !== 'none');
    return {
        attr: document.documentElement.dataset.ovMotion || '',
        js: shw.classList.contains('is-js'), running: shw.classList.contains('is-running'),
        doc: document.documentElement.scrollWidth, client: document.documentElement.clientWidth,
        inside: s.left >= -0.5 && s.right <= document.documentElement.clientWidth + 0.5,
        offCentre: Math.abs((o.left + o.right) / 2 - (t.left + t.right) / 2),
        // 12-19 (the owner: "STILL CUT OFF AND NOT ALLOWING OVERFLOW"): the card lets the strip through, and the zoomed
        // tile is whole inside the strip (its top and bottom, with room for the badge and glow under it)
        cardClips: getComputedStyle(shw).overflow !== 'visible', tileWhole: o.top >= t.top + 4 && o.bottom <= t.bottom - 12,
        slide: slide.id, lit: (document.querySelector('.hw.is-lit') || {}).textContent || '',
        visibleSlides: [...shw.querySelectorAll('.shw-slide')].filter((x) => {
            const css = getComputedStyle(x); return css.visibility === 'visible' && Number(css.opacity) > 0;
        }).length,
        pause: pause.getAttribute('aria-pressed'), label: pause.getAttribute('aria-label'),
        step: shw.style.getPropertyValue('--shw-step'), speed: getComputedStyle(shw).getPropertyValue('--shw-k').trim(),
        names: animated.map((cs) => cs.animationName), states: animated.map((cs) => cs.animationPlayState),
        badge: badge ? { name: badge.animationName, state: badge.animationPlayState } : null,
        progress: getComputedStyle(dot, '::after').animationName,
    };
};
const read = (p) => evalFn(p, READ);
const rect = (p, selector) => evalFn(p, (selector) => {
    const el = document.querySelector(selector), r = el.getBoundingClientRect(), vv = visualViewport;
    const ox = vv?.offsetLeft || 0, oy = vv?.offsetTop || 0;
    const left = Math.max(ox, r.left) + 10, right = Math.min(ox + (vv?.width || innerWidth), r.right) - 10;
    const top = Math.max(oy, r.top), bottom = Math.min(oy + (vv?.height || innerHeight), r.bottom);
    const x = (left + right) / 2, y = (top + bottom) / 2;
    const hit = (u) => el.contains(document.elementFromPoint(u, y));
    return { left: left - ox, right: right - ox, x: x - ox, y: y - oy, hit: hit(x) && hit(right - 6), visible: bottom - top, scroll: el.scrollLeft, max: el.scrollWidth - el.clientWidth };
}, selector);
async function focusView(p, selector) {
    await evalFn(p, (s) => document.querySelector(s).scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), selector);
    return browser.eventually(async () => {
        const r = await rect(p, selector);
        assert.ok(r.hit && r.right > r.left && r.visible > 24, selector + ' is visibly hit-tested');
        return r;
    });
}
async function press(p, selector, width) {
    const { x, y } = await focusView(p, selector);
    if (width < 700) {
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
        await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
        await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
    }
    // Carousel hover/focus also holds the timer. Do not let those mask a broken explicit Pause.
    await p.evaluate('document.activeElement.blur()');
}
// Expose the real scheduled callback without waiting 5–8 seconds per width, theme and motion cell.
function controlShowcaseClock() {
    const set = window.setTimeout, clear = window.clearTimeout, pending = new Map();
    let serial = 0;
    window.setTimeout = (fn, ms, ...args) => {
        if (ms !== 5200 && ms !== 8000) return set(fn, ms, ...args);
        const id = --serial;
        pending.set(id, () => fn(...args));
        return id;
    };
    window.clearTimeout = (id) => (id < 0 ? pending.delete(id) : clear(id));
    window.takeShowcaseTick = () => {
        const first = pending.keys().next();
        if (first.done) return false;
        const fn = pending.get(first.value);
        pending.delete(first.value);
        fn();
        return true;
    };
}
async function oneStage(p, expected, where) {
    const result = await evalFn(p, () => {
        const slides = [...document.querySelectorAll('.shw-slide')];
        const painted = (s) => {
            const c = getComputedStyle(s);
            return c.visibility === 'visible' && Number(c.opacity) > 0.01;
        };
        const exposed = (s) => !s.inert && s.getAttribute('aria-hidden') === 'false' && getComputedStyle(s.querySelector('.shw-go')).pointerEvents !== 'none';
        return {
            painted: slides.filter(painted).map((s) => s.id),
            exposed: slides.filter(exposed).map((s) => s.id),
            focus: document.activeElement?.closest('.shw-slide')?.id || null,
            lit: document.querySelector('.hw.is-lit')?.textContent || '',
        };
    });
    assert.deepEqual(result.painted, [ORDER[expected]], where + ': one painted slide immediately');
    assert.deepEqual(result.exposed, result.painted, where + ': only the painted slide can be acted on');
    assert.equal(result.lit, WORD[expected], where + ': the headline moves with the stage');
    return result;
}
async function touchTargets(p, where) {
    await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
    const r = await evalFn(p, () => ({
        touch: matchMedia('(any-pointer: coarse), (hover: none)').matches,
        links: [...document.querySelectorAll('.hero-words a')].map((a) => {
            const b = a.getBoundingClientRect(); return { text: a.textContent, w: b.width, h: b.height, display: getComputedStyle(a).display };
        }),
        noOverflow: document.documentElement.scrollWidth === document.documentElement.clientWidth,
    }));
    assert.ok(r.touch && r.links.length > 1 && r.noOverflow, where + ': touch links fit the viewport');
    for (const l of r.links) assert.ok(l.w >= 44 && l.h >= 44 && l.display === 'inline-flex', where + ': ' + l.text + ' has a 44×44px link box (' + l.w + '×' + l.h + ')');
}
async function flick(p, direction) {
    const { x, y } = await focusView(p, '.shw-stage');
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    try {
        for (let i = 1; i <= 6; i++) await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + direction * i * 16, y }] });
    } finally { await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }
}

async function swipe(p, selector, where) {
    const r = await focusView(p, selector);
    assert.ok(r.max > 100, where + ' overflows its own region');
    assert.equal(r.scroll, 0, where + ' begins at the first slide or tile');
    const x = r.right - 6, y = r.y, distance = (r.right - r.left) * 0.83;
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    try {
        for (let i = 1; i <= 10; i++) {
            await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x - distance * i / 10, y }] });
        }
    } finally {
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await browser.eventually(async () => assert.ok((await rect(p, selector)).scroll > 80, where + ' actually scrolls on a touch swipe'));
}

/**
 * Runs `fn` over `items` with at most `limit` in flight, settling every started item before
 * rethrowing the first failure: teardown (browser close) never runs under a check still in flight.
 */
async function runBounded(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async (_, lane) => {
        while (next < items.length) {
            const i = next++;
            try { await fn(items[i], i, lane); results[i] = { ok: true }; }
            catch (e) { results[i] = { ok: false, error: e }; }
        }
    }));
    const bad = results.find((r) => r && !r.ok);
    if (bad) throw bad.error;
}

(async () => {
    activity.setEnabled(false);
    const app = express();
    // All cases use the same real, read-only SSR fixture; don't rebuild identical HTML per request.
    const html = home.render().html;
    app.get('/', (_req, res) => res.type('html').send(html));
    app.get('/without-js/:setting', (req, res) => {
        const mode = modes.find((m) => m.setting === req.params.setting);
        if (!mode) return res.sendStatus(404);
        // With scripts disabled the app's preference loader cannot run; set only the initial CSS attribute.
        const attr = mode.setting === 'auto' ? '' : ' data-ov-motion="' + mode.attr + '"';
        return res.type('html').send(html.replace('<html lang="en">', '<html lang="en"' + attr + '>'));
    });
    app.use('/shared', shared.handler());
    app.use(express.static(path.join(__dirname, '..', 'public')));
    const server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    let b;
    let primary = null;
    try {
        b = await browser.launch({ tmpDir: process.env.TMPDIR });
        const base = 'http://127.0.0.1:' + server.address().port;
        // Each lane has its own isolated browser context. Reuse its asset cache with a fresh page
        // and cleared origin storage for every width x mode x theme case; a lane is never shared
        // by concurrent cases. Four pages at most, all settled before browser teardown.
        const lanes = await Promise.all(Array.from({ length: 4 }, () => b.newContext()));
        const tasks = [];
        for (const width of [390, 1280]) for (const mode of modes) for (const theme of ['paper', 'vibe']) tasks.push([width, mode, theme]);
        try {
        await runBounded(tasks, lanes.length, async ([width, mode, theme], _i, lane) => {
            const where = width + 'px ' + theme + ' ' + mode.setting, off = mode.setting === 'off';
            const ctx = lanes[lane];
            const page = await browser.openPage(b, ctx, { width, height: 900, block: ['https://*'] });
            try {
                await page.send('Storage.clearDataForOrigin', { origin: base, storageTypes: 'cookies,local_storage,indexeddb,cache_storage,service_workers' });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: mode.device }] });
                await page.send('Page.addScriptToEvaluateOnNewDocument', {
                    source: 'localStorage.setItem("ov_display",' + JSON.stringify(JSON.stringify({ motion: mode.setting, scheme: 'manual', seasonal: 'off' })) + ');'
                        + 'localStorage.setItem("ov_theme",' + JSON.stringify(JSON.stringify({ id: theme })) + ');('
                        + controlShowcaseClock.toString() + ')();',
                });
                // Navigation readiness is the real document and applied root theme, not network quiet.
                const nav = await page.send('Page.navigate', { url: base + '/' });
                assert.ok(!nav.errorText, where + ': navigation succeeded');
                await browser.eventually(async () => {
                    const result = await page.evaluate('({ url: location.href, ready: document.readyState, theme: document.documentElement.dataset.theme })');
                    assert.equal(result.url, base + '/', where + ': loaded the fixture');
                    assert.equal(result.ready, 'complete', where + ': document and styles loaded');
                    assert.equal(result.theme, theme, where + ': applied the saved theme');
                }, { timeout: 30000 });
                await touchTargets(page, where);
                if (width > 700) await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
                await focusView(page, '.shw-pause');
                // The home rests once nobody has been there for a few seconds (server/home/rest-client.js), and a loaded
                // machine can take that long to get here: someone moves the pointer, off the card, first.
                await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
                const before = await browser.eventually(async () => {
                    const r = await read(page);
                    assert.equal(r.attr, mode.attr, where + ': applied the actual Shared preference');
                    assert.equal(r.running, !off, where + ': only Off starts with no automatic movement');
                    assert.equal(r.step, mode.step, where + ': rotation interval');
                    assert.equal(r.speed, mode.speed, where + ': scene speed');
                    assert.ok(r.js && r.inside && r.doc === r.client && r.offCentre <= 3, where + ': centered with no side overflow');
                    assert.ok(!r.cardClips && r.tileWhole, where + ': the app strip is not cut by the card, the zoomed tile is whole');
                    assert.ok(off ? r.names.length === 0 : r.names.length >= 2 && r.states.every((x) => x === 'running'), where + ': scene and decorations match the motion mode');
                    return r;
                });
                const initial = ORDER.indexOf(before.slide);
                assert.ok(initial >= 0 && before.lit === WORD[initial], where + ': active slide matches headline');
                assert.equal(await page.evaluate('window.takeShowcaseTick()'), !off, where + ': only the motion-enabled modes schedule an automatic step');
                await oneStage(page, off ? initial : (initial + 1) % ORDER.length, where + ' automatic');
                await press(page, '.shw-pause', width);
                const paused = await browser.eventually(async () => {
                    const r = await read(page);
                    assert.equal(r.pause, 'true', where + ': real click pauses');
                    assert.equal(r.label, 'Play the showcase', where + ': pause is announced');
                    assert.equal(r.running, false, where + ': rotation is held even after leaving the control');
                    assert.equal(r.progress, 'none', where + ': progress is stopped');
                    assert.ok(off ? r.names.length === 0 : r.states.length >= 2 && r.states.every((s) => s === 'paused'), where + ': active scene and tile glow actually freeze');
                    return r;
                });
                const at = ORDER.indexOf(paused.slide);
                assert.ok(at >= 0, where + ': captured the slide that was actually paused');
                await press(page, '.shw-next', width);
                await oneStage(page, (at + 1) % ORDER.length, where + ' Next');
                await browser.eventually(async () => {
                    const r = await read(page);
                    assert.equal(r.slide, ORDER[(at + 1) % ORDER.length], where + ': manual Next works while paused');
                    assert.equal(r.lit, WORD[(at + 1) % ORDER.length], where + ': its headline word is lit');
                    assert.ok(r.offCentre <= 3 && r.visibleSlides === 1, where + ': new slide is the only centered slide');
                    assert.ok(off ? r.names.length === 0 : r.states.length >= 2 && r.states.every((s) => s === 'paused'), where + ': new scene stays frozen');
                });
                await press(page, '.shw-prev', width);
                await oneStage(page, at, where + ' Previous');
                await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await flick(page, -1);
                await oneStage(page, (at + 1) % ORDER.length, where + ' swipe left');
                await flick(page, 1);
                await oneStage(page, at, where + ' swipe right');
                if (width > 700) await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
                await page.evaluate('document.querySelector(".shw-slide.is-on .shw-go").focus({preventScroll:true})');
                await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
                await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 });
                const focused = await oneStage(page, (at + 1) % ORDER.length, where + ' keyboard');
                assert.equal(focused.focus, focused.painted[0], where + ': focus travels to the new visible action');
                await page.evaluate('document.activeElement.blur()');
                await press(page, '.shw-pause', width);
                await browser.eventually(async () => {
                    const r = await read(page);
                    assert.equal(r.pause, 'false', where + ': real click re-enables playback');
                    assert.equal(r.running, !off, where + ': Play cannot override global Off');
                    assert.ok(off ? r.names.length === 0 : r.states.every((s) => s === 'running'), where + ': enabled loops resume only if allowed');
                });

                // Choose Live as setup, then use the same physical control with the blinking badge actually in view.
                await page.evaluate('document.querySelector(\'.shw-tile[href="#shw-live"]\').click()');
                const liveBadge = async (state) => {
                    await browser.eventually(async () => {
                        const r = await read(page);
                        assert.equal(r.slide, 'shw-live', where + ': Live is on stage for the badge check');
                        assert.ok(r.offCentre <= 3, where + ': the Live tile is centered, not clipped');
                        assert.ok(r.badge, where + ': the actual LIVE indicator is visible');
                        assert.equal(r.badge.name, off ? 'none' : 'shw-blink', where + ': the Live indicator obeys the selected motion mode');
                        if (!off) assert.equal(r.badge.state, state, where + ': visible LIVE indicator is ' + state);
                    });
                };
                await liveBadge('running');
                await press(page, '.shw-pause', width);
                await liveBadge('paused');
                await press(page, '.shw-pause', width);
                await liveBadge('running');
            } finally { await page.close(); }

            console.log('home-showcase-chrome: ' + where + ' touch targets, automatic/manual steps, swipes and keyboard');
            if (theme !== 'vibe') return;
            const staticPage = await browser.openPage(b, ctx, { width, height: 900, js: false, block: ['https://*'] });
            try {
                await staticPage.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: mode.device }] });
                await staticPage.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await staticPage.goto(base + '/without-js/' + mode.setting, { quietMs: 0, minMs: 0, maxMs: 30000 });
                // CDP inspection after the document parsed does not retroactively run its scripts.
                await staticPage.send('Emulation.setScriptExecutionDisabled', { value: false });
                const fallback = await staticPage.evaluate('({ js: document.querySelector(".shw").classList.contains("is-js"), sl: document.querySelectorAll(".shw-slide .shw-go[href]").length, hidden: document.querySelector(".shw-ctl").hidden })');
                assert.deepEqual(fallback, { js: false, sl: ORDER.length, hidden: true }, where + ': SSR links remain and there are no dead controls');
                await swipe(staticPage, '.shw-track', where + ' no-JS tile strip');
                await swipe(staticPage, '.shw-stage', where + ' no-JS stage');
            } finally { await staticPage.close(); }
            console.log('home-showcase-chrome: ' + where + ' Pause/Play, centering, Next, real no-JS swipes');
        });
        } catch (e) { primary = e; }
        finally { await Promise.all(lanes.map(ctx => ctx.dispose())); }
    } catch (e) { if (!primary) primary = e; }
    const cleanupErrors = [];
        if (b) { try { await b.close(); } catch (e) { cleanupErrors.push(e); } }
        try { await new Promise((resolve) => server.close(resolve)); } catch (e) { cleanupErrors.push(e); }
        if (primary) {
            for (const e of cleanupErrors) console.error('home-showcase-chrome: cleanup failed:', e);
            throw primary;
        }
        if (cleanupErrors.length === 1) throw cleanupErrors[0];
        if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'home-showcase-chrome: cleanup failed');
})().catch((err) => { console.error(err); process.exitCode = 1; });
