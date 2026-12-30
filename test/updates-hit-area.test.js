'use strict';
// The Updates filter chips' ::after hit areas must not be covered by the next chip row (UI note #1890).
// The rules are pinned as text, then measured and tapped in a real headless Chrome at 390 px with touch: the page's
// own coarse-pointer rules over Shared's real shipped.css, not a copy of it.
// Skipped (exit 0) without Chrome, or with OV_SKIP_BROWSER=1; OV_REQUIRE_BROWSER=1 makes a missing Chrome an error.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const updates = fs.readFileSync(path.join(__dirname, '..', 'server', 'updates', 'routes.js'), 'utf8');
const coarse = updates.match(/@media \(pointer:coarse\)\{([\s\S]*?)\n\}/);
assert.ok(coarse, 'the coarse Updates rules are present');
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-bar\{row-gap:24px\}/, 'the row gap wins over Shared\'s injected gap');
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-bar \.ov-shipped-chip::after\{content:'';position:absolute;left:0;right:0;top:-11px;bottom:-11px\}/);
assert.match(coarse[1], /\[data-ov-shipped\] \.ov-shipped-kinds\{margin-top:24px\}/);
// Each chip's hit area reaches 11 px past its edge; the 24 px row gap holds both rows' 11 px, so neither covers the other.
assert.ok(24 > 11 + 11, 'the next row cannot cover the first row\'s hit area');

const c = require('./helpers/chrome');
c.needChrome('updates-hit-area');
const h = require('openvibe-shared/browser-harness');
const shared = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'shipped.css'), 'utf8');

(async () => {
    const browser = await c.start();
    try {
        const ctx = await browser.newContext();
        const p = await h.openPage(browser, ctx, { width: 390, height: 844 });
        const rows = ['Everything', 'Quest', 'Games', 'Fun', 'Food', 'Network', 'Trade', 'Report', 'Blog', 'Video'];
        // Shared's stylesheet first and the page's after it, as on /updates (shipped.js links shipped.css into the head).
        const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>*,*::before,*::after{box-sizing:border-box}body{margin:0}</style><style>${shared}</style><style>${coarse[1]}</style><div class="up" style="width:358px;padding-top:100px"><div data-ov-shipped="log"><div class="ov-shipped-bar">${rows.map((r) => `<button type="button" class="ov-shipped-chip">${r}</button>`).join('')}</div></div></div>`
            + '<script>window.__taps = []; document.addEventListener("click", (e) => { const b = e.target.closest(".ov-shipped-chip"); window.__taps.push(b ? b.textContent : null); });</script>';
        await p.goto('data:text/html;charset=utf-8,' + encodeURIComponent(html));
        await c.until(p, "matchMedia('(pointer:coarse)').matches && document.querySelectorAll('.ov-shipped-chip').length === 10", { why: 'the chips are drawn for a finger' });
        const result = await p.evaluate(`(() => {
            const chips = [...document.querySelectorAll('.ov-shipped-chip')];
            const first = chips[0];
            const r = first.getBoundingClientRect();
            const next = chips.find((b) => b.getBoundingClientRect().top >= r.bottom);
            const n = next && next.getBoundingClientRect();
            const x = r.left + r.width / 2;
            const oneBelow = document.elementFromPoint(x, r.bottom + 1);
            let top = r.top, bottom = r.bottom;
            for (let y = Math.floor(r.top); y >= r.top - 30; y--) if (document.elementFromPoint(x, y) === first) top = y; else break;
            for (let y = Math.ceil(r.bottom); y <= r.bottom + 30; y++) if (document.elementFromPoint(x, y) === first) bottom = y; else break;
            return { gap: getComputedStyle(document.querySelector('.ov-shipped-bar')).rowGap, hitHeight: bottom - top + 1, hitBottom: bottom,
                oneBelow: oneBelow && oneBelow.textContent, x, firstBottom: r.bottom, next: next && next.textContent, nextTop: n && n.top, nextX: n && n.left + n.width / 2 };
        })()`);
        assert.strictEqual(result.gap, '24px');
        assert.ok(result.hitHeight >= 44, `first chip hit height ${result.hitHeight} >= 44`);
        assert.strictEqual(result.oneBelow, 'Everything', '1 px below Everything still lands on Everything');
        assert.ok(result.next, 'the ten chips wrap onto a second row at 390 px');
        assert.ok(result.nextTop >= result.firstBottom + 24, `the next row starts below the hit area (${result.nextTop} >= ${result.firstBottom} + 24)`);

        // A finger: 1 px below Everything and at the last pixel of its hit area is Everything; 1 px above the next row's
        // chip is that chip, its own hit area, not the first row's.
        await c.tapAt(p, result.x, result.firstBottom + 1);
        await c.tapAt(p, result.x, result.hitBottom);
        await c.tapAt(p, result.nextX, result.nextTop - 1);
        const taps = await c.until(p, 'window.__taps.length >= 3 && window.__taps', { why: 'three taps became three clicks' });
        assert.deepStrictEqual(taps, ['Everything', 'Everything', result.next], 'each tap lands on the chip whose hit area it is in');
        assert.deepStrictEqual(p.state.errors, [], 'no page error');
        await ctx.dispose();
        console.log('updates-hit-area: a tap 1 px below Everything is Everything; first-row hit height', result.hitHeight);
    } finally {
        await browser.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
