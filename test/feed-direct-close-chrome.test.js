'use strict';
// Plan 83 (dot-backlog: "Feed has a usable and discoverable close/back path from both page and menu, keyboard and
// phone"): openvibe.network/feed typed into a browser. It used to answer raw JSON (a 302 to /api/v1/feed): no Close, no
// Back, no menu. A page load now lands on the home with the menu's Feed open, and in real headless Chrome at 390 and
// 1280 px, dark and light, Feed shows one visible Close and closes three ways (Close by Enter on a computer, where focus
// starts on it, or a tap on a phone, Escape, the browser's Back) onto the home, with no extra history
// entry; a later Back still leaves the site. A script, a reader or curl still gets the JSON feed, filters kept.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('feed-direct-close-chrome: skipped'); process.exit(0); }

const ask = (base, pathname, headers) => new Promise((resolve, reject) => {
    const req = http.get(base + pathname, { headers }, (res) => { res.resume(); resolve({ status: res.statusCode, location: res.headers.location, vary: String(res.headers.vary || '') }); });
    req.on('error', reject);
});

// The bar's menu button that shows at this width (the burger on a phone, the orb on a computer).
const OPENER = `[...document.querySelectorAll('.openvibe-navbar #openvibe-burger, .openvibe-navbar #openvibe-search-btn')].find((b) => b.getBoundingClientRect().width > 0)`;
const state = `(() => {
  const opener = ${OPENER};
  return {
    open: !!document.querySelector('.ovs.is-open'),
    feed: !!document.querySelector('.ovs.is-open [data-tab="feed"][aria-selected="true"]'),
    expanded: opener ? opener.getAttribute('aria-expanded') : null,
    href: location.pathname + location.search + location.hash,
    home: !!document.querySelector('main, #main, .hero'),
    sideways: document.documentElement.scrollWidth > innerWidth + 1,
    dark: document.documentElement.getAttribute('data-theme-mode') !== 'light'
  };
})()`;
// The one named, visible, unobscured Close at this width, and whether a finger 22 px from its centre still hits it
// (its tap area may reach past the round it draws).
const closeTarget = `(() => [...document.querySelectorAll('.ovs.is-open button[aria-label="Close the menu"]')].flatMap((b) => {
   const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, cs = getComputedStyle(b);
   return !document.querySelector('.ovs.is-entering') && r.width >= 36 && r.height >= 36 && cs.visibility === 'visible' && cs.display !== 'none' &&
     r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight && b.contains(document.elementFromPoint(x, y))
     ? [{ x, y, cls: b.className, hit44: [[-22, 0], [22, 0], [0, -22], [0, 22]].every(([dx, dy]) => b.contains(document.elementFromPoint(x + dx, y + dy))) }] : [];
}))()`;

async function key(p, k) {
    const codes = { Enter: 13, Escape: 27, Tab: 9 };
    const base = { key: k, code: k, windowsVirtualKeyCode: codes[k], nativeVirtualKeyCode: codes[k] };
    await p.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyDown' }, base, k === 'Enter' ? { text: '\r' } : {}));
    await p.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
}
async function tap(p, pt) {
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }] });
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}
async function historyTo(p, index) {
    const hst = await p.send('Page.getNavigationHistory');
    assert.ok(hst.entries[index], 'real browser entry exists');
    await p.send('Page.navigateToHistoryEntry', { entryId: hst.entries[index].id });
}

