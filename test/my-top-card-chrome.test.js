'use strict';
// openvibe.my's top card (ask 152 §1; public/js/my/card.js, the card's rules in public/css/my-frame.css). In real Chrome
// at 390 and 1280 px, dark and light, for a person with many things and one with nothing:
// - the picture is the bar's (OV.face: the drawing the name makes), never the letter, also when a picture breaks;
// - name, @name, role badge, the standing chip (standing.js's answer; the first level says "New member"), status;
// - one line of counts as links, real numbers only (a 0 or an unknown count is left out, and so is the line);
// - OpenCoins and Vibes as two plain numbers and one Wallet link: no last-transaction line, no Tip a creator, no greeting;
// - up to six item tiles, worn first then newest, "+13" on the last, each opening the inventory; "Nothing yet" and
//   "did not load" as one quiet line; the tiles' place is kept while they load (no jump);
// - Public page and Edit profile; every button of a row 44 px high; no text under 12 px; no sideways scroll;
// - about 250 px high at 390 and about 170 px at 1280, one row on a computer (you, counts and balances, items).
// Skipped without Chrome.   node test/my-top-card-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const html = read('public', 'my.html');
const card = read('public', 'js', 'my', 'card.js');
const profile = read('public', 'js', 'my', 'profile.js');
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

// ── The page and the script ──
const header = html.slice(html.indexOf('<header class="me" id="page-header">'), html.indexOf('</header>'));
assert.ok(!/user-greeting|td-money-last|me-tip|Tip a creator|fa-solid/.test(header), 'no greeting, last change, Tip a creator or Font Awesome in the card');
assert.ok(/<img class="avatar" id="user-avatar" alt="">/.test(header), 'the face has no source until the card sets one');
assert.ok(!/innerHTML|insertAdjacentHTML/.test(card), 'card.js never parses item names or counts as HTML');
assert.ok(html.indexOf('src="/js/my/card.js"') > html.indexOf('src="/js/my/today.js"') && html.indexOf('src="/js/my/card.js"') < html.indexOf('src="/js/my/profile.js"'), 'card.js loads before profile.js draws the header');
assert.match(fnSource(profile, 'renderHeader'), /meCard\(user\)/, 'the header draws the card');
assert.ok(!/avatarSrc\(user, 96\)/.test(fnSource(profile, 'renderHeader')), 'and no longer draws the letter itself');

const SUBJECT = 'usr_01JZ0000000000000000000AAA';
const def = (n, art) => [`itd_01JZ0000000000000000000${String(n).padStart(3, '0')}`, { id: `itd_${n}`, kind: 'live.hat', name: `Item ${n}`, art }];
function inventory(count) {
    const defs = {}, instances = [];
    for (let n = 1; n <= count; n += 1) {
        const [id, d] = def(n, n === 3 ? { token: 'name-fx-rainbow' } : n % 2 ? { emoji: '🎩' } : { media_id: 'med_01JZ00000000000000000000MD', emoji: '🌟' });
        defs[id] = d;
        instances.push({ id: `inv_${n}`, definition_id: id, state: n === 20 ? 'consumed' : 'owned', acquired_at: `2026-12-${String(n).padStart(2, '0')}T00:00:00Z` });
    }
    return { subject: SUBJECT, instances, definitions: defs, next_cursor: null };
}
// Items 2 and 5 are worn: they come first (the newer first), then the newest (19, 18, …; 20 was used up).
const EQUIPPED = { subject: SUBJECT, slots: { 'live.hat:hat': { instance_id: 'inv_2' }, 'live.name_effect:name_effect': { instance_id: 'inv_5' } } };
const STANDING = { level: 2, name: 'Member', factor: 2, in_force: { level: 2, name: 'Member', factor: 2 }, why: [], steps: [] };

