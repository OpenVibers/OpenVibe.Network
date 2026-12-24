'use strict';
// The home's "what you can do" cards on a phone, measured in Chrome (the owner, 12-23): in two columns with the icon
// beside the words, Video's line had about 80 px and ran over eleven lines. Now the icon sits above the title: at 390 px
// no card's words are narrower than 130 px, no line runs past four, and "8.9k visits this week" (the widest count) is
// one whole line. Wider screens keep the icon beside the words; nothing scrolls sideways, dark or light.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const shared = require('openvibe-shared/serve');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-intents-phone-chrome requires Chrome');
    console.log('home-intents-phone-chrome: skipped (no Chrome)');
    process.exit(0);
}

// 97k, 62k, 23k, 15k and 8.9k visits: the five counts shown, "8.9k" the widest a count can be.
activity._set({ live: [], pastes: [], posts: [], popularity: { live: 97000, 'media-hub': 61615, tools: 23200, games: 15100, community: 8900, chat: 4000 } });
const LIGHT = BUILTIN_THEMES.find((t) => t.mode === 'light');
assert.ok(LIGHT, 'Shared has a light theme');

const READ = () => {
    document.querySelector('.intents').classList.add('is-all');   // "All 29 things you can do": every card shows
    const cards = [...document.querySelectorAll('.intents > li > .intent')].map((a) => {
        const icon = a.querySelector(':scope > .ov-appicon').getBoundingClientRect();
        const words = a.querySelector(':scope > span:not(.ov-appicon)').getBoundingClientRect();
        const small = a.querySelector('small'), n = a.querySelector('.intent-n');
        const line = parseFloat(getComputedStyle(small).lineHeight);
        return {
            id: a.dataset.id, words: words.width, lines: Math.round(small.getBoundingClientRect().height / line),
            iconAbove: icon.bottom <= words.top + 0.5, card: a.getBoundingClientRect().height,
            count: n ? { text: n.textContent, rows: n.getClientRects().length, height: n.getBoundingClientRect().height, cut: n.scrollWidth > n.clientWidth + 0.5 } : null,
        };
    });
    const d = document.documentElement;
    return { cards, sideways: d.scrollWidth > d.clientWidth };
};

(async () => {
    const app = express();
    app.get('/', (_req, res) => res.type('html').send(home.render().html));
    app.use('/shared', shared.handler());
    const server = await new Promise((resolve, reject) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'net-intents-'));
    let b;
    try {
        b = await browser.launch({ tmpDir: tmp });
        for (const width of [360, 390, 430, 768, 1280]) for (const mode of ['dark', 'light']) {
            const context = await b.newContext();
            const p = await browser.openPage(b, context, { width, height: 900 });
            try {
                await p.goto(base + '/');
                assert.equal(p.state.doc?.status, 200);
                if (mode === 'light') await p.evaluate(`(() => { const d = document.documentElement; for (const [k, v] of Object.entries(${JSON.stringify(LIGHT.variables)})) d.style.setProperty(k, v); d.setAttribute('data-theme-mode', 'light'); })()`);
                const r = await p.evaluate(`(${READ.toString()})()`);
                const at = `${width} px ${mode}`;
                assert.ok(r.cards.length >= 20, `${at}: the cards render (${r.cards.length})`);
                assert.equal(r.sideways, false, `${at}: nothing scrolls sideways`);
                const counts = r.cards.filter((c) => c.count);
                assert.deepEqual(counts.map((c) => c.count.text), ['97k visits this week', '62k visits this week', '23k visits this week', '15k visits this week', '8.9k visits this week']);
                for (const c of counts) {
                    assert.equal(c.count.rows, 1, `${at}: ${c.id}'s "${c.count.text}" is one box`);
                    assert.ok(c.count.height < 24, `${at}: ${c.id}'s "${c.count.text}" is on one line (${c.count.height} px tall)`);
                    assert.equal(c.count.cut, false, `${at}: ${c.id}'s "${c.count.text}" is whole`);
                }
                if (width <= 520) {
                    for (const c of r.cards) {
                        if (width >= 390) assert.ok(c.words >= 130, `${at}: ${c.id}'s words have ${Math.round(c.words)} px (at least 130)`);
                        assert.ok(c.lines <= 4, `${at}: ${c.id}'s line runs ${c.lines} lines (at most 4)`);
                        assert.ok(c.iconAbove, `${at}: ${c.id}'s icon is above its title`);
                    }
                } else {
                    for (const c of r.cards) assert.ok(!c.iconAbove, `${at}: ${c.id}'s icon stays beside its words`);
                }
                const video = r.cards.find((c) => c.id === 'video');
                console.log(`home-intents-phone-chrome: ${at}: ${r.cards.length} cards, narrowest words ${Math.round(Math.min(...r.cards.map((c) => c.words)))} px, most lines ${Math.max(...r.cards.map((c) => c.lines))}, Video ${video.lines} lines`);
            } finally {
                await p.close();
                await context.dispose();
            }
        }
    } finally {
        if (b) await b.close().catch(() => {});
        server.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch((e) => { console.error(e); process.exitCode = 1; });
