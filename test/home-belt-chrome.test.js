'use strict';
// Exercise the real Network home, with only synthetic loopback accounts/services.
const assert = require('node:assert/strict');
const { bootServer } = require('./helpers/boot-server');
const h = require('openvibe-shared/browser-harness');
const { LISTED } = require('../server/frame/sites');
const urls = LISTED.filter((s) => s.status === 'open').map((s) => `https://${s.host}/`);
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-belt-chrome: skipped (no Chrome)'); process.exit(0); }

const snapshot = `(() => {
    const belt = document.querySelector('.belt'), viewport = belt.querySelector('.belt-window'), r = viewport.getBoundingClientRect();
    const rows = [...belt.querySelectorAll('.belt-row')];
    const real = rows.flatMap(row => [...row.querySelectorAll('.belt-track:not(.belt-copy) a')]);
    const visible = real.filter(a => getComputedStyle(a).display !== 'none' && a.getBoundingClientRect().width);
    const copies = [...belt.querySelectorAll('.belt-copy')];
    const link = real.at(-1), last = link.getBoundingClientRect();
    const bounds = window.visualViewport;
    const offsetX = bounds?.offsetLeft ?? 0, offsetY = bounds?.offsetTop ?? 0;
    const left = Math.max(offsetX, r.left), right = Math.min(offsetX + (bounds?.width ?? innerWidth), r.right);
    const top = Math.max(offsetY, r.top), bottom = Math.min(offsetY + (bounds?.height ?? innerHeight), r.bottom);
    // Hit testing uses layout viewport coordinates. CDP sends the wheel in
    // visual viewport coordinates, which can differ on the unenhanced phone page.
    const lx = (left + right) / 2, ly = (top + bottom) / 2;
    const hit = right > left && bottom > top && document.elementFromPoint(lx, ly);
    const x = lx - offsetX, y = ly - offsetY;
    return { urls: real.map(a => a.href), visible: visible.length, copies: copies.length,
        cloneSafe: copies.every(c => c.inert && c.getAttribute('aria-hidden') === 'true' && !c.querySelector('[href]:not(use)') && [...c.querySelectorAll('a')].every(a => a.tabIndex === -1)),
        moving: rows.map(row => getComputedStyle(row).animationName), duration: getComputedStyle(rows[0]).animationDuration,
        plays: getComputedStyle(rows[0]).animationPlayState, mode: document.documentElement.dataset.ovMotion || '',
        scroll: viewport.scrollLeft, scrollWidth: viewport.scrollWidth, client: viewport.clientWidth,
        overflow: getComputedStyle(viewport).overflowX, x, y, hit: !!hit && viewport.contains(hit),
        lastInView: last.right <= r.right + 1 && last.left >= r.left - 1 && last.width > 0,
        control: belt.querySelector('.belt-toggle').textContent, controlHidden: belt.querySelector('.belt-toggle').hidden,
        wide: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        fits: r.left >= -1 && r.right <= document.documentElement.clientWidth + 1 };
})()`;

function full(x, pageFit = true) {
    assert.deepStrictEqual(x.urls, urls, 'the registry, including Network itself, is linked exactly once');
    assert.equal(x.visible, urls.length, 'no site is cut from the layout at this width');
    assert.equal(x.fits, true, 'the scroll region fits the viewport');
    if (pageFit) assert.equal(x.wide, false, 'only the belt can scroll sideways');
}
function still(x, pageFit = true) {
    full(x, pageFit);
    assert.ok(x.moving.every(a => a === 'none'), 'no motion');
    assert.equal(x.overflow, 'auto');
}
// The belt is about two screens down: on a fresh visit it is folded until the reader gets near it (server/home/render.js
// FOLD_FIRST, openvibe-shared docs/fold.md), so each visit goes near it first, as a reader does. Its place is kept folded.
const near = (p) => p.evaluate(`new Promise((done) => { const belt = document.querySelector('.belt');
    belt.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (window.OVFold) OVFold.opened(belt).then(() => done(true)); else done(true); })`);