(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-top-card-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    // The page without its scripts; then the card's own code: card.js, standing.js, today.js's renderMoney, profile.js's
    // renderHeader, themes.js's letter, faces.js as navbar.js's OV.face calls it. apiFetch answers from window.__api.
    const stubs = `window.MY_HOST = false; window.__asked = []; let currentUser = null;
        function isAnonSession() { return !!(currentUser && currentUser.is_anon); }
        const usernameInput = { label: (u) => u.display_name || u.username };
        const ovSubjectRe = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/, ovUsernameRe = /^[A-Za-z0-9_.-]{1,40}$/;
        async function apiFetch(p) { window.__asked.push(p); const k = Object.keys(window.__api).find((x) => p.startsWith(x)); const v = k ? await window.__api[k] : undefined;
            if (v === undefined || v instanceof Error) throw v || new Error('no such read'); return v; }
        const tdNum = (n) => Number(n || 0).toLocaleString();
        ${fnSource(read('public', 'js', 'my', 'themes.js'), 'avatarPlaceholder')}
        ${fnSource(profile, 'markName')}\n${fnSource(profile, 'renderHeader')}
        ${fnSource(read('public', 'js', 'my', 'today.js'), 'renderMoney')}
        window.OV = { face: (el, p, size, broken) => OVFaces.paint(el, p, { size, broken }) };`;
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
        .replace('</body>', () => `<script src="/shared/faces.js"></script><script>${stubs}</script><script>${read('public', 'js', 'my', 'standing.js')}</script><script>${card}</script><script>${read('public', 'js', 'my', 'frame.js')}</script></body>`);
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : /^\/css\/my(-frame)?\.css$/.test(u.pathname) ? path.join(root, 'public', u.pathname) : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': /\.css$/.test(file) ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-card-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    // OV_SHOTS=<dir>: a picture of each card, to look at by eye.
    const shot = async (page, name, box) => {
        const { data } = await page.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: box.r + 16, height: box.b + 80, scale: 1 } });
        fs.writeFileSync(path.join(process.env.OV_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
    };
    const open = async (width, theme) => {
        const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
        if (width < 900) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
        await page.goto(base + '/', { quietMs: 120, minMs: 40, maxMs: 10000 });
        const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
        const evp = async (js) => JSON.parse(await page.evaluate(`(async () => JSON.stringify(await (async () => { ${js} })()))()`));
        if (theme === 'light') await ev(`const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]);`);
        return { page, ev, evp };
    };
    // Draws the card for one person, as loadUser, loadToday and loadStanding do.
    const draw = (user, api, { following, coins, standing, status = true } = {}) => `window.__api = ${api};
        currentUser = ${JSON.stringify(user)}; renderHeader(currentUser);
        meFollowing(${JSON.stringify(following === undefined ? null : { following })});
        renderMoney(${JSON.stringify(coins || null)}); meStanding(${JSON.stringify(standing || null)});
        const st = document.getElementById('me-status'); st.hidden = ${!status};`;
    const MEASURE = `const vis = (el) => !!el && !el.closest('[hidden]') && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        const c = document.getElementById('page-header'), r = (el) => { const b = el.getBoundingClientRect(); return { l: Math.round(b.left), r: Math.round(b.right), t: Math.round(b.top), b: Math.round(b.bottom), h: Math.round(b.height), w: Math.round(b.width) }; };
        const tiles = [...document.querySelectorAll('#me-wear .me-tile')];
        const texts = [...c.querySelectorAll('*')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()));
        const flat = (el) => el.textContent.replace(/\\s+/g, ' ').trim();
        const words = (id) => { const el = document.getElementById(id); if (!vis(el)) return null; const kids = [...el.children].filter((k) => k.getClientRects().length); return kids.length > 1 ? kids.map(flat).join(' ') : flat(el); };
        return { card: r(c), face: r(c.querySelector('.me-face')), nums: vis(document.getElementById('me-nums')) ? r(document.getElementById('me-nums')) : null,
            money: r(document.getElementById('coins')), wear: r(document.getElementById('me-wear')), tabs: r(document.getElementById('my-tabs')),
            numsText: words('me-nums'), numLinks: [...document.querySelectorAll('#me-nums a')].map((a) => a.getAttribute('href')), moneyText: words('coins'),
            chip: words('me-standing'), badges: words('user-badges'), sub: words('user-subtitle'), wearText: words('me-wear'),
            tiles: tiles.map((t) => ({ label: t.getAttribute('aria-label'), href: t.getAttribute('href'), worn: t.classList.contains('is-worn'), more: t.querySelector('.me-tile-more')?.textContent || '' })),
            tileBox: tiles.map(r), rowHeights: [...c.querySelectorAll('.me-status, .me-go .ovk-btn')].filter(vis).map((b) => Math.round(b.getBoundingClientRect().height)),
            go: [...c.querySelectorAll('.me-go a')].filter(vis).map((a) => [a.textContent.trim(), a.getAttribute('href')]), wallet: c.querySelector('.me-wallet')?.getAttribute('href'),
            minFont: Math.min(...texts.map((el) => parseFloat(getComputedStyle(el).fontSize))), out: texts.filter((el) => { const b = el.getBoundingClientRect(); return b.right > c.getBoundingClientRect().right + 1 || b.left < c.getBoundingClientRect().left - 1; }).map((el) => el.textContent.trim()).slice(0, 3),
            scroll: document.documentElement.scrollWidth - innerWidth, text: c.textContent, busy: document.getElementById('me-wear').getAttribute('aria-busy') };`;
    const FACE = `const img = document.getElementById('user-avatar'); const src = img.getAttribute('src') || '';
        return { name: img.getAttribute('data-ov-face'), drawn: img.hasAttribute('data-ov-face-drawn'), svg: src.startsWith('data:image/svg+xml,'), letter: decodeURIComponent(src).includes('<text') };`;
    const faceDrawn = async (ev) => { for (let i = 0; i < 100; i += 1) { const f = await ev(FACE); if (f.drawn) return f; await wait(50); } return ev(FACE); };
    const MANY = { id: 7, username: 'annika', display_name: 'Annika', role: 'streamer', subject_id: SUBJECT, avatar_url: null, profile_color: '#22aa88' };
    const manyApi = `{ '/api/v1/follows/channel/${SUBJECT}': { followers: 1234 }, '/api/frame/wallet/api/v1/me/items': ${JSON.stringify(inventory(20))},
        '/api/frame/wallet/api/v1/people/${SUBJECT}/equipped': ${JSON.stringify(EQUIPPED)} }`;
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                // ── Many things ──
                let { page, ev, evp } = await open(width, theme);
                await ev(draw(MANY, manyApi, { following: 30, coins: { balance: 1240, vibes: 400, vibes_scale: 2 }, standing: STANDING }));
                await wait(80);
                let m = await ev(MEASURE);
                const f = await faceDrawn(ev);
                assert.deepStrictEqual([f.name, f.drawn, f.svg, f.letter], ['annika', true, true, false], `${at}: the picture is the drawing the bar shows, not a letter ${JSON.stringify(f)}`);
                assert.strictEqual(m.sub, '@annika', `${at}: @name`);
                assert.match(m.badges, /streamer/i, `${at}: the role badge`);
                assert.strictEqual(m.chip, 'Member', `${at}: the standing chip`);
                assert.strictEqual(m.numsText, '1,234 followers 30 following', `${at}: one line of counts`);
                assert.deepStrictEqual(m.numLinks, ['https://openvibe.network/@annika', '#td-now'], `${at}: each count a link`);
                assert.match(m.moneyText, /^1,240 (OpenCoins )?4\.00 (Vibes )?Wallet$/, `${at}: two plain numbers and Wallet (${m.moneyText})`);
                assert.strictEqual(m.wallet, '/wallet');
                assert.ok(!/Good (morning|afternoon|evening)|Up late|Tip a creator|for the quest/.test(m.text), `${at}: no greeting, no Tip a creator, no last change`);
                assert.strictEqual(m.tiles.length, 6, `${at}: six tiles`);
                assert.deepStrictEqual(m.tiles.map((t) => t.label.split(',')[0]), ['Item 5', 'Item 2', 'Item 19', 'Item 18', 'Item 17', 'Item 16'], `${at}: worn first, then newest; a used-up item is not shown`);
                assert.deepStrictEqual(m.tiles.map((t) => t.worn), [true, true, false, false, false, false], `${at}: the worn ones are marked`);
                assert.deepStrictEqual([m.tiles[5].more, m.tiles.slice(0, 5).every((t) => !t.more)], ['+13', true], `${at}: "+13" on the last (19 owned)`);
                assert.ok(m.tiles.every((t) => t.href === 'https://openvibe.my/inventory'), `${at}: each tile opens the inventory`);
                assert.deepStrictEqual(m.go, [['Public page', 'https://openvibe.network/@annika'], ['Edit profile', '#details']], `${at}: Public page and Edit profile`);
                assert.ok(m.rowHeights.length === 3 && m.rowHeights.every((x) => x === 44), `${at}: status and both buttons 44 px (${m.rowHeights})`);
                assert.ok(m.minFont >= 12, `${at}: no text under 12 px (${m.minFont})`);
                assert.deepStrictEqual(m.out, [], `${at}: nothing sticks out of the card`);
                assert.ok(m.scroll <= 0, `${at}: no sideways scroll`);
                assert.ok(m.tabs.t >= m.card.b, `${at}: the tabs under the card`);
                if (width === 390) assert.ok(m.card.h <= 255, `${at}: about 250 px high (${m.card.h})`);
                else {
                    assert.ok(m.card.h <= 180, `${at}: about 170 px high (${m.card.h})`);
                    assert.ok(m.face.r < m.nums.l && m.money.r < m.wear.l && m.nums.r < m.wear.l, `${at}: one row: you, then counts and balances, then items ${JSON.stringify([m.face, m.nums, m.wear])}`);
                    assert.ok(m.wear.t >= m.card.t && m.wear.b <= m.card.b, `${at}: the items inside the row`);
                }
                console.log(`  ${at}: card ${m.card.w} x ${m.card.h} px`);
                if (process.env.OV_SHOTS) await shot(page, `${at.replace(' ', '-')}-many`, m.card);
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();

                // ── Nothing: no counts line, "Nothing yet", 0 balances said as numbers ──
                ({ page, ev, evp } = await open(width, theme));
                const NONE = { id: 8, username: 'newbie', display_name: 'Newbie', role: 'user', subject_id: SUBJECT.replace('AAA', 'BBB'), avatar_url: null };
                await ev(draw(NONE, `{ '/api/v1/follows/channel/': { followers: 0 }, '/api/frame/wallet/api/v1/me/items': { instances: [], definitions: {} }, '/api/frame/wallet/api/v1/people/': { slots: {} } }`,
                    { following: 0, coins: { balance: 0, vibes: 0, vibes_scale: 2 }, standing: null }));
                await wait(80);
                m = await ev(MEASURE);
                assert.strictEqual(m.numsText, null, `${at}: no counts line when every count is 0`);
                assert.strictEqual(m.chip, null, `${at}: no chip when the standing is not known`);
                // The first level's own word, "New", beside a name read as a badge for something new: it says "New member".
                await ev(`meStanding(${JSON.stringify({ level: 1, name: 'New', factor: 1, in_force: { level: 1, name: 'New', factor: 1 }, why: [], steps: [] })});`);
                assert.deepStrictEqual(await ev(`const c = document.getElementById('me-standing'); return [c.textContent, c.getAttribute('aria-label')];`), ['New member', 'Your standing: New member'], `${at}: "New member"`);
                await ev(`meStanding(null);`);
                assert.strictEqual(m.badges, null, `${at}: no badge for a plain user`);
                assert.strictEqual(m.wearText, 'Nothing yet · See items', `${at}: one quiet line`);
                assert.ok(m.busy === null && m.minFont >= 12 && m.scroll <= 0 && m.out.length === 0, `${at}: drawn, readable, inside`);
                if (width === 390) assert.ok(m.card.h <= 230, `${at}: shorter still (${m.card.h})`);
                if (process.env.OV_SHOTS) await shot(page, `${at.replace(' ', '-')}-none`, m.card);
                await page.close();

                // ── Items that do not load; a picture that breaks wears the drawing; the place kept while items load ──
                ({ page, ev, evp } = await open(width, theme));
                await ev(`window.__late = null; window.__api = {}; window.__api['/api/frame/wallet/api/v1/me/items'] = new Promise((ok) => { window.__late = ok; });`);
                await ev(`${draw({ ...MANY, avatar_url: `${base}/broken.png` }, `Object.assign(window.__api, { '/api/v1/follows/channel/': { followers: 3 }, '/api/frame/wallet/api/v1/people/': ${JSON.stringify(EQUIPPED)} })`, { following: 1 })}`);
                await wait(80);
                const before = await ev(MEASURE);
                assert.strictEqual(before.busy, 'true', `${at}: the items are said to be loading`);
                assert.strictEqual(before.numsText, '3 followers 1 following', `${at}: one and many`);
                await ev(`window.__late(${JSON.stringify(inventory(4))});`); await wait(80);
                const after = await ev(MEASURE);
                assert.deepStrictEqual([after.tiles.length, after.tiles.some((t) => t.more)], [4, false], `${at}: four items, no "+"`);
                assert.strictEqual(after.card.h, before.card.h, `${at}: the card keeps its height as the items arrive (${before.card.h} → ${after.card.h})`);
                assert.strictEqual(after.tabs.t, before.tabs.t, `${at}: nothing under it moves`);
                const broken = await faceDrawn(ev);
                assert.ok(broken.drawn && !broken.letter, `${at}: a picture that breaks wears the drawing, as in the bar`);
                await page.close();

                ({ page, ev, evp } = await open(width, theme));
                await ev(draw(MANY, `{ '/api/frame/wallet/api/v1/me/items': new Error('502') }`, {}));
                await wait(80);
                m = await ev(MEASURE);
                assert.strictEqual(m.wearText, 'Your items did not load · See items', `${at}: a failed read is said, never "Nothing yet"`);
                assert.strictEqual(m.numsText, null, `${at}: unknown counts are left out`);
                assert.strictEqual(m.money.h, 0, `${at}: no balances without an answer`);
                await page.close();
            }
        }
        {   // ── 360 px: status, Public page and Edit profile still share one row ──
            const { page, ev } = await open(360, 'dark');
            await ev(draw(MANY, manyApi, { following: 30, coins: { balance: 1240, vibes: 400, vibes_scale: 2 }, standing: STANDING }));
            await wait(80);
            const m = await ev(MEASURE);
            const tops = await ev(`return [...document.querySelectorAll('.me-status, .me-go .ovk-btn')].map((b) => Math.round(b.getBoundingClientRect().top));`);
            assert.strictEqual(new Set(tops).size, 1, `360: one row of buttons ${tops}`);
            assert.ok(m.scroll <= 0 && m.out.length === 0 && m.minFont >= 12 && m.card.h <= 260, `360: inside, readable, short (${m.card.h})`);
            await page.close();
        }
        {   // ── An anon: face, name and status; no counts, balances, items or buttons; no reads ──
            const { page, ev } = await open(390, 'dark');
            await ev(draw({ id: 'anon', username: 'anon_58', display_name: 'anon_58', is_anon: true, anon_number: 58, role: 'anon' }, '{}', {}) + ' myGo("");');
            await wait(60);
            const m = await ev(MEASURE);
            assert.deepStrictEqual([m.tiles.length, m.go.length, m.numsText, m.wear.h], [0, 0, null, 0], 'an anon has no items, buttons or counts');
            assert.deepStrictEqual(await ev('return window.__asked;'), [], 'and the card asks nothing');
            assert.ok(m.card.h <= 160, `an anon's card is short (${m.card.h})`);
            await page.close();
        }
        console.log('my-top-card-chrome: the bar\'s picture, counts, balances, six items worn first, kept place, 390 and 1280, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
