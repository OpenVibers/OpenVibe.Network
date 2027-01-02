'use strict';
// openvibe.my's Home is short and Apps has it all (ask 152 §2; public/js/my/today.js, receipts.js, apps.js, frame.js,
// public/css/my-frame.css). In real Chrome at 390 and 1280 px, dark and light:
// - Home with everything there: Needs you, receipts as one folded row, four actions in one row, Pick up where you left
//   off, Live from people you follow, Agents while one runs; at 390 the tab under the tabs is at most about 1,200 px;
//   with nothing at all, one kind line and nothing else; none of the removed blocks and none of their reads;
// - Apps: the search on top filters as you type (the kinds with a match open, "Nothing by that name" when none);
//   Favourites (pinned sites and starred tools), Recently used, then every site by kind and every tool by kind as the
//   same tile; nothing is read before the tab opens; a star saves the newest list only, in order, and a failed save says
//   so and shows what the account holds; a list that did not load says so with Try again; an anon has no stars;
// - 44 px targets on touch, no text under 12 px, no sideways scroll, theme colours. Skipped without Chrome.
//   node test/my-home-apps-chrome.test.js        (OV_SHOTS=<dir> keeps a picture of each)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const html = read('public', 'my.html');
const core = read('public', 'js', 'my', 'core.js');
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

// ── The page: one Apps list, no second one; Home without what left it ──
for (const gone of ['td-net', 'td-nums', 'td-chips', 'td-sites', 'td-try', 'my-recent-tools', 'sec-apps', 'connect-apps-list']) assert.ok(!html.includes(`id="${gone}"`), `no #${gone}`);
assert.ok(!/On OpenVibe now|Your numbers|Try next|Latest AI briefs|Trending/.test(html), 'none of the removed headings');
const apps = html.slice(html.indexOf('<section class="ap" id="my-apps"'), html.indexOf('</section>\n\n    <details id="setup-fold"'));
assert.ok(apps.indexOf('id="ap-q"') < apps.indexOf('id="ap-fav"') && apps.indexOf('id="ap-fav"') < apps.indexOf('id="ap-recent"') && apps.indexOf('id="ap-recent"') < apps.indexOf('id="ap-sites"') && apps.indexOf('id="ap-sites"') < apps.indexOf('id="ap-tools"'), 'search, Favourites, Recently used, sites, tools');
assert.ok(!/fa-solid|fa-regular/.test(apps), 'no Font Awesome in the new markup');
assert.ok(/<div class="settings" data-my-tab="profile inbox connections account">/.test(html), 'the Apps tab has no rows and no parts');

// What the tests serve: the menu's own list of sites (as server/frame/service.js sends it) and a Tools catalogue.
const S = require('../server/frame/sites');
const FRAME = {
    nav: S.LISTED.filter((s) => s.status === 'open').map((s) => ({ id: s.id, name: S.MENU_NAME[s.id] || s.name, url: s.url || `https://${s.host}/`, icon: S.ICON_ALIAS[s.icon] || s.icon, tagline: S.MENU_LINE[s.id] || s.tagline, group: S.groupOf(s.id) })),
    groups: S.GROUPS.map((g) => ({ id: g.id, name: g.name })),
};
const FAMILIES = [['dev', 'Developer Tools'], ['net', 'Network Tools'], ['codes', 'Barcode & QR Tools'], ['img', 'Image Tools'], ['audio', 'Audio Tools'], ['docs', 'PDF & Document Tools'], ['text', 'Text & Logo Tools']];
const TOOLS = { families: FAMILIES.map(([id, name]) => ({ id, name })), tools: [
    { id: 'qr', family: 'codes', name: 'QR Code Generator', summary: 'Make a QR code for a link or text', keywords: ['barcode'], status: 'stable', hosts: ['qr.openvibe.tools'] },
    { id: 'yaml', family: 'dev', name: 'YAML to JSON Converter', summary: 'Convert between YAML and JSON', status: 'stable', hosts: [] },
    { id: 'heic', family: 'img', name: 'HEIC to JPG', summary: 'Needs a program that is missing', status: 'unavailable', hosts: [] },
    ...FAMILIES.flatMap(([id, name]) => Array.from({ length: 12 }, (_, i) => ({ id: `${id}-${i}`, family: id, name: `${name.split(' ')[0]} helper ${i + 1}`, summary: `A small ${name.toLowerCase()} helper`, status: 'stable', hosts: [] }))),
] };
const groupsWithSites = FRAME.groups.filter((g) => FRAME.nav.some((s) => s.group === g.id)).length;