async function showBelt(p) {
    // A fresh visit can put the belt below the taller showcase. Position the
    // page vertically before asking Chromium to deliver pointer input.
    await p.evaluate("document.querySelector('.belt-window').scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})");
    return h.eventually(async () => {
        const x = await p.evaluate(snapshot);
        assert.ok(x.hit, 'the wheel target is visible and hit-tests inside the actual belt');
        return x;
    }, { timeout: 3500 });
}
async function reachEnd(p) {
    const target = await showBelt(p);
    assert.ok(target.scrollWidth > target.client, 'there is a real horizontal distance to the last site');
    const wheel = ({ x, y }, deltaX) => p.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY: 0 });
    // A previous focus check can already have reached the last original.
    // Start at the first site so a no-op wheel cannot satisfy the assertion.
    if (target.scroll > 0) await wheel(target, -target.scrollWidth);
    const start = await h.eventually(async () => {
        const x = await p.evaluate(snapshot);
        assert.ok(x.hit && x.scroll === 0 && !x.lastInView, 'at the beginning, before the native wheel gesture');
        return x;
    }, { timeout: 3500 });
    await wheel(start, start.scrollWidth);
    await h.eventually(async () => {
        const end = await p.evaluate(snapshot);
        assert.ok(end.scroll > 0 && end.lastInView, 'the last real link is reachable by ordinary horizontal scrolling');
    }, { timeout: 3500 });
}
const key = async (p, name, keyCode) => {
    const e = { key: name, code: name, windowsVirtualKeyCode: keyCode };
    // Chromium needs the Enter character event for native <summary> activation.
    const text = name === 'Enter' ? { text: '\r', unmodifiedText: '\r' } : {};
    await p.send('Input.dispatchKeyEvent', { ...e, ...text, type: 'keyDown' });
    await p.send('Input.dispatchKeyEvent', { ...e, type: 'keyUp' });
};
const tab = (p) => key(p, 'Tab', 9);

/**
 * Runs `fn` over `items` with at most `limit` in flight, and waits for every started item to
 * settle (success or failure) before returning: the first failure is rethrown only after all
 * workers finish, so teardown (browser close) never runs under a width still in flight.
 */
async function runBounded(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            try { await fn(items[i], i); results[i] = { ok: true }; }
            catch (e) { results[i] = { ok: false, error: e }; }
        }
    }));
    const bad = results.find((r) => r && !r.ok);
    if (bad) throw bad.error;
}

async function checkDirectory(p) {
    const summary = '#network .home-fade-btn';
    const preview = '#network .home-fade-preview';
    const details = '#network .home-fade-disclosure';
    const open = () => p.evaluate(`document.querySelector('${details}').open`);
    const visiblePreview = () => p.evaluate(`document.querySelector('${preview}').getBoundingClientRect().height > 0`);
    const focusSummary = () => p.evaluate(`document.querySelector('${summary}').focus()`);
    assert.equal(await open(), false);
    assert.equal(await visiblePreview(), true);
    await focusSummary();
    await tab(p);
    assert.equal(await p.evaluate("document.activeElement.matches('#network .sc-apps-more a')"), true,
        'collapsed neighbourhoods never take focus after the disclosure control');
    await focusSummary();
    await key(p, 'Enter', 13);
    assert.equal(await open(), true, 'the native disclosure opens with the keyboard, without scripts');
    assert.equal(await visiblePreview(), false, 'the decorative preview hides when real links are revealed');
    await tab(p);
    assert.equal(await p.evaluate("document.activeElement === document.querySelector('#network .home-fade-body a')"), true);
    await focusSummary();
    await key(p, 'Enter', 13);
    assert.equal(await open(), false);
    assert.equal(await visiblePreview(), true);
}

