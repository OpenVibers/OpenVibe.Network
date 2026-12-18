'use strict';
// The home's belt of every OpenVibe site (12-18, the owner: the home "that cool", "way more than streaming"), in real
// Chrome against the real server: each row is sent once and the browser copies it for the seamless loop; the copy is
// hidden from screen readers and skipped by the keyboard; only a copied row moves; hovering pauses it; motion off
// stops it; every tile is a named link; the headline's words are links; nothing overflows at 390 or 1280.
const assert = require('assert'), os = require('os'), fs = require('fs'), path = require('path');
const h = require('openvibe-shared/browser-harness');
const { bootServer } = require('./helpers/boot-server');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('home-belt-chrome: skipped (no Chrome)'); process.exit(0); }

(async () => {
    const t = await bootServer({ child: true });
    const b = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'net-belt-')) });
    try {
        for (const width of [390, 1280]) {
            const p = await h.openPage(b, await b.newContext(), { width, height: 900 });
            await p.goto(`${t.base}/`, { maxMs: 20000 });
            await h.eventually(async () => assert.ok(await p.evaluate("document.querySelectorAll('.belt-row.is-loop').length === 2"), 'both rows are copied for the loop'), { timeout: 8000 });
            const r = JSON.parse(await p.evaluate(`JSON.stringify((() => {
                const rows = [...document.querySelectorAll('.belt-row')];
                const first = rows[0], copy = first.children[1];
                const named = [...first.children[0].querySelectorAll('a.belt-app')].every((a) => a.getAttribute('aria-label') && a.href.startsWith('https://'));
                const anim = getComputedStyle(first).animationName;
                const words = [...document.querySelectorAll('h1.hero-words a.hw')].map((a) => a.textContent);
                return { tracks: first.children.length, copyHidden: copy.getAttribute('aria-hidden'), copyTab: [...copy.querySelectorAll('a')].every((a) => a.tabIndex === -1),
                    named, anim, words, sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
                    visibleRows: rows.filter((x) => getComputedStyle(x).display !== 'none').length };
            })())`));
            assert.strictEqual(r.tracks, 2, `${width}: one row sent, one copy made`);
            assert.strictEqual(r.copyHidden, 'true', `${width}: the copy is hidden from screen readers`);
            assert.ok(r.copyTab, `${width}: the keyboard skips the copy`);
            assert.ok(r.named, `${width}: every tile is a named link`);
            assert.ok(/belt-l/.test(r.anim), `${width}: a copied row moves (${r.anim})`);
            assert.deepStrictEqual(r.words.slice(0, 3), ['AI.', 'Agents.', 'Bots.'], `${width}: the headline's words are links`);
            assert.ok(r.sw <= r.cw, `${width}: no sideways scroll (${r.sw} > ${r.cw})`);
            assert.strictEqual(r.visibleRows, width <= 600 ? 1 : 2, `${width}: ${width <= 600 ? 'one row on a phone' : 'two rows on a computer'}`);
            if (width === 1280) {
                // Hover pauses; motion off stops.
                const rect = JSON.parse(await p.evaluate("JSON.stringify(document.querySelector('.belt').getBoundingClientRect())"));
                await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + 20) });
                await h.eventually(async () => assert.strictEqual(await p.evaluate("getComputedStyle(document.querySelector('.belt-row')).animationPlayState"), 'paused', 'hovering pauses the belt'), { timeout: 3000 });
                await p.evaluate("document.documentElement.setAttribute('data-ov-motion', 'off'), true");
                assert.strictEqual(await p.evaluate("getComputedStyle(document.querySelector('.belt-row')).animationName"), 'none', 'motion off stops it');
            }
        }
        console.log('home-belt-chrome: one row sent and copied in the browser, the copy hidden and skipped, it moves, pauses on hover, stops with motion off; words are links; no overflow');
    } finally {
        await b.close().catch(() => {});
        await t.stop();
    }
})().catch((e) => { console.error(e); process.exit(1); });
