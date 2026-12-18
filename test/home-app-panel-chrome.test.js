'use strict';
// Prove the published app names fit their actual tiles, not just that their CSS ellipsis was removed.
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const browser = require('openvibe-shared/browser-harness');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-app-panel-chrome requires Chrome');
    console.log('home-app-panel-chrome: skipped (no Chrome)');
    process.exit(0);
}

const measure = () => {
    const panel = document.querySelector('.app-panel');
    const { left, right } = panel.getBoundingClientRect();
    const labels = [...panel.querySelectorAll('.ap-app')].map(tile => {
        const label = tile.lastElementChild;
        const range = document.createRange();
        range.selectNodeContents(label);
        const bounds = tile.getBoundingClientRect();
        const rects = [...range.getClientRects()];
        const font = parseFloat(getComputedStyle(label).fontSize);
        const fits = rects.length > 0 && rects.every(r => r.left >= bounds.left - 0.5 && r.right <= bounds.right + 0.5);
        const overflow = getComputedStyle(label).overflowX;
        return { label: label.textContent.trim(), href: tile.getAttribute('href'), font, fits, overflow, lines: rects.length };
    });
    return {
        labels, within: left >= 0 && right <= document.documentElement.clientWidth,
        headingAbove: document.querySelector('.hero-words').getBoundingClientRect().top < panel.getBoundingClientRect().top,
    };
};

(async () => {
    // The homepage itself is server-rendered. Serve its real renderer with the pinned Shared assets,
    // without starting the account database or making calls to the home activity backends.
    activity.setEnabled(false);
    const app = express();
    app.get('/', (_req, res) => res.type('html').send(home.render().html));
    app.use('/shared', shared.handler());
    app.use(express.static(path.join(__dirname, '..', 'public')));
    const server = await new Promise((resolve, reject) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
        s.once('error', reject);
    });
    let b;
    try {
        b = await browser.launch({ tmpDir: process.env.TMPDIR });
        const ctx = await b.newContext();
        for (const width of [320, 390, 430, 1280]) {
            const page = await browser.openPage(b, ctx, { width, height: 900, js: false, block: ['https://*'] });
            try {
                await page.goto('http://127.0.0.1:' + server.address().port + '/');
                assert.equal(page.state.doc?.status, 200);
                const actual = await page.evaluate('(' + measure.toString() + ')()');
                assert.ok(actual.within && actual.headingAbove, width + ': panel stays on-screen below its heading');
                assert.ok(actual.labels.some(x => x.label === 'Community' && x.href === 'https://openvibe.community/'));
                for (const tile of actual.labels) {
                    assert.ok(tile.font >= 12 && tile.overflow === 'visible' && tile.fits && tile.lines === 1,
                        width + 'px: ' + tile.label + ' fits fully inside its own tile');
                }
                console.log('home-app-panel-chrome: ' + width + 'px, ' + actual.labels.length + ' full labels inside their tiles');
            } finally {
                await page.close();
            }
        }
    } finally {
        if (b) await b.close();
        await new Promise(resolve => server.close(resolve));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
