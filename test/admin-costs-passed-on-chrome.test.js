'use strict';
/**
 * "What it cost" on the Platform AI page (public/js/admin/inference.js; the owner, 2027-01-01: "so many failed"), drawn
 * in a real Chrome with admin.css from a recorded answer that carries OpenVibe.AI's split (test/fixtures/
 * owner-inference-costs-24h.json), at 1280 and 390 px, dark and light (the built-in Vibe and Paper themes):
 *   - 1280: a table, its header shown, each provider one row;
 *   - 390: a card per provider inside the screen, nothing squeezed or wider than its card, no sideways scroll, the
 *     provider a 44 px target that opens its models inside the card;
 *   - "passed on" in the muted token, "failed" in the warning token, and only where nobody answered.
 *   node test/admin-costs-passed-on-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('admin-costs-passed-on-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }

const ROOT = path.join(__dirname, '..');
const css = fs.readFileSync(path.join(ROOT, 'public/css/admin.css'), 'utf8');
const script = fs.readFileSync(path.join(ROOT, 'public/js/admin/inference.js'), 'utf8');
const costs = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'owner-inference-costs-24h.json'), 'utf8'));
const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;
const look = { dark: themes.find((t) => t.slug === 'vibe'), light: themes.find((t) => t.slug === 'paper') };
assert.ok(look.dark && look.light, 'both built-in themes are there');
const names = { shared: 'Shared', whisper: 'whisper.cpp', gemini: 'Google AI Studio', local2: 'Local 2' };
const data = { providers: Object.entries(names).map(([key, display_name]) => ({ key, display_name, status: 'active' })), costs_24h: costs, costs_7d: { by_provider: [] } };

const page = (theme) => {
    // As theme-loader does: the theme's values on <html> itself, over admin.css's own defaults.
    const vars = Object.entries(look[theme].variables).map(([k, v]) => `${k}:${v}`).join(';');
    return `<!doctype html><html data-ov-motion="off" data-theme="${look[theme].slug}" style="${vars.replace(/"/g, '&quot;')}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;background:var(--bg-primary);color:var(--text);font:14px system-ui,sans-serif}main{padding:12px;max-width:1100px;margin:0 auto}${css}
#probe-warn{color:var(--warning-text,var(--warning))}#probe-muted{color:var(--text-muted)}</style></head>
<body><main id="platform-ai" class="platform-ai pai admin-clarity"><section id="pai-inference" class="pai-section"><div id="oin-body"></div></section><span id="probe-warn">w</span><span id="probe-muted">m</span></main>
<script>const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const toast = () => {}; const paiFriendly = (s, e) => e.message; const paiApi = async () => ({ config: {} });</script>
<script>${script.replace(/<\/script/gi, '<\\/script')}</script>
<script>OIN.data = ${JSON.stringify(data)}; const box = document.getElementById('oin-body'); box.innerHTML = oinCosts(); box.addEventListener('click', oinClick);</script></body></html>`;
};

(async () => {
    const server = http.createServer((q, r) => {
        const theme = new URL(q.url, 'http://x').searchParams.get('theme');
        if (!look[theme]) { r.writeHead(404); return r.end(); }
        r.setHeader('content-type', 'text/html; charset=utf-8'); r.end(page(theme));
    });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-costs-passed-on-'));
    const browser = await h.launch({ tmpDir: tmp });
    const cards = {};
    try {
        for (const width of [1280, 390]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                await p.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}`, { quietMs: 100, minMs: 50, maxMs: 8000 });
                const read = () => p.evaluate(`JSON.stringify((() => {
                    const r = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), h: Math.round(b.height), w: Math.round(b.width) }; };
                    const table = document.querySelector('.oin-spend');
                    const rows = [...document.querySelectorAll('.oin-spend-p')].map((tb) => {
                        const inside = [...tb.querySelectorAll('*')].filter((el) => el.getClientRects().length && !el.closest('thead')).map(r); // a header kept for screen readers is clipped, never drawn
                        return { key: tb.dataset.provider, box: r(tb), open: r(tb.querySelector('.oin-spend-open')), name: r(tb.querySelector('.oin-cost-name')), nameCell: r(tb.querySelector('.oin-spend-row > th')), cells: [...tb.querySelectorAll('.oin-spend-row > *')].map(r),
                            widest: Math.max(...inside.map((b) => b.r)), leftmost: Math.min(...inside.map((b) => b.l)), over: tb.scrollWidth - tb.clientWidth,
                            words: tb.querySelector('.oin-spend-calls').textContent.trim(), failed: !!tb.querySelector('.oin-spend-calls .oin-failed') };
                    });
                    const colour = (sel) => { const el = document.querySelector(sel); return el && getComputedStyle(el).color; };
                    return { scroll: document.documentElement.scrollWidth - innerWidth, display: getComputedStyle(table).display, head: r(document.querySelector('.oin-spend > thead')).h, rows,
                        lead: document.querySelector('.oin-cost-lead').textContent, failedColour: colour('.oin-spend .oin-failed'), passedColour: colour('.oin-spend .oin-passed'),
                        warn: colour('#probe-warn'), muted: colour('#probe-muted'), card: getComputedStyle(document.querySelector(${width === 390 ? "'.oin-spend-p'" : "'.oin-spend-wrap'"})).backgroundColor };
                })())`).then(JSON.parse);
                const got = await read();
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll (${got.scroll})`);
                assert.strictEqual(got.lead, 'In the last 24 hours people made 5,284 calls; 6 got no answer.', `${at}: the line on top`);
                assert.deepStrictEqual(got.rows.map((x) => x.key), ['shared', 'gemini', 'whisper', 'local2'], `${at}: most expensive first`);
                const gem = got.rows.find((x) => x.key === 'gemini');
                assert.strictEqual(gem.words, '53 answered · 142 passed on', `${at}: another model answered all of Google's`);
                assert.ok(!gem.failed, `${at}: no warning colour where another model answered`);
                assert.ok(got.rows.find((x) => x.key === 'shared').failed, `${at}: what nobody answered is failed`);
                assert.strictEqual(got.failedColour, got.warn, `${at}: failed in the warning token`);
                assert.strictEqual(got.passedColour, got.muted, `${at}: passed on in the muted token`);
                assert.notStrictEqual(got.failedColour, got.passedColour, `${at}: failed and passed on look different`);
                for (const x of got.rows) assert.ok(x.name.l - x.nameCell.l <= 16, `${at}: ${x.key}'s name starts at the left of its cell`);
                for (const x of got.rows) assert.ok(x.open.h >= 44, `${at}: ${x.key} is a 44 px target (${x.open.h})`);
                if (width === 1280) {
                    assert.strictEqual(got.display, 'table', `${at}: a table`);
                    assert.ok(got.head > 0, `${at}: its header is shown`);
                    for (const x of got.rows) {
                        assert.strictEqual(new Set(x.cells.map((c) => c.t)).size, 1, `${at}: ${x.key} is one row`);
                        assert.ok(x.box.h <= 56, `${at}: ${x.key} stays one line (${x.box.h} px)`);
                    }
                } else {
                    assert.strictEqual(got.display, 'block', `${at}: no table on a phone`);
                    assert.ok(got.head <= 1, `${at}: the header is for screen readers only`);
                    for (const x of got.rows) {
                        assert.ok(x.box.l >= 0 && x.box.r <= width, `${at}: ${x.key}'s card fits the screen ${JSON.stringify(x.box)}`);
                        assert.ok(x.box.w >= width - 40, `${at}: ${x.key}'s card takes the width (${x.box.w})`);
                        assert.ok(x.widest <= x.box.r && x.leftmost >= x.box.l && x.over <= 0, `${at}: nothing wider than ${x.key}'s card`);
                        assert.ok(x.cells.every((c) => c.w >= x.box.w - 30), `${at}: ${x.key}'s lines are not squeezed`);
                    }
                }
                {
                    // Open Google's models: they stay inside its row or card.
                    await p.evaluate(`document.querySelector('[data-provider="gemini"] .oin-spend-open').click()`);
                    const opened = await read();
                    const g = opened.rows.find((x) => x.key === 'gemini');
                    assert.ok(g.box.h > gem.box.h + 40, `${at}: the models open under Google`);
                    assert.ok(g.widest <= g.box.r && g.over <= 0 && opened.scroll <= 0, `${at}: the models fit the card ${JSON.stringify({ widest: g.widest, box: g.box, over: g.over, scroll: opened.scroll })}`);
                    assert.strictEqual(await p.evaluate(`document.querySelector('[data-provider="gemini"] .oin-spend-open').getAttribute('aria-expanded')`), 'true');
                }
                cards[at] = got.card;
                if (process.env.OV_SHOTS) {
                    const shot = await p.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `costs-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
                await p.close();
            }
            assert.notStrictEqual(cards[`${width} dark`], cards[`${width} light`], `${width}: the card takes the theme`);
        }
        console.log('admin-costs-passed-on-chrome: a table at 1280, a card per provider at 390, dark and light; passed on quiet, failed only for nobody answered');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
