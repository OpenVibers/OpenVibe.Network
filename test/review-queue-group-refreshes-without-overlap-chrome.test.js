'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const express = require('express');
const browser = require('openvibe-shared/browser-harness');
const { createReviewQueueRouter } = require('../server/admin/review-queue');
const caps = require('openvibe-contracts').staff.capabilitiesOf({ role: 'admin' });
async function until(page, expression) {
    for (let n = 0; n < 200; n++) {
        if (await page.evaluate(expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`Browser condition did not settle: ${expression}`);
}
(async () => {
    assert.ok(browser.findChrome(), 'real Chrome is required');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-queue-chrome-'));
    const shots = process.env.OV_REVIEW_SHOTS || tmp;
    fs.mkdirSync(shots, { recursive: true });
    let rows = Array.from({ length: 7 }, (_, n) => ({ site: 'trade', id: `ins_${n}`, kind: 'company_page', revision: 2, ref: `ACME${n}`,
        title: `Company ${n}: a long financial profile with enough words to wrap on a phone`,
        excerpt: 'The opening lines identify the company, the business it runs and the information awaiting a financial decision.',
        url: `/companies/ACME${n}`, createdAt: '2026-10-01T00:00:00Z', reasons: [{ code: 'financial_publication', text: 'Financial information requires a person.' }] }));
    let reject = false;
    const app = express();
    app.use(express.urlencoded({ extended: false }));
    app.use('/shared', express.static(path.dirname(require.resolve('openvibe-shared/package.json'))));
    app.use('/js', express.static(path.join(__dirname, '../public/js')));
    app.use('/admin/review', createReviewQueueRouter({
        config: { baseUrl: 'https://openvibe.network' }, env: { OV_TRADE_INTERNAL_URL: 'https://openvibe.trade' }, privateKey: 'review-browser-fixture',
        requireAuth(req, res, next) { req.user = { id: 7, role: 'editor' }; req.token = 'fixture'; req.tokenClaims = { staff_caps: caps }; next(); },
        fetchImpl: async (url, opts = {}) => {
            if (opts.method === 'POST') {
                if (reject) return { ok: false, status: 503, json: async () => ({ message: 'Financial service unavailable' }) };
                rows = rows.filter((row) => !String(url).includes(`/instruments/${row.ref}/`));
                return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            return { ok: true, status: 200, json: async () => ({ items: String(url).includes('trade') ? rows : [] }) };
        },
    }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    let b;
    try {
        b = await browser.launch({ tmpDir: tmp });
        for (const width of [390, 768, 1280]) for (const mode of ['dark', 'light']) {
            const p = await browser.openPage(b, await b.newContext(), { width, height: 1000, block: ['https://*'] });
            await p.goto(`${base}/admin/review`, { maxMs: 60000 });
            await until(p, '!!window.OpenVibeThemeLoader');
            await p.evaluate(`OpenVibeThemeLoader.scheme.set('${mode}'); OpenVibeThemeLoader.display.set({motion:'reduced',seasonal:'off'}); new Promise(r=>setTimeout(r,350))`);
            const layout = await p.evaluate(`(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth,
                scheme: getComputedStyle(document.documentElement).getPropertyValue('--color-scheme').trim(),
                rows: [...document.querySelectorAll('.rq-item')].map(e => {
                    const a=e.querySelector('.rq-content').getBoundingClientRect(), b=e.querySelector('.rq-controls').getBoundingClientRect();
                    return { title:e.querySelector('h3').textContent, href:e.querySelector('h3 a').href, overlap: a.bottom>b.top+1 && a.width>0 && b.width>0 };
                }) }))()`);
            assert.equal(layout.scheme, mode);
            assert.ok(layout.scroll <= width + 1, JSON.stringify(layout));
            assert.equal(layout.rows.length, 7);
            assert.ok(layout.rows.every((r) => !r.overlap && r.href.startsWith('https://openvibe.trade/companies/')));
            fs.writeFileSync(path.join(shots, `network-review-${width}-${mode}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
            if (width === 1280 && mode === 'light') {
                const start = await p.evaluate('performance.timeOrigin');
                reject = true;
                await p.evaluate(`document.querySelector('.rq form button').click()`);
                await until(p, `document.querySelector('#rq-status').textContent.includes('0 saved.')`);
                assert.equal(rows.length, 7, 'an outage keeps every undecided row');
                reject = false;
                await p.evaluate(`document.querySelector('.rq form button').click()`);
                await until(p, `document.querySelectorAll('.rq-item').length === 6`);
                await p.evaluate(`document.querySelector('[data-review-group="approved"]').click()`);
                await until(p, `document.querySelector('#rq-status').textContent.includes('6 decisions saved')`);
                assert.equal(rows.length, 0, 'one group press includes folded rows');
                assert.equal(await p.evaluate('document.querySelectorAll(".rq-item").length'), 0);
                assert.equal(await p.evaluate('performance.timeOrigin'), start, 'decisions refresh without navigating');
            }
            await p.close();
        }
        console.log('Real Chrome: 390/768/1280, dark/light; titles and actions fit; failure and group decisions refresh without navigation.');
    } finally {
        if (b) await b.close();
        await new Promise((resolve) => server.close(resolve));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