(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-home-apps-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    // The page without its scripts; then core.js's routing, tools.js's favourites save, and the scripts themselves.
    // apiFetch answers from window.__api and writes down every read and write in window.__asked.
    const stubs = `window.__anon = false; window.__asked = []; window.__api = {}; window.__tools = 0; window.__toolsFail = false; window.__putDelay = 0; window.__putFail = false;
        let currentUser = { id: 7, username: 'annika', role: 'streamer' };
        const API = ''; function getAuthToken() { return 'tok'; } function isAnonSession() { return window.__anon; }
        function handleVerifyEmailToken() {} function mcPair() {} function loadDataSection() {} function loadHistory() {}
        ${fnSource(core, 'showSection')}\n${fnSource(core, 'openInitialSection')}
        let toolsUsage = null;\nasync ${fnSource(read('public', 'js', 'my', 'tools.js'), 'saveToolFavorites')}
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        async function apiFetch(p, o = {}) {
            const method = o.method || 'GET', body = o.body ? JSON.parse(o.body) : null;
            window.__asked.push([method, p, body, o.headers || null]);
            if (method === 'PUT') {
                await wait(window.__putDelay);
                if (window.__putFail) throw Object.assign(new Error('down'), { status: 503 });
                if (p === '/api/themes/me/sites') { window.__api[p] = { ...window.__api[p], pinned: body.pinned }; return window.__api[p]; }
                if (p === '/api/modules/tools.usage') { window.__api[p] = { revision: (window.__api[p].revision || 0) + 1, data: body.data }; return window.__api[p]; }
            }
            const v = window.__api[p];
            if (v === undefined || v === 404) throw Object.assign(new Error('no such read'), { status: v || 503 });
            return JSON.parse(JSON.stringify(v));
        }
        async function fetchWithTimeout(url) { window.__tools += 1; if (window.__toolsFail) throw new Error('down'); return { ok: true, json: async () => (${JSON.stringify(TOOLS)}) }; }
        window.OpenVibeFrame = { get: () => (${JSON.stringify(FRAME)}) };`;
    const scripts = ['frame.js', 'today.js', 'receipts.js', 'apps.js'].map((f) => `<script>${read('public', 'js', 'my', f)}</script>`).join('');
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
        .replace('</body>', () => `<script src="/shared/ov-glyphs.js"></script><script src="/shared/ov-icons.js"></script><script>${stubs}</script>${scripts}</body>`);
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : /^\/css\/my(-frame)?\.css$/.test(u.pathname) ? path.join(root, 'public', u.pathname) : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': /\.css$/.test(file) ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-home-apps-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const shot = async (page, name) => {
        if (!process.env.OV_SHOTS) return;
        const { w, hgt } = JSON.parse(await page.evaluate('JSON.stringify({ w: innerWidth, hgt: document.documentElement.scrollHeight })'));
        const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: w, height: Math.min(hgt, 6000), scale: 1 } });
        fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
    const task = (id) => ({ service: 'actor', id, kind: 'agent_task', title: id, href: `https://openvibe.actor/tasks/${id}`, actions: ['open'] });
    const MANY = {
        '/api/v1/me/actions': { buckets: { running: [task('r1')], waiting: [task('w1'), { ...task('w2'), title: 'Find three cheap flights', summary: 'Read 4 pages' }], scheduled: [], done: [task('d1')], failed: [] } },
        '/api/v1/me/live-follows': { live: [1, 2, 3].map((i) => ({ username: `p${i}`, name: `Person ${i}`, title: `Stream ${i}`, viewers: i * 4, url: `https://openvibe.live/@p${i}` })), following: 40 },
        '/api/history?limit=30': { items: Array.from({ length: 10 }, (_, i) => ({ title: `Page ${i}`, url: `https://openvibe.wiki/p/${i}`, service: 'wiki', service_label: 'Wiki', updated_at: ago(i * 30 + 5) })) },
        '/api/coins/me?with=vibes': { balance: 1240, vibes: 400, vibes_scale: 2 },
        '/api/v1/me/receipts': { enabled: true, receipts: Array.from({ length: 7 }, (_, i) => ({ message_id: `m${i}`, merchant: `Shop ${i}`, summary: `Order ${i} delivered`, received_at: '2026-12-30T09:30:00Z' })) },
        '/api/themes/me/sites': { pinned: ['live'], recent: ['games', 'live', 'tools'] },
        '/api/modules/tools.usage': { revision: 3, data: { favorites: ['qr'], recent: [{ tool: 'yaml', at: ago(60) }] } },
    };
    const open = async (width, theme, api, { anon = false } = {}) => {
        const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
        if (width < 900) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await page.goto(base + '/', { quietMs: 120, minMs: 40, maxMs: 10000 });
        const ev = async (js) => { const v = await page.evaluate(`(async () => JSON.stringify(await (async () => { ${js} })()))()`); return v === undefined ? undefined : JSON.parse(v); };
        await ev(`${theme === 'light' ? `const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]);` : ''}
            window.__api = ${JSON.stringify(api)}; window.__anon = ${anon}; document.getElementById('user-name').textContent = 'Annika';
            openInitialSection(); if (!${anon}) { loadToday(); loadReceipts(); } await wait(150);`);
        return { page, ev };
    };
    const vis = `const vis = (el) => !!el && !el.closest('[hidden]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        const texts = (root) => [...root.querySelectorAll('*')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));`;
    const HOME = `${vis}
        const blocks = [...document.querySelectorAll('[data-my-tab~="home"]')].filter((el) => vis(el) && !el.querySelector('[data-my-tab~="home"]'));
        const tabs = document.getElementById('my-tabs').getBoundingClientRect();
        const acts = [...document.querySelectorAll('#me-acts .me-act')];
        const rc = document.getElementById('receipts');
        return { shown: blocks.map((b) => b.id || b.className), height: Math.round(Math.max(...blocks.map((b) => b.getBoundingClientRect().bottom)) - tabs.bottom),
            acts: acts.map((a) => a.textContent), actTops: [...new Set(acts.map((a) => Math.round(a.getBoundingClientRect().top)))].length, actH: Math.min(...acts.map((a) => a.getBoundingClientRect().height)),
            receipts: vis(rc) ? { open: rc.open, h: Math.round(rc.getBoundingClientRect().height), line: document.getElementById('receipts-line').textContent } : null,
            empty: vis(document.getElementById('td-empty')) ? document.getElementById('td-empty').textContent : null,
            minFont: Math.min(...texts(document.getElementById('main')).map((el) => parseFloat(getComputedStyle(el).fontSize))),
            scroll: document.documentElement.scrollWidth - innerWidth, asked: window.__asked.map((a) => a[1]) };`;
    const APPS = `${vis}
        const root = document.getElementById('my-apps'), names = (sel) => [...root.querySelectorAll(sel)].filter(vis).map((t) => t.querySelector('b').textContent);
        const stars = [...root.querySelectorAll('.ap-star')].filter(vis), gos = [...root.querySelectorAll('.ap-go, .ap-group > summary')].filter(vis);
        const cs = getComputedStyle(root.querySelector('.ap-find'));
        return { at: document.body.dataset.myAt, fav: names('#ap-fav .ap-tile'), recent: names('#ap-recent .ap-tile'), tiles: names('.ap-group .ap-tile'),
            siteGroups: [...root.querySelectorAll('#ap-sites .ap-group')].filter(vis).map((g) => [g.querySelector('summary b').textContent, +g.querySelector('summary small').textContent, g.open]),
            toolGroups: [...root.querySelectorAll('#ap-tools .ap-group')].filter(vis).map((g) => [g.querySelector('summary b').textContent, +g.querySelector('summary small').textContent, g.open]),
            findTop: Math.round(root.querySelector('.ap-find').getBoundingClientRect().top), firstTop: Math.round(Math.min(...[...root.children].filter(vis).map((c) => c.getBoundingClientRect().top))),
            none: vis(document.getElementById('ap-none')), state: vis(document.getElementById('ap-state')) ? document.getElementById('ap-state').textContent.trim() : null,
            said: document.getElementById('ap-said').textContent, siteStars: root.querySelectorAll('#ap-sites .ap-star').length, toolStars: root.querySelectorAll('#ap-tools .ap-star').length, keys: vis(root.querySelector('.ap-keys')),
            starBox: stars.map((s) => { const r = s.getBoundingClientRect(); return Math.min(r.width, r.height); }), goH: gos.map((g) => g.getBoundingClientRect().height),
            pressed: Object.fromEntries([...root.querySelectorAll('.ap-tile')].filter(vis).map((t) => [t.querySelector('b').textContent, t.querySelector('.ap-star')?.getAttribute('aria-pressed') || null])),
            height: Math.round(root.getBoundingClientRect().height), minFont: Math.min(...texts(root).map((el) => parseFloat(getComputedStyle(el).fontSize))),
            scroll: document.documentElement.scrollWidth - innerWidth, colors: [cs.color, cs.backgroundColor], asked: window.__asked.map((a) => a.slice(0, 3)), tools: window.__tools };`;
    const type = (q) => `{ const i = document.getElementById('ap-q'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); await wait(20); }`;
    const starOf = (name) => `[...document.querySelectorAll('#my-apps .ap-tile')].find((t) => !t.closest('[hidden]') && t.querySelector('b').textContent === ${JSON.stringify(name)}).querySelector('.ap-star')`;
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                // ── Home with everything there ──
                let { page, ev } = await open(width, theme, MANY);
                let got = await ev(HOME);
                assert.deepStrictEqual(got.shown, ['needs-you', 'receipts', 'me-acts', 'me-agents', 'td-continue', 'td-now'], `${at}: Home's blocks, in order`);
                assert.deepStrictEqual(got.acts, ['Go live', 'Messages', 'Ask Actor', 'Your files'], `${at}: four actions`);
                assert.strictEqual(got.actTops, 1, `${at}: in one row`);
                assert.ok(got.actH >= 44, `${at}: 44 px targets (${got.actH})`);
                assert.strictEqual(got.receipts.open, false, `${at}: receipts folded to one row`);
                assert.match(got.receipts.line, /^7 · Shop 0 · [A-Z][a-z]{2} \d{1,2}(, \d{4})?$/, `${at}: how many, the newest and its day (${got.receipts.line})`);
                assert.ok(got.receipts.h <= 60, `${at}: one row high (${got.receipts.h})`);
                assert.ok(got.minFont >= 12, `${at}: no text under 12 px (${got.minFont})`);
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll`);
                if (width === 390) assert.ok(got.height <= 1200, `${at}: Home is at most about 1,200 px with everything there (${got.height})`);
                console.log(`  ${at}: Home ${got.height} px under the tabs, with everything there`);
                for (const gone of ['/api/frame', '/api/v1/me/try-next', '/api/themes/me/sites', '/api/v1/me/nodes', '/api/notifications/unread-count', '/api/modules/tools.usage']) {
                    assert.ok(!got.asked.some((p) => p.startsWith(gone)), `${at}: Home does not read ${gone}`);
                }
                await shot(page, `home-${width}-${theme}-many`);

                // ── Apps: read when it opens, then everything in one list ──
                assert.strictEqual(await ev('return window.__tools;'), 0, `${at}: the tools are not read before Apps opens`);
                await ev(`document.getElementById('my-tab-apps').click(); await wait(150);`);
                got = await ev(APPS);
                assert.strictEqual(got.at, 'apps');
                assert.strictEqual(got.state, null, `${at}: loaded (${got.state})`);
                assert.strictEqual(got.findTop, got.firstTop, `${at}: the search is on top`);
                assert.deepStrictEqual(got.fav, ['Live', 'QR Code Generator'], `${at}: Favourites: the pinned site and the starred tool`);
                assert.deepStrictEqual(got.recent, ['Games', 'Tools', 'YAML to JSON Converter'], `${at}: Recently used, without what is in Favourites`);
                assert.strictEqual(got.siteGroups.length, groupsWithSites, `${at}: every kind of site`);
                assert.strictEqual(got.siteGroups.reduce((n, g) => n + g[1], 0), FRAME.nav.length, `${at}: every site, once`);
                assert.deepStrictEqual(got.toolGroups.map((g) => g[0]), FAMILIES.map((f) => f[1].replace(/ Tools(?=$| \()/, '')), `${at}: every kind of tool, in the catalogue's words ("Tools" stands over them once)`);
                const places = await ev(`return ['#ap-sites', '#ap-tools'].map((id) => { const g = [...document.querySelectorAll(id + ' .ap-group:not([open])')].map((x) => x.getBoundingClientRect()); return [new Set(g.map((x) => Math.round(x.left))).size, Math.min(...g.map((x) => x.height)), Math.max(...g.map((x) => x.right))]; });`);
                for (const [columns, low, right] of places) assert.ok(columns === (width < 620 ? 2 : 4) && low >= 44 && right <= width, `${at}: the kinds stand side by side (${columns} columns, ${low} px high)`);
                assert.strictEqual(got.toolGroups.reduce((n, g) => n + g[1], 0), TOOLS.tools.length - 1, `${at}: every tool but the unavailable one`);
                assert.ok([...got.siteGroups, ...got.toolGroups].every((g) => !g[2]), `${at}: the kinds are folded`);
                assert.ok(got.keys, `${at}: the agents' apps are one row`);
                assert.ok(got.minFont >= 12 && got.scroll <= 0, `${at}: readable and inside (${got.minFont}, ${got.scroll})`);
                assert.notStrictEqual(got.colors[0], got.colors[1], `${at}: theme colours`);
                if (width === 390) {
                    assert.ok(got.starBox.every((x) => x >= 44) && got.goH.every((x) => x >= 44), `${at}: 44 px targets (${Math.min(...got.starBox)}, ${Math.min(...got.goH)})`);
                    assert.ok(got.height <= 2 * 860, `${at}: at most two phone screens folded (${got.height})`);
                }
                console.log(`  ${at}: Apps ${got.height} px folded`);
                await shot(page, `apps-${width}-${theme}`);

                // ── The search filters as you type ──
                await ev(type('qr'));
                got = await ev(APPS);
                assert.deepStrictEqual([got.fav, got.recent, got.keys], [[], [], false], `${at}: while finding, only what is found`);
                assert.ok(got.tiles.length > 0 && got.tiles.every((n) => /qr/i.test(n) || /Barcode/.test(n)), `${at}: every tile found has qr (${got.tiles})`);
                assert.deepStrictEqual(got.toolGroups.map((g) => [g[0], g[2]]), [['Barcode & QR', true]], `${at}: the kind with a match opens, the rest step aside`);
                await ev(type('video'));
                got = await ev(APPS);
                assert.ok(got.siteGroups.some((g) => g[2]) && got.tiles.includes('Video'), `${at}: a site is found by its name (${got.tiles})`);
                await ev(type('zzqx'));
                assert.strictEqual((await ev(APPS)).none, true, `${at}: nothing by that name`);
                await ev(type(''));
                got = await ev(APPS);
                assert.ok(!got.none && [...got.siteGroups, ...got.toolGroups].every((g) => !g[2]) && got.fav.length === 2, `${at}: cleared, as it was`);
                if (width === 390 && theme === 'dark') { await ev(type('image')); await shot(page, 'apps-390-dark-finding'); await ev(type('')); }

                // ── Stars: a site is a pin, a tool a favourite; only the newest list is sent ──
                // A star inside an open kind: the kind stays open and the focus stays on the star.
                const kept = await ev(`const g = [...document.querySelectorAll('#ap-sites .ap-group')].find((x) => x.querySelector('summary b').textContent === 'Play'); g.open = true;
                    const s = [...g.querySelectorAll('.ap-tile')].find((t) => t.querySelector('b').textContent === 'Games').querySelector('.ap-star'); s.focus(); s.click(); await wait(60);
                    const r = [g.open, document.activeElement === s, s.getAttribute('aria-pressed'), s.getAttribute('aria-label')]; g.open = false; return r;`);
                assert.deepStrictEqual(kept, [true, true, 'true', 'Take Games out of Favourites'], `${at}: the kind stays open, the focus stays, the star says so`);
                got = await ev(APPS);
                assert.deepStrictEqual(got.fav, ['Games', 'Live', 'QR Code Generator'], `${at}: a star keeps it in Favourites`);
                assert.deepStrictEqual(got.asked.filter((a) => a[0] === 'PUT').map((a) => a[2]), [{ pinned: ['games', 'live'] }], `${at}: the pins are saved`);
                // On, off, on while the first save is still on its way: it finishes, the middle list is never sent, and the
                // newest goes next, naming the revision the first one made; then on, off ends off.
                const yaml = starOf('YAML to JSON Converter');
                await ev(`window.__putDelay = 120; ${yaml}.click(); await wait(10); ${yaml}.click(); await wait(10); ${yaml}.click(); await wait(400);`);
                const toolPuts = () => ev(`return window.__asked.filter((a) => a[0] === 'PUT' && a[1] === '/api/modules/tools.usage').map((a) => [a[2].data.favorites.join(), a[3]['If-Match']]);`);
                assert.deepStrictEqual(await toolPuts(), [['yaml,qr', '3'], ['yaml,qr', '4']], `${at}: on, off, on: the newest list, in order, each naming the revision before it`);
                assert.strictEqual((await ev(APPS)).pressed['YAML to JSON Converter'], 'true', `${at}: and it shows on`);
                await ev(`${yaml}.click(); await wait(10); ${yaml}.click(); await wait(10); ${yaml}.click(); await wait(400); window.__putDelay = 0;`);
                assert.deepStrictEqual((await toolPuts()).slice(2), [['qr', '5'], ['qr', '6']], `${at}: off, on, off: it ends off, as clicked last`);
                assert.strictEqual((await ev(APPS)).pressed['YAML to JSON Converter'], 'false', `${at}: and it shows off`);
                // On, then off while that save is on its way: its answer (on) does not undo the off, and the off is sent next.
                await ev(`window.__putDelay = 120; ${yaml}.click(); await wait(10); ${yaml}.click(); await wait(400); window.__putDelay = 0;`);
                assert.deepStrictEqual((await toolPuts()).slice(4), [['yaml,qr', '7'], ['qr', '8']], `${at}: on, off: the off is saved last`);
                assert.strictEqual((await ev(APPS)).pressed['YAML to JSON Converter'], 'false', `${at}: and it shows off`);
                await ev(`window.__putFail = true; ${starOf('Live')}.click(); await wait(80); window.__putFail = false;`);
                got = await ev(APPS);
                assert.strictEqual(got.said, 'Could not save your favourites. Try again.', `${at}: a failed save says so`);
                assert.ok(got.fav.includes('Live'), `${at}: and shows what the account holds`);
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();

                // ── Nothing at all: one kind line on Home; the tools did not load: Try again ──
                ({ page, ev } = await open(width, theme, { '/api/v1/me/actions': { buckets: { running: [], waiting: [], scheduled: [], done: [], failed: [] } }, '/api/history?limit=30': { items: [] }, '/api/v1/me/live-follows': { live: [], following: 0 }, '/api/v1/me/receipts': { enabled: false, receipts: [] }, '/api/modules/tools.usage': 404 }));
                got = await ev(HOME);
                assert.deepStrictEqual(got.shown, ['me-acts', 'td-empty'], `${at}: nothing: the actions and one line`);
                assert.strictEqual(got.empty, 'Nothing waits for you. Find a place in Apps, or go live.', `${at}: something kind and useful`);
                await shot(page, `home-${width}-${theme}-none`);
                await ev(`window.__toolsFail = true; document.getElementById('my-tab-apps').click(); await wait(150);`);
                got = await ev(APPS);
                assert.match(got.state, /^Could not load the tools\. Try again$/, `${at}: the tools did not load (${got.state})`);
                assert.ok(got.siteGroups.length === groupsWithSites && got.fav.length === 0 && got.recent.length === 0, `${at}: the sites are still there; nothing kept yet`);
                const retry = await ev(`const b = document.querySelector('#ap-state button'); return Math.round(b.getBoundingClientRect().height);`);
                assert.ok(retry >= 44, `${at}: a 44 px Try again (${retry})`);
                await ev(`window.__toolsFail = false; document.querySelector('#ap-state button').click(); await wait(150);`);
                got = await ev(APPS);
                assert.ok(got.state === null && got.toolGroups.length === FAMILIES.length, `${at}: Try again brings them`);
                // The pins could not be read: no site has a star, so no star can replace the pins the account holds. No
                // tools record yet is a known empty one: the stars are there, and the first save names revision 0.
                assert.deepStrictEqual([got.siteStars, got.toolStars], [0, TOOLS.tools.length - 1], `${at}: stars only where the list was read`);
                await ev(`${type('qr')} ${starOf('QR Code Generator')}.click(); await wait(80); ${type('')}`);
                assert.deepStrictEqual(await ev(`return window.__asked.filter((a) => a[0] === 'PUT').map((a) => [a[1], a[2].data.favorites, a[3]['If-Match']]);`),
                    [['/api/modules/tools.usage', ['qr'], '0']], `${at}: the first favourite creates the record`);
                assert.deepStrictEqual((await ev(APPS)).fav, ['QR Code Generator'], `${at}: and it is in Favourites`);
                await page.close();
            }
        }
        // ── An anon: every site and tool, no stars, no keys row ──
        {
            const { page, ev } = await open(390, 'dark', {}, { anon: true });
            await ev(`document.getElementById('my-tab-apps').click(); await wait(150);`);
            const got = await ev(APPS);
            assert.deepStrictEqual([got.at, got.starBox.length, got.keys, got.siteGroups.length], ['apps', 0, false, groupsWithSites], 'an anon sees the list without stars');
            assert.ok(!got.asked.some((a) => /themes\/me\/sites|tools\.usage/.test(a[1])), 'and nothing of an account is read');
            await page.close();
        }
        console.log('my-home-apps-chrome: a short Home (everything, nothing), and Apps as the one place (search, stars, kinds, failures, anon) at 390 and 1280, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
