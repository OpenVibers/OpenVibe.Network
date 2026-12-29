'use strict';
// openvibe.link's pages paint the right colours at the first frame (the owner, 12-25: "the page flashes"). Their heads
// loaded theme-loader.js deferred, behind nothing (/, /automations) or behind a script that knows only a theme the
// visitor picked (ov_theme, the /machines hub, whose look-boot marker was never filled), so a visitor on the default
// look saw the stylesheet's blue turn to the theme's teal. In a real Chrome, on Link's own host: the first visit lets
// the page finish; the second holds back every outside script, so only what is in the page itself can paint, and it
// must paint the same --accent and --bg-primary the finished first visit had. At 390 and 1280, dark and light.
//   node test/link-first-paint-chrome.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const { createLinkRoutes } = require('../server/link/routes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('link-first-paint-chrome: skipped (no Chrome; set CHROME_BIN)');
    process.exit(0);
}

const PAGES = ['/', '/automations', '/machines?sso=none'];
const releaseApi = { latest: async () => ({ version: 'v1.0.0', installUrl: 'https://github.com/OpenVibers/OpenVibe.Link/releases/download/v1.0.0/install.sh' }) };
const app = express();
app.use(createLinkRoutes({ releaseId: 'rel_test', releaseApi }));
// The hub is for a signed-in person (signed out, its script goes to /login): this stub account is who it shows.
app.get('/api/auth/me', (req, res) => res.json({ user: { id: 7, username: 'linker', display_name: 'Linker' }, features: {} }));
app.use('/shared', express.static(path.dirname(require.resolve('openvibe-shared/package.json'))));
// What no file holds, Shared answers itself, as server/index.js serveShared does: theme-season.css (4.575) is today's
// season, which the hub's head links first so a default look paints it before any script.
app.use('/shared', require('openvibe-shared/serve').handler());
app.use(express.static(path.join(__dirname, '..', 'public')));
app.use((req, res) => res.status(404).json({ error: 'not_found' }));

const colours = `(() => { const s = getComputedStyle(document.documentElement);
    return { accent: s.getPropertyValue('--accent').trim(), bg: s.getPropertyValue('--bg-primary').trim() }; })()`;

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'network-link-first-paint-'));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
    const port = server.address().port;
    // openvibe.link is this test's server; every other host is unreachable.
    const browser = await h.launch({ tmpDir: dir, args: ['--no-proxy-server', '--host-resolver-rules=MAP openvibe.link 127.0.0.1, MAP * ~NOTFOUND'] });
    const base = `http://openvibe.link:${port}`;
    try {
        for (const width of [390, 1280]) {
            for (const scheme of ['dark', 'light']) {
                for (const p of PAGES) {
                    const context = await browser.newContext();
                    try {
                        const at = `${p} at ${width}px, ${scheme}`;
                        const media = { features: [{ name: 'prefers-color-scheme', value: scheme }] };
                        // The first visit: a visitor on the default look, the page left to finish.
                        const first = await h.openPage(browser, context, { width, height: 850 });
                        await first.send('Network.setCookie', { url: base, name: 'ov_token', value: 'test-token' });
                        await first.send('Emulation.setEmulatedMedia', media);
                        await first.goto(base + p, { minMs: 300, quietMs: 300, maxMs: 8000 });
                        assert.equal(first.state.doc && first.state.doc.status, 200, `${at}: the page answers`);
                        assert.equal(await first.evaluate('location.pathname'), p.split('?')[0], `${at}: the first visit stays on the page`);
                        const done = await h.eventually(async () => {
                            const c = await first.evaluate(colours);
                            const kept = await first.evaluate("!!localStorage.getItem('ov_paint')");
                            return c.accent && c.bg && kept ? c : null;
                        });
                        await first.close();
                        // The second visit: every script file held back, so only the page's own bytes can paint.
                        const second = await h.openPage(browser, context, { width, height: 850, block: ['*.js', '*.js?*', '*.mjs'] });
                        await second.send('Emulation.setEmulatedMedia', media);
                        await second.goto(base + p, { minMs: 100, quietMs: 200, maxMs: 8000 });
                        const ran = [...second.state.urls].filter((u) => /\.m?js(\?|$)/.test(u));
                        assert.ok(ran.length > 0, `${at}: the page asks for its scripts (and they are held back)`);
                        const painted = await second.evaluate(colours);
                        assert.deepEqual(painted, done, `${at}: the first paint of the second visit has the finished page's colours`);
                        await second.close();
                    } finally {
                        await context.dispose();
                    }
                }
            }
        }
        console.log('link first paint: /, /automations and /machines paint the finished colours before any script file runs');
    } finally {
        await browser.close();
        server.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
