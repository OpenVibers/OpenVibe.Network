'use strict';
// openvibe.my's short words and lighter start (ask 152 §3 and §7; public/my.html, my.css, js/my/themes.js, core.js).
// In real Chrome at 390 and 1280 px, dark and light, with the page's own core.js, frame.js and themes.js reading a
// stand-in account API on the test server:
// - Privacy, AI, Uncensored AI and Your data say one line per card; what explains waits behind a "?" (a closed
//   <details>), opens on a tap and closes again. The facts somebody decides on stay in the line.
// - First paint reads the account's own look (its choice and that one theme), never the list of every theme; the list
//   comes once, when Look first opens, and marks the account's theme.
// No text under 12 px, no sideways scroll, no script error. Skipped without Chrome.
//   node test/my-words-short-chrome.test.js        (OV_SHOTS=<dir> keeps a picture of each part)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const part = (id) => html.slice(html.indexOf(`id="sec-${id}"`), html.indexOf('<div class="section"', html.indexOf(`id="sec-${id}"`) + 10));
// The facts that decide stay in the line, not behind the "?".
const line = (id) => [...part(id).matchAll(/<summary><span>([\s\S]*?)<\/span>/g)].map((m) => m[1]).join(' | ');
assert.match(line('data'), /off until you turn it on[\s\S]*never sell your data/, 'Privacy: off until turned on, never sold');
assert.match(line('ai'), /private until you turn a switch on[\s\S]*Only you and the agents you allow can read it/, 'AI: private by default, who reads the memory');
assert.match(line('content'), /adults only/, 'Uncensored AI: adults only');
assert.match(line('export'), /once a day[\s\S]*may come back[\s\S]*30 days[\s\S]*cannot be undone/, 'Your data: once a day, summaries come back, 30 days, then final');
assert.match(part('content'), /The hard floor on every model/, 'the hard floor the 18+ box names stays in view');

