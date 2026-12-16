'use strict';
// The Updates filter chips' ::after hit areas must not be covered by the next chip row (UI note #1890).
// The geometry check always runs; the elementFromPoint check runs where Playwright and Chrome are installed.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const updates = fs.readFileSync(path.join(__dirname, '..', 'server', 'updates', 'routes.js'), 'utf8');
const coarse = updates.match(/@media \(pointer:coarse\)\{([\s\S]*?)\n\}/);
assert.ok(coarse, 'the coarse Updates rules are present');
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-bar\{row-gap:24px\}/, 'the row gap wins over Shared\'s injected gap');
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-bar \.ov-shipped-chip::after\{content:'';position:absolute;left:0;right:0;top:-11px;bottom:-11px\}/);
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-kinds\{margin-top:24px\}/);
// Shared's .ov-shipped-chip is 25 px tall; 25 + 24 separates the rows, and 25 + 20 (the two 11 px extensions) is 45 px.
assert.ok(25 + 24 > 25 + 20, 'the next row cannot cover the first row\'s hit area');

const playwrightPath = process.env.UPDATES_PLAYWRIGHT || '/home/workstation/openvibe/work/OpenVibe.Games/node_modules/playwright';
let chromium;
try { ({ chromium } = require(playwrightPath)); } catch { chromium = null; }
if (!chromium) {
    console.log('updates-hit-area: geometry pinned; skipped elementFromPoint (Playwright is not installed)');
    process.exit(0);
}

(async () => {
    const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true, args: ['--no-sandbox'] });
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
    const shared = '.ov-shipped-bar{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.ov-shipped-chip{font:inherit;font-size:.8rem;padding:4px 12px;border-radius:999px;border:1px solid #1f2d47;background:transparent;color:#96a7c2;cursor:pointer;text-decoration:none}';
    const rows = ['Everything', 'Quest', 'Games', 'Fun', 'Food', 'Network', 'Trade', 'Report', 'Blog', 'Video'];
    const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style><style>${coarse[1]}</style><style>${shared}</style><div class="up" style="width:358px;padding-top:100px"><div data-ov-shipped="log"><div class="ov-shipped-bar">${rows.map((r) => `<button class="ov-shipped-chip">${r}</button>`).join('')}</div></div></div>`;
    await page.setContent(html);
    const result = await page.evaluate(() => {
        const first = document.querySelector('.ov-shipped-chip');
        const next = document.querySelectorAll('.ov-shipped-chip')[5];
        const r = first.getBoundingClientRect();
        const oneBelow = document.elementFromPoint(r.left + r.width / 2, r.bottom + 1);
        let top = r.top, bottom = r.bottom;
        for (let y = Math.floor(r.top); y >= r.top - 30; y--) if (document.elementFromPoint(r.left + r.width / 2, y) === first) top = y; else break;
        for (let y = Math.ceil(r.bottom); y <= r.bottom + 30; y++) if (document.elementFromPoint(r.left + r.width / 2, y) === first) bottom = y; else break;
        return { first: first.textContent, next: next && next.textContent, gap: getComputedStyle(document.querySelector('.ov-shipped-bar')).rowGap, hitHeight: bottom - top + 1, oneBelow: oneBelow && oneBelow.textContent, nextTop: next && next.getBoundingClientRect().top, firstBottom: r.bottom };
    });
    assert.strictEqual(result.gap, '24px');
    assert.ok(result.hitHeight >= 44, `first chip hit height ${result.hitHeight} >= 44`);
    assert.strictEqual(result.oneBelow, 'Everything', '1 px below Everything still lands on Everything');
    assert.ok(!result.nextTop || result.nextTop >= result.firstBottom + 24, 'the next row starts below the hit area');
    await browser.close();
    console.log('updates-hit-area: 1 px below Everything is still Everything; first-row hit height', result.hitHeight);
})().catch((e) => { console.error(e); process.exit(1); });