async function verify(browser, base, width, theme) {
    const ctx = await browser.newContext();
    const phone = width === 390;
    const tag = width + 'px ' + theme;
    let p;
    try {
        p = await h.openPage(browser, ctx, { width, height: 844 });
        await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
        await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('ov_display',JSON.stringify({scheme:'auto',at:Date.now()}));" });

        // The person comes from somewhere else, then types openvibe.network/feed.
        const arrive = async (how) => {
            await p.goto(base + '/robots.txt', { minMs: 50, quietMs: 50, maxMs: 4000 });
            const before = (await p.send('Page.getNavigationHistory')).currentIndex;
            await p.goto(base + '/feed', { minMs: 100, quietMs: 150, maxMs: 15000 });
            await h.eventually(async () => {
                const x = await p.evaluate(state);
                // (aria-expanded while open is Shared's: navbar.js draws the bar again as its CSS and the Frame arrive, and the
                // button it marks can be the one it replaced. Closed, it must read false, checked below.)
                assert.deepEqual([x.open, x.feed, x.href], [true, true, '/'], tag + ' ' + how + ': /feed opens the home with Feed open');
                assert.equal(x.home, true, tag + ': the home is under the menu');
                assert.equal(x.sideways, false, tag + ': no sideways scroll');
                assert.equal(x.dark, theme === 'dark', tag + ': the ' + theme + ' look');
                // The home is one entry (the 302 adds none) and the open menu one more, which its closing takes back.
                assert.equal((await p.send('Page.getNavigationHistory')).currentIndex, before + 2, tag + ' ' + how + ': the home and the menu entry');
            }, { timeout: 10000 });
            let t;
            await h.eventually(async () => {
                t = await p.evaluate(closeTarget);
                assert.equal(t.length, 1, tag + ' ' + how + ': one visible, named Close');
            });
            if (phone) assert.ok(t[0].hit44, tag + ': Close is a 44 px target on a phone (' + t[0].cls + ')');
            return { before, close: t[0] };
        };
        const closed = (how, before) => h.eventually(async () => {
            const x = await p.evaluate(state);
            assert.deepEqual([x.open, x.expanded, x.href, x.home], [false, 'false', '/', true], tag + ' ' + how + ': closed onto the home');
            // (Focus back on the bar's menu button is Shared's too, for the same reason: it can go to the replaced button.)
            assert.equal((await p.send('Page.getNavigationHistory')).currentIndex, before + 1, tag + ' ' + how + ': no extra history entry');
        });

        // Close as a person would: a tap on a phone; on a computer, Enter on Close.
        let at = await arrive('Close');
        if (phone) await tap(p, at.close);
        else {
            // Opened by the address, the menu puts focus on Close: Enter is the first key a keyboard needs.
            await h.eventually(async () => assert.equal(await p.evaluate(`document.activeElement && document.activeElement.getAttribute('aria-label')`), 'Close the menu', tag + ': focus starts on Close'));
            await key(p, 'Enter');
        }
        await closed('Close', at.before);

        at = await arrive('Escape');
        await key(p, 'Escape');
        await closed('Escape', at.before);

        at = await arrive('Back');
        await historyTo(p, at.before + 1);
        await closed('Back', at.before);
        await historyTo(p, at.before);
        await h.eventually(async () => assert.equal(await p.evaluate('location.pathname'), '/robots.txt', tag + ': the next Back leaves the home'));
        console.log('feed-direct-close-chrome: ' + tag + ': /feed opens Feed on the home; Close, Escape and Back close it');
    } finally {
        if (p) { try { await p.close(); } catch { /* the context goes next */ } }
        await browser.send('Target.disposeBrowserContext', { browserContextId: ctx.id });
    }
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-feed-direct-'));
    const launched = h.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] })
        .then((b) => ({ b }), (error) => ({ error }));
    let t, primary = null;
    try {
        t = await bootServer({ child: true });
        // A page load (what a browser sends when a person types the address) goes to the home with Feed open.
        const doc = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'sec-fetch-dest': 'document' };
        let r = await ask(t.base, '/feed?tab=clips', doc);
        assert.deepEqual([r.status, r.location], [302, '/#ov-menu=feed'], 'a page load of /feed opens Feed on the home');
        assert.match(r.vary, /Accept/i); assert.match(r.vary, /Sec-Fetch-Dest/i);
        r = await ask(t.base, '/feed', { accept: doc.accept });
        assert.equal(r.location, '/#ov-menu=feed', 'an older browser without Sec-Fetch-Dest is a page load too');
        // Everything else still reads the JSON feed with its filters.
        for (const [why, headers] of [['curl', { accept: '*/*' }], ['JSON', { accept: 'application/json' }], ['fetch()', { accept: '*/*', 'sec-fetch-dest': 'empty' }],
            ['a frame', { accept: doc.accept, 'sec-fetch-dest': 'iframe' }], ['no Accept', {}]]) {
            r = await ask(t.base, '/feed?tab=clips&cursor=abc', headers);
            assert.deepEqual([r.status, r.location], [302, '/api/v1/feed?tab=clips&cursor=abc'], why + ' still gets the JSON feed');
        }
        const { b, error } = await launched;
        if (error) throw error;
        for (const width of [1280, 390]) for (const theme of ['dark', 'light']) await verify(b, t.base, width, theme);
    } catch (e) { primary = e; }
    const cleanupErrors = [];
    const { b, error: launchError } = await launched;
    if (launchError && primary !== launchError) cleanupErrors.push(launchError);
    if (b) { try { await b.close(); } catch (e) { cleanupErrors.push(e); } }
    if (t) { try { await t.stop(); } catch (e) { cleanupErrors.push(e); } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { cleanupErrors.push(e); }
    if (primary) { for (const e of cleanupErrors) console.error('feed-direct-close-chrome: cleanup failed:', e); throw primary; }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'feed-direct-close-chrome: cleanup failed');
})().catch((e) => { console.error(e); process.exit(1); });