(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-words-short-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const THEMES = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.map((t) => ({ id: t.slug, slug: t.slug, name: t.name, mode: t.mode, variables: t.variables, is_builtin: true }));
    const paper = THEMES.find((t) => t.slug === 'paper');
    const API = {
        '/api/themes/me/active': { theme_id: 'paper', custom_variables: null },
        '/api/themes/paper': { theme: paper },
        '/api/themes/vibe': { theme: THEMES.find((t) => t.slug === 'vibe') },
        '/api/themes': { themes: THEMES },
    };
    let asked = [];
    const FILES = new Set(['core.js', 'frame.js', 'themes.js']);
    const stubs = `localStorage.setItem('ov_token', 'tok'); localStorage.setItem('openvibe_active_account', '7');
        localStorage.setItem('openvibe_accounts', JSON.stringify([{ id: 7, username: 'ann', token: 'tok' }]));`;
    // The header's account, as loadUser leaves it, and its first reads (profile.js: the account's look).
    const after = `<script>myPageAccount = { active: '7', token: 'tok', userId: '7' }; currentUser = { id: 7, username: 'ann' }; loadThemes();</script>`;
    const scripts = ['core.js', 'frame.js', 'themes.js'].map((f) => `<script src="/js/my/${f}"></script>`).join('') + after;
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
        .replace('</body>', () => `<script src="/shared/ov-glyphs.js"></script><script>${stubs}</script>${scripts}</body>`);
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        if (u.pathname.startsWith('/api/')) {
            asked.push(u.pathname + u.search);
            const body = API[u.pathname];
            res.writeHead(body ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            return res.end(JSON.stringify(body || { error: 'not here' }));
        }
        const name = path.basename(u.pathname);
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, name)
            : u.pathname.startsWith('/js/my/') && FILES.has(name) ? path.join(root, 'public', 'js', 'my', name)
            : /^\/css\/my(-frame)?\.css$/.test(u.pathname) ? path.join(root, 'public', u.pathname) : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': /\.css$/.test(file) ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-words-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const LIST = '/api/themes?limit=100';
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                asked = [];
                // The account wears the light or the dark theme of the run.
                const mine = theme === 'light' ? 'Paper' : 'Vibe';
                API['/api/themes/me/active'] = { theme_id: mine.toLowerCase(), custom_variables: null };
                const page = await h.openPage(browser, await browser.newContext(), { width, height: 844 });
                if (width < 900) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await page.goto(base + '/', { quietMs: 150, minMs: 50, maxMs: 10000 });
                const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
                const until = async (js, what) => { for (let i = 0; i < 100; i++) { if (await ev(js)) return; await wait(50); } throw new Error(`${at}: ${what}`); };
                if (theme === 'light') await ev(`const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]);`);
                await ev(`openInitialSection();`);
                const go = async (hash) => { await ev(`location.hash = ${JSON.stringify(hash)};`); await wait(80); };
                const shot = async (name) => {
                    if (!process.env.OV_SHOTS) return;
                    const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height: Math.min(await ev('return document.documentElement.scrollHeight;'), 5000), scale: 1 } });
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `words-${name}-${width}-${theme}.png`), Buffer.from(data, 'base64'));
                };

                // ── The lighter start: the account's look only, and its name on Look's row ──
                await until(`return document.querySelector('.myf-row[data-part="themes"] small').textContent === 'Theme: ${mine}';`, 'the look at first paint');
                assert.deepStrictEqual(asked, ['/api/themes/me/active', `/api/themes/${mine.toLowerCase()}`], `${at}: first paint reads the account's look only`);

                // ── One line per card, the rest behind a "?" ──
                for (const hash of ['#data', '#ai', '#content', '#export']) {
                    await go(hash);
                    const v = await ev(`const sec = document.querySelector('.settings > .section.active'), vis = (el) => el.checkVisibility() && el.getBoundingClientRect().height > 0;
                        const whys = [...sec.querySelectorAll('details.my-why')];
                        // Text a person sees in the part's cards now, outside a "?" (the rows a part draws later are not static words).
                        const loose = [...sec.querySelectorAll('.card > p, .card > .my-why > summary')].filter((el) => vis(el) && el.textContent.trim()).map((el) => ({ t: el.textContent.trim(), lines: Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight)) }));
                        const q = whys.map((d) => { const b = d.querySelector('.my-q').getBoundingClientRect(), s = d.querySelector('summary').getBoundingClientRect(); return { q: Math.round(b.width), tap: Math.round(s.height), text: d.querySelector('summary').textContent.trim().slice(-1) }; });
                        const small = [...sec.querySelectorAll('*')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12).map((el) => el.textContent.trim().slice(0, 30));
                        return { id: sec.id, n: whys.length, open: whys.filter((d) => d.open).length, hidden: whys.every((d) => !vis(d.querySelector(':scope > p'))), loose, q, small, sideways: document.documentElement.scrollWidth - innerWidth };`);
                    assert.ok(v.n >= 1 && v.open === 0 && v.hidden, `${at} ${hash}: what explains is behind a closed "?" ${JSON.stringify(v)}`);
                    for (const l of v.loose) {
                        assert.ok(l.t.length <= 125 || /hard floor/i.test(l.t), `${at} ${hash}: one short line, not "${l.t.slice(0, 60)}…" (${l.t.length})`);
                        assert.ok(l.lines <= (width < 900 ? 3 : 2) || /hard floor/i.test(l.t), `${at} ${hash}: "${l.t.slice(0, 40)}…" is ${l.lines} lines`);
                    }
                    assert.ok(v.q.every((x) => x.q >= 20 && x.text === '?' && (width >= 900 || x.tap >= 44)), `${at} ${hash}: a "?" a finger can open ${JSON.stringify(v.q)}`);
                    assert.deepStrictEqual(v.small, [], `${at} ${hash}: no text under 12 px`);
                    if (hash === '#content') assert.strictEqual(await ev(`return document.getElementById('adult-withdraw').checkVisibility();`), false, `${at}: a hidden button stays hidden (Withdraw, before a confirmation)`);
                    assert.ok(v.sideways <= 0, `${at} ${hash}: no sideways scroll`);
                    await shot(hash.slice(1));
                    // The "?" opens the rest and closes it again.
                    const opened = await ev(`const d = document.querySelector('.settings > .section.active details.my-why'); d.querySelector('summary').click();
                        const p = d.querySelector(':scope > p'); return { open: d.open, seen: p.checkVisibility() && p.getBoundingClientRect().height > 0 };`);
                    assert.deepStrictEqual(opened, { open: true, seen: true }, `${at} ${hash}: the "?" shows the rest`);
                    if (hash === '#export') await shot('export-open');
                    await ev(`document.querySelector('.settings > .section.active details.my-why summary').click();`);
                    assert.strictEqual(await ev(`return document.querySelector('.settings > .section.active details.my-why').open;`), false, `${at} ${hash}: and folds it again`);
                }
                assert.ok(!asked.includes(LIST), `${at}: no part but Look reads the list`);

                // ── Look: the list once, when it first opens, with the account's theme marked ──
                await go('#themes');
                await until(`return document.querySelectorAll('#theme-grid .theme-tile').length > 0;`, 'the list of themes');
                assert.strictEqual(await ev(`return document.querySelector('#theme-grid .theme-tile[aria-pressed=true] .theme-name').textContent;`), mine, `${at}: the account's theme is marked`);
                // Small swatches side by side, the kind you wear first; the other kind and all of them are a tap away.
                const list = (k) => ev(`${k ? `document.querySelector('[data-theme-kind="${k}"]').click();` : ''} const t = [...document.querySelectorAll('#theme-grid .theme-tile')].map((x) => x.getBoundingClientRect()); return { n: t.length, columns: new Set(t.map((x) => Math.round(x.left))).size, low: Math.min(...t.map((x) => x.height)), tall: document.getElementById('theme-grid').getBoundingClientRect().height, right: Math.max(...t.map((x) => x.right)) };`);
                const worn = THEMES.find((t) => t.name === mine).mode === 'light' ? 'light' : 'dark', first = await list();
                assert.strictEqual(first.n, THEMES.filter((t) => (t.mode === 'light' ? 'light' : 'dark') === worn).length, `${at}: opens on the ${worn} ones`);
                assert.ok(first.columns >= 3 && first.low >= 44 && first.right <= width && first.tall < 1700, `${at}: swatches beside each other, not a card each (${JSON.stringify(first)})`);
                assert.strictEqual((await list('all')).n, THEMES.length, `${at}: All shows every theme`);
                assert.strictEqual(await ev(`return document.activeElement.dataset.themeKind || '';`) || 'all', 'all', `${at}: the pressed kind keeps the focus`);
                await go('#data'); await go('#themes');
                assert.strictEqual(asked.filter((p) => p === LIST).length, 1, `${at}: the list is read once`);
                await shot('themes');
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();
            }
        }
        console.log('my-words-short-chrome: one line and a "?" in Privacy, AI, Uncensored AI and Your data; the themes wait for Look (390 and 1280, dark and light)');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
