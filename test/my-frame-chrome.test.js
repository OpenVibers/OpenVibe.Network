'use strict';
// openvibe.my is one page with one set of tabs (ask 152; public/js/my/frame.js, public/css/my-frame.css): the top card,
// Home · Profile · Apps · Inbox · Connections · Account under it, and only the open tab below. In real Chrome at 360,
// 390 and 1280 px, dark and light: all six tabs fit in one row with 44 px targets and 12 px words; every old address
// opens its tab and part; Back and Forward walk through tabs and parts; a jump from the page's own code is a step
// Back undoes; a phone shows a tab's rows, then one part alone with a way back; a computer shows the rows beside the
// first part; arrow keys walk the tabs; an anon sees no Inbox or Account; only one part is ever in the layout; no id
// twice in the page and no heading twice in a tab; the bar's own links on openvibe.my are gone. Skipped without Chrome.
//   node test/my-frame-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const html = read('public', 'my.html');
const core = read('public', 'js', 'my', 'core.js');
const frame = read('public', 'js', 'my', 'frame.js');
const fnSource = (src, name) => {
    const at = src.indexOf(`function ${name}(`);
    assert.ok(at >= 0, `${name} exists`);
    let depth = 0;
    for (let i = src.indexOf('{', at); i < src.length; i += 1) {
        if (src[i] === '{') depth += 1;
        else if (src[i] === '}' && --depth === 0) return src.slice(at, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
};

// ── The page itself ──
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
assert.deepStrictEqual(ids.filter((id, i) => ids.indexOf(id) !== i), [], 'no id twice');
assert.ok(!html.includes('class="section-tabs"'), 'the fourteen section tabs are gone');
const tabs = [...html.matchAll(/<a role="tab" class="myf-tab" id="my-tab-(\w+)" data-tab="\1" href="#\1"/g)].map((m) => m[1]);
assert.deepStrictEqual(tabs, ['home', 'profile', 'apps', 'inbox', 'connections', 'account'], 'six tabs, in order');
for (const m of html.matchAll(/<div class="section[^"]*" id="sec-(\w+)"([^>]*)>/g)) assert.match(m[2], /data-my-tab="(profile|apps|inbox|connections|account)"/, `sec-${m[1]} belongs to a tab`);
for (const m of html.matchAll(/class="myf-row" href="#(\w+)" data-part="(\w+)"/g)) assert.ok(html.includes(`id="sec-${m[2]}"`), `row ${m[1]} opens sec-${m[2]}`);
assert.ok(html.indexOf('src="/js/my/core.js"') < html.indexOf('src="/js/my/frame.js"') && html.indexOf('src="/js/my/frame.js"') < html.indexOf('src="/js/my/boot.js"'), 'frame.js after core.js, before boot');
assert.ok(!/fa-solid|fa-regular/.test(html.slice(html.indexOf('id="my-tabs"'), html.indexOf('</nav>', html.indexOf('id="my-tabs"')))), 'no Font Awesome in the tabs');
const myLinks = require('../server/frame/page-links').MY;
assert.deepStrictEqual(myLinks.map((l) => l.label), ['My Account'], "openvibe.my's bar has no second set of tabs");
assert.ok(read('public', 'js', 'my', 'profile.js').includes(JSON.stringify(myLinks)), 'the page sends the same list');

(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-frame-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    // The page without its scripts, then core.js's showSection and openInitialSection, and frame.js itself.
    const stubs = `window.__anon = false; window.__loaded = [];
        function isAnonSession() { return window.__anon; }
        function handleVerifyEmailToken() {} function mcPair() { window.__loaded.push('pair'); }
        function loadDataSection() { window.__loaded.push('data'); } function loadHistory() { window.__loaded.push('history'); }
        ${fnSource(core, 'showSection')}\n${fnSource(core, 'openInitialSection')}`;
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
        .replace('</body>', () => `<script>${stubs}</script><script>${frame}</script></body>`);
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/' || u.pathname === '/security') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : /^\/css\/my(-frame)?\.css$/.test(u.pathname) ? path.join(root, 'public', u.pathname) : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': /\.css$/.test(file) ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-frame-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const open = async (width, theme, at = '/', anon = false) => {
        const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
        if (width < 900) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await page.goto(base + at, { quietMs: 120, minMs: 40, maxMs: 10000 });
        const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
        await ev(`${theme === 'light' ? `const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]);` : ''}
            window.__anon = ${anon}; document.getElementById('user-name').textContent = 'Ann'; openInitialSection();`);
        return { page, ev };
    };
    // Where the page stands: the open tab, the visible parts and rows, what the address says.
    const STATE = `const vis = (el) => !!el && el.offsetParent !== null && el.getBoundingClientRect().height > 0;
        return { at: document.body.dataset.myAt, open: document.body.hasAttribute('data-my-open'), hash: location.hash,
            selected: [...document.querySelectorAll('#my-tabs [aria-selected="true"]')].map((t) => t.dataset.tab),
            parts: [...document.querySelectorAll('.settings > .section')].filter(vis).map((s) => s.id.slice(4)),
            rows: [...document.querySelectorAll('.myf-parts')].filter(vis).map((n) => n.dataset.myTab),
            back: vis(document.getElementById('my-back')) ? document.getElementById('my-back').textContent : null };`;
    try {
        // ── Old addresses open their tab and part (a phone shows the part alone) ──
        const ADDRESSES = [
            ['', 'home', []], ['#home', 'home', []], ['#profile', 'profile', []], ['#details', 'profile', ['profile']], ['#username', 'profile', ['profile'], 'username'],
            ['#themes', 'profile', ['themes']], ['#inventory', 'profile', []], ['#apps', 'apps', []], ['#inbox', 'inbox', []],
            ['#notifications', 'inbox', ['notifications']], ['#prefs', 'inbox', ['notifications'], 'prefs'], ['#approvals', 'inbox', ['approvals']],
            ['#history', 'inbox', ['history']], ['#connections', 'connections', []], ['#linked', 'connections', ['linked']], ['#accounts', 'connections', ['accounts']],
            ['#machines', 'connections', ['machines']], ['#machine-abc123', 'connections', ['machines']], ['#pair', 'connections', ['machines']], ['#anon', 'connections', ['anon']],
            ['#account', 'account', []], ['#settings', 'account', []], ['#security', 'account', ['security']], ['#phone', 'account', ['security']],
            ['#data', 'account', ['data']], ['#consent', 'account', ['data'], 'consent-card'], ['#content', 'account', ['content']], ['#standing', 'account', ['standing']],
            ['#emails', 'account', ['emails']], ['#account-emails-card', 'account', ['emails']], ['#delete', 'account', ['export'], 'delete-card'], ['#made-up', 'home', []],
            ['/security', 'account', ['security']],
            // One place each (ask 152 §4): Apps with access, Blocked people, AI and What you see are parts of their own.
            ['#allowed', 'connections', ['allowed']], ['#consent-apps', 'connections', ['allowed'], 'consent-apps'], ['#apps-list', 'connections', ['allowed']],
            ['#blocks', 'account', ['blocks']], ['#blocks-card', 'account', ['blocks']], ['#ai', 'account', ['ai']], ['#memory-card', 'account', ['ai']],
            ['#labels', 'account', ['labels']], ['#labels-card', 'account', ['labels']], ['#modules-card', 'account', ['export']],
        ];
        {
            const { page, ev } = await open(390, 'dark');
            for (const [addr, tab, parts, anchor] of ADDRESSES) {
                if (addr.startsWith('/')) continue;
                await ev(`history.replaceState(null, '', '/${addr}'); myLast = null; openInitialSection();`);
                const s = await ev(STATE);
                assert.strictEqual(s.at, tab, `${addr || '/'} opens ${tab}`);
                assert.deepStrictEqual(s.selected, [tab], `${addr || '/'}: one tab chosen`);
                assert.deepStrictEqual(s.parts, parts, `${addr || '/'} opens ${parts.join() || 'no part'} on a phone`);
                assert.deepStrictEqual(s.rows, parts.length || ['home', 'apps'].includes(tab) ? [] : [tab], `${addr || '/'}: the rows only without a part`);
                // (a card that waits for its data stays hidden until then; its place is open)
                if (anchor) assert.ok(await ev(`const el = document.getElementById(${JSON.stringify(anchor)}); return el.hidden ? el.parentElement.offsetParent !== null : el.offsetParent !== null;`), `${addr}: ${anchor} is in view`);
            }
            assert.ok((await ev('return window.__loaded;')).includes('pair'), '#pair starts pairing');
            await page.close();
        }
        {   // A path from the old hub (/security) on a computer: its part beside the rows.
            const { page, ev } = await open(1280, 'dark', '/security');
            const s = await ev(STATE);
            assert.deepStrictEqual([s.at, s.parts, s.rows], ['account', ['security'], ['account']], '/security opens Account › Sign-in and security');
            await page.close();
        }

        for (const width of [360, 390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                const { page, ev } = await open(width, theme);
                // ── The six tabs: one row, inside the screen, 44 px targets, 12 px words at least ──
                let got = await ev(`const b = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: Math.round(r.top), w: r.width, h: r.height }; };
                    const t = [...document.querySelectorAll('#my-tabs [role="tab"]')];
                    return { tabs: t.map(b), words: t.map((x) => x.querySelector('span')), font: Math.min(...t.map((x) => parseFloat(getComputedStyle(x).fontSize))),
                        clipped: t.filter((x) => x.querySelector('span').scrollWidth > x.querySelector('span').clientWidth + 1).length,
                        role: document.getElementById('my-tabs').getAttribute('role'), scroll: document.documentElement.scrollWidth - innerWidth,
                        colors: [getComputedStyle(t[0]).color, getComputedStyle(document.getElementById('my-tabs')).backgroundColor, getComputedStyle(t[1]).color] };`);
                assert.strictEqual(got.role, 'tablist', `${at}: a tablist`);
                assert.strictEqual(new Set(got.tabs.map((x) => x.t)).size, 1, `${at}: six tabs in one row ${JSON.stringify(got.tabs)}`);
                assert.ok(got.tabs.every((x) => x.l >= 0 && x.r <= width && x.w >= 44 && x.h >= 44), `${at}: inside the screen, 44 px each ${JSON.stringify(got.tabs)}`);
                assert.ok(got.font >= 12 && got.clipped === 0, `${at}: every word whole, 12 px or more`);
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll (${got.scroll})`);
                assert.notStrictEqual(got.colors[0], got.colors[1], `${at}: the chosen tab stands out of the bar`);
                assert.notStrictEqual(got.colors[0], got.colors[2], `${at}: the chosen tab differs from the others`);

                // ── Home: no settings rows and no part, nothing of the other tabs ──
                got = await ev(STATE);
                assert.deepStrictEqual([got.at, got.parts, got.rows], ['home', [], []], `${at}: Home alone`);
                assert.strictEqual(await ev(`return document.getElementById('settings').offsetParent;`), null, `${at}: no Settings heading`);

                // ── Tabs, rows and Back / Forward ──
                const click = async (sel) => { await ev(`document.querySelector(${JSON.stringify(sel)}).click();`); await wait(30); };
                await click('#my-tab-inbox');
                got = await ev(STATE);
                if (width < 900) assert.deepStrictEqual([got.at, got.parts, got.rows, got.back], ['inbox', [], ['inbox'], null], `${at}: Inbox is its rows`);
                else assert.deepStrictEqual([got.at, got.parts, got.rows], ['inbox', ['notifications'], ['inbox']], `${at}: Inbox is its rows beside the first part`);
                await click('.myf-row[data-part="approvals"]');
                got = await ev(STATE);
                assert.deepStrictEqual([got.hash, got.parts], ['#approvals', ['approvals']], `${at}: a row opens its part`);
                if (width < 900) {
                    assert.deepStrictEqual([got.rows, got.back], [[], 'Approvals'], `${at}: a phone shows the part alone, titled, with a way back`);
                    const b = await ev(`const r = document.getElementById('my-back').getBoundingClientRect(); return [r.height, getComputedStyle(document.getElementById('my-back')).getPropertyValue('font-size')];`);
                    assert.ok(b[0] >= 44, `${at}: a 44 px way back`);
                } else {
                    got = await ev(`const l = document.querySelector('.myf-parts[data-my-tab="inbox"]').getBoundingClientRect(), p = document.getElementById('sec-approvals').getBoundingClientRect();
                        return [Math.round(l.width), p.left >= l.right, Math.abs(p.top - l.top) <= 1];`);
                    assert.deepStrictEqual(got, [280, true, true], `${at}: the rows (280 px) beside the part`);
                }
                await ev('history.back();'); await wait(60);
                assert.deepStrictEqual((await ev(STATE)).at, 'inbox', `${at}: Back returns to Inbox`);
                assert.strictEqual((await ev(STATE)).hash, '#inbox', `${at}: and its address`);
                await ev('history.back();'); await wait(60);
                assert.strictEqual((await ev(STATE)).at, 'home', `${at}: Back again is Home`);
                await ev('history.forward();'); await wait(60);
                assert.strictEqual((await ev(STATE)).at, 'inbox', `${at}: Forward is Inbox again`);

                // ── A jump from the page's own code (Needs you's Review): the part's tab opens, and Back undoes it ──
                await click('#my-tab-home');
                await ev(`showSection('security');`); await wait(30);
                got = await ev(STATE);
                assert.deepStrictEqual([got.at, got.parts, got.hash], ['account', ['security'], '#security'], `${at}: showSection opens its tab`);
                await ev('history.back();'); await wait(60);
                assert.strictEqual((await ev(STATE)).at, 'home', `${at}: Back undoes the jump`);

                // ── Only one part in the layout, and no heading twice in any tab ──
                for (const tab of ['home', 'profile', 'apps', 'inbox', 'connections', 'account']) {
                    await click(`#my-tab-${tab}`);
                    got = await ev(`${STATE.replace(/return \{/, 'const st = {').replace(/\};$/, '};')}
                        const heads = [...document.querySelectorAll('h1, h2, h3')].filter(vis).map((x) => x.textContent.trim());
                        return { st, dup: heads.filter((x, i) => heads.indexOf(x) !== i), height: document.documentElement.scrollHeight, scroll: document.documentElement.scrollWidth - innerWidth };`);
                    assert.ok(got.st.parts.length <= 1, `${at} ${tab}: at most one part (${got.st.parts})`);
                    assert.deepStrictEqual(got.dup, [], `${at} ${tab}: no heading twice`);
                    assert.ok(got.scroll <= 0, `${at} ${tab}: no sideways scroll`);
                    if (width === 390 && theme === 'dark') console.log(`  390 ${tab}: ${got.height} px high`);
                }

                // ── Keyboard: arrows walk the tabs and open them, Home and End go to the ends ──
                await click('#my-tab-home');
                await ev(`document.getElementById('my-tab-home').focus();`);
                const key = async (k) => {
                    const vk = { ArrowRight: 39, ArrowLeft: 37, End: 35, Home: 36 }[k];
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: vk });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: vk });
                    await wait(30);
                };
                await key('ArrowRight');
                assert.deepStrictEqual(await ev(`return [document.activeElement.id, document.body.dataset.myAt, location.hash];`), ['my-tab-profile', 'profile', '#profile'], `${at}: → opens Profile`);
                await key('End');
                assert.deepStrictEqual(await ev(`return [document.activeElement.id, document.body.dataset.myAt];`), ['my-tab-account', 'account'], `${at}: End is Account`);
                await key('ArrowRight');
                assert.strictEqual(await ev(`return document.activeElement.id;`), 'my-tab-home', `${at}: → wraps to Home`);
                await key('ArrowLeft');
                assert.strictEqual(await ev(`return document.activeElement.id;`), 'my-tab-account', `${at}: ← wraps to Account`);
                assert.deepStrictEqual(await ev(`return [...document.querySelectorAll('#my-tabs [role="tab"]')].map((t) => t.tabIndex);`), [-1, -1, -1, -1, -1, 0], `${at}: one tab stop`);

                // ── Scrolled: the card goes, the tab row sticks under the bar ──
                await click('#my-tab-connections');
                await click('.myf-row[data-part="linked"]');
                got = await ev(`document.getElementById('sec-linked').style.minHeight = '3000px'; scrollTo(0, 1500);
                    return [Math.round(document.getElementById('my-tabs').getBoundingClientRect().top), Math.round(parseFloat(getComputedStyle(document.getElementById('my-tabs')).top)), document.getElementById('page-header').getBoundingClientRect().bottom < 0];`);
                assert.ok(got[0] === got[1] && got[2], `${at}: the tabs stick under the bar ${got}`);
                await click('#my-tab-account');
                got = await ev(`return [document.getElementById("my-tabs").getBoundingClientRect().top, parseFloat(getComputedStyle(document.getElementById("my-tabs")).top), scrollY, document.getElementById("main").style.minHeight, document.documentElement.scrollHeight, location.hash];`);
                assert.ok(got[0] <= got[1] + 1 && got[2] > 0, `${at}: a new tab starts under the stuck row ${got}`);
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();
            }
        }

        // ── Anon: Home, Profile (look), Apps, Connections; an address to the rest opens Anon ──
        for (const width of [390, 1280]) {
            {   // Apps with access is an account's: an anon's address to it opens Anon, and its row is not shown.
                const { page, ev } = await open(width, 'dark', '/#allowed', true);
                const got = await ev(`${STATE.replace(/return \{/, 'const st = {').replace(/\};$/, '};')} return { st, row: vis(document.querySelector('.myf-row[data-part="allowed"]')) };`);
                assert.deepStrictEqual([got.st.at, got.st.parts, got.row], ['connections', ['anon'], false], `${width}: an anon's #allowed opens Anon`);
                await page.close();
            }
            const { page, ev } = await open(width, 'dark', '/#security', true);
            let got = await ev(`${STATE.replace(/return \{/, 'const st = {').replace(/\};$/, '};')}
                return { st, tabs: [...document.querySelectorAll('#my-tabs [role="tab"]')].filter(vis).map((t) => t.dataset.tab), note: vis(document.querySelector('.myf-anon')) };`);
            assert.deepStrictEqual(got.tabs, ['home', 'profile', 'apps', 'connections'], `${width}: an anon has four tabs`);
            assert.deepStrictEqual([got.st.at, got.st.parts], ['connections', ['anon']], `${width}: #security opens Anon`);
            assert.ok(got.note, `${width}: one line on what an account adds`);
            await ev(`document.getElementById('my-tab-profile').click();`); await wait(30);
            got = await ev(`${STATE.replace(/return \{/, 'const st = {').replace(/\};$/, '};')} return { st, rows: [...document.querySelectorAll('.myf-parts[data-my-tab="profile"] .myf-row')].filter(vis).map((r) => r.textContent) };`);
            assert.ok(!got.rows.some((r) => /Your details/.test(r)) && got.rows.some((r) => /Look/.test(r)), `${width}: Profile is the look only`);
            if (width === 1280) assert.deepStrictEqual(got.st.parts, ['themes'], `${width}: the first row an anon can open`);
            await page.close();
        }
        console.log('my-frame-chrome: six tabs at 360, 390 and 1280, dark and light; every old address, Back and Forward, keys, anon');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
