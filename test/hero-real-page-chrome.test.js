'use strict';
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('hero-real-page-chrome: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const t = await bootServer({ child: true });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-real-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir: tmp });
        // Each width is an independent read-only page on the same server: check them in parallel
        // (separate contexts, same assertions and log lines as the sequential loop).
        await Promise.all([390, 900, 901].map(async (width) => {
            const context = await browser.newContext();
            const p = await h.openPage(browser, context, { width, height: 844 });
            try {
                await p.goto(t.base + '/', { maxMs: 20000 });
                assert.equal(p.state.doc?.status, 200, width + ': real homepage response');
                const r = await p.evaluate(`(() => {
                    const h = document.querySelector('.hero h1.hero-words');
                    const s = document.querySelector('.hero-sky .shw');
                    if (!h || !s) return null;
                    const a = h.getBoundingClientRect(), b = s.getBoundingClientRect(), d = document.documentElement;
                    return { ht: a.top, st: b.top, hl: a.left, sl: b.left, doc: d.scrollWidth, client: d.clientWidth };
                })()`);
                assert.ok(r, width + ': the real headline and showcase both render');
                assert.equal(r.doc, r.client, width + ': no overflow');
                assert.ok(r.ht < r.st, width + ': the headline (' + r.ht + ') precedes the showcase (' + r.st + ')');
                console.log('hero-real-page-chrome: ' + width + 'px heading top ' + Math.round(r.ht) + ' left ' + Math.round(r.hl)
                    + ', showcase top ' + Math.round(r.st) + ' left ' + Math.round(r.sl) + ', no overflow');
            } finally {
                await p.close();
                await context.dispose();
            }
        }));
    } finally {
        if (browser) await browser.close();
        await t.stop();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