(async () => {
    const t = await bootServer({ child: true });
    const b = await h.launch();
    try {
        // Each width runs the same scenarios on its own pages/contexts against the read-only home:
        // check both widths in parallel (within a width the scenarios stay sequential, as before).
        const checkWidth = async (width) => {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            const go = async () => { await p.goto(`${t.base}/`, { maxMs: 20000 }); await near(p); };
            await go();
            await h.eventually(async () => assert.equal((await p.evaluate(snapshot)).copies, 2), { timeout: 8000 });
            const moving = await showBelt(p);
            full(moving);
            assert.equal(moving.cloneSafe, true);
            assert.equal(moving.moving[0], 'belt-l');
            assert.deepStrictEqual(await p.evaluate("[...document.querySelectorAll('h1.hero-words a.hw')].slice(0,3).map(a=>a.textContent)"), ['AI.', 'Agents.', 'Bots.']);

            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: moving.x, y: moving.y });
            await h.eventually(async () => assert.equal((await p.evaluate(snapshot)).plays, 'paused'), { timeout: 3500 });
            await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: width - 1, y: 2 });
            await p.evaluate("document.documentElement.dataset.ovMotion='calm'");
            assert.equal((await p.evaluate(snapshot)).duration, '240s', 'Calm slows rather than disables a moving belt');
            await p.evaluate("document.documentElement.dataset.ovMotion='full';document.querySelector('.belt-toggle').focus()");
            await tab(p);
            await h.eventually(async () => still(await p.evaluate(snapshot)), { timeout: 3500 });
            assert.equal(await p.evaluate('document.activeElement.id'), 'home-site-belt');
            // Keyboard focus on a remote original scrolls it into view instead of locking the animation offscreen.
            const lastHref = await p.evaluate(`(() => {
                const links=[...document.querySelectorAll('.belt-track:not(.belt-copy) a')];
                links.at(-1).focus(); return document.activeElement.href;
            })()`);
            assert.equal(lastHref, urls.at(-1));
            await h.eventually(async () => assert.equal((await p.evaluate(snapshot)).lastInView, true), { timeout: 3500 });
            await p.evaluate("document.activeElement.blur();document.querySelector('.belt-toggle').click()");
            let paused = await p.evaluate(snapshot);
            still(paused);
            assert.equal(paused.control, 'Resume motion');
            await reachEnd(p);
            await go();
            await h.eventually(async () => {
                paused = await p.evaluate(snapshot);
                assert.equal(paused.control, 'Resume motion', 'pause persists after leaving the page');
                still(paused);
            }, { timeout: 8000 });

            await p.evaluate("document.querySelector('.belt-toggle').click();document.documentElement.dataset.ovMotion='off'");
            await h.eventually(async () => {
                const off = await p.evaluate(snapshot);
                still(off); assert.equal(off.controlHidden, true, 'global Off cannot be overridden from the belt');
            });
            await reachEnd(p);
            await p.close();

            const r = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await r.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
            await r.goto(`${t.base}/`, { maxMs: 20000 });
            await near(r);
            await h.eventually(async () => {
                const reduced = await r.evaluate(snapshot);
                still(reduced); assert.equal(reduced.controlHidden, true);
            }, { timeout: 8000 });
            await reachEnd(r);
            await r.close();

            const staticPage = await h.openPage(b, await b.newContext(), { width, height: 900 });
            // Boot without executing page scripts. Re-enable DevTools evaluation only after the document is parsed.
            await staticPage.send('Emulation.setScriptExecutionDisabled', { value: true });
            await staticPage.goto(`${t.base}/`, { maxMs: 20000 });
            await staticPage.send('Emulation.setScriptExecutionDisabled', { value: false });
            const fallback = await staticPage.evaluate(snapshot);
            still(fallback, false);
            // Other unenhanced home content may lay wider; the belt must not add document overflow.
            const pageWidths = await staticPage.evaluate(`(() => {
                const belt = document.querySelector('.belt'), before = document.documentElement.scrollWidth;
                belt.hidden = true;
                const withoutBelt = document.documentElement.scrollWidth;
                belt.hidden = false;
                return [before, withoutBelt];
            })()`);
            assert.equal(pageWidths[0], pageWidths[1], 'the unenhanced belt contributes no overall horizontal overflow');
            assert.equal(fallback.copies, 0);
            assert.equal(fallback.controlHidden, true);
            await reachEnd(staticPage);
            await checkDirectory(staticPage);
            await staticPage.close();
        };
        await runBounded([390, 1280], 2, (width) => checkWidth(width));
        console.log('home-belt-chrome: all real links at 390/1280, safe clones, keyboard visibility, hover, Calm, persistent pause, global Off and system reduce, scrollable without enhancement');
    } finally {
        await b.close().catch(() => {});
        await t.stop();
    }
})().catch((e) => { console.error(e); process.exit(1); });
