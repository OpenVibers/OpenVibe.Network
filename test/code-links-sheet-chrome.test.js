'use strict';
// Linked Services in /my (public/js/my/code-links.js) in real Chrome, at 390 and 1280 px, dark and light: the places
// linked with a code sit under Connected accounts after the sign-in apps; one search field covers them all, sign-in
// places first; Link opens a sheet of three steps (Profile, Copy, Check), one in view, done by keyboard alone; each way
// Check can fail has its own plain words; the OpenVibe sites list no longer draws a `proof: 'code'` entry. No sideways
// scroll, 44 px targets on touch, theme colours only. Skipped (exit 0) without Chrome.
//   node test/code-links-sheet-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const codeLinks = require('../server/identity/code-links');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'code-links.js'), 'utf8');
const security = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'security.js'), 'utf8');
// The places as GET /api/v1/me/code-links sends them (server/identity/code-links.js router).
const places = codeLinks.PLACES.map((p) => ({ id: p.id, name: p.name, host: p.anyHost || (p.hosts || [])[0] || null, site: !!p.site, mark: p.mark }));

(async () => {
    assert.ok(html.indexOf('id="ls-search"') < html.indexOf('id="ls-signin"') && html.indexOf('id="ls-signin"') < html.indexOf('id="code-places-list"'), 'the search, then the sign-in apps, then the code places');
    assert.ok(/<script src="\/js\/my\/code-links\.js" defer><\/script>/.test(html), 'the page loads the script');
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('code-links-sheet-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '');
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css') : null;
        if (file && /\.css$/.test(file) && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-code-links-sheet-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                const page = await h.openPage(browser, await browser.newContext(), { width, height: 860 });
                if (width === 390) await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
                await page.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                const ev = async (js) => { const v = await page.evaluate(`JSON.stringify((() => { ${js} })())`); return v === undefined ? undefined : JSON.parse(v); };
                const key = async (k) => {
                    const vk = { Enter: 13, Tab: 9, Escape: 27 }[k];
                    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k, windowsVirtualKeyCode: vk, ...(k === 'Enter' ? { text: '\r' } : {}) });
                    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k, windowsVirtualKeyCode: vk });
                    await wait(40);
                };
                const type = async (id, text) => { await ev(`const i = document.getElementById('${id}'); i.focus(); i.value = ''; i.dispatchEvent(new Event('input'));`); await page.send('Input.insertText', { text }); await wait(30); };
                const reply = (r) => ev(`window.__replies.push(${JSON.stringify(r)});`);
                await page.evaluate(`(() => {
                    document.querySelectorAll('.section').forEach((s) => s.classList.remove('active'));
                    document.getElementById('sec-linked').classList.add('active');
                    ${theme === 'light' ? `const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]); document.documentElement.setAttribute('data-theme', 'paper');` : ''}
                    window.esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
                    window.__toasts = []; window.toast = (m, t) => window.__toasts.push([m, t]);
                    window.isAnonSession = () => false;
                    window.currentUser = { id: 7 };
                    window.__calls = []; window.__replies = [];
                    window.__list = { places: ${JSON.stringify(places)}, links: [] };
                    window.__card = { user: { linked_services: [{ service: 'live', service_username: 'ann' }, { service: 'code:gitlab', service_username: 'ann', proof: 'code', url: 'https://gitlab.com/ann' }] } };
                    window.apiFetch = (p, o = {}) => {
                        window.__calls.push({ path: p, method: o.method || 'GET', body: o.body ? JSON.parse(o.body) : null });
                        if (p === '/api/v1/me/code-links' && !o.method) return Promise.resolve(JSON.parse(JSON.stringify(window.__list)));
                        if (p.endsWith('/card')) return Promise.resolve(window.__card);
                        const r = window.__replies.shift();
                        if (!r) return Promise.reject(Object.assign(new Error('offline'), { network: true }));
                        return r.fail ? Promise.reject(Object.assign(new Error(r.fail.reason || 'x'), { status: r.fail.status, data: { reason: r.fail.reason } })) : Promise.resolve(r.ok);
                    };
                    // The sign-in apps and one connected account, as security.js draws them.
                    const row = (id, name) => '<div class="linked-item signin-method" data-provider="' + id + '"><span class="svc-icon"></span><div class="svc-text"><div class="svc-name">' + name + '</div><div class="svc-user">not linked</div></div><button class="btn" type="button">Link ' + name + '</button></div>';
                    document.getElementById('sign-in-methods').innerHTML = row('google', 'Google') + row('github', 'GitHub');
                    document.getElementById('connected-accounts-list').innerHTML = row('tiktok', 'TikTok');
                    document.getElementById('connected-accounts').dataset.apps = '1';
                    // As the page runs them: a classic script each (a strict eval would keep its functions to itself).
                    for (const src of [${JSON.stringify(script)}, ${JSON.stringify(security.slice(security.indexOf('// Linked services\nasync function loadLinked'), security.indexOf('// ── History across the network')))}]) {
                        const el = document.createElement('script'); el.textContent = src; document.body.append(el);
                    }
                    loadLinked();
                    return loadCodePlaces();
                })()`);
                await wait(60);

                // ── The list: code places after the sign-in ones, inside the screen ──
                let got = await ev(`const rows = [...document.querySelectorAll('#sec-linked .signin-method')].filter((r) => !r.hidden);
                    const b = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.height), Math.round(r.top)]; };
                    return { names: rows.map((r) => r.querySelector('.svc-name').textContent), buttons: [...document.querySelectorAll('.code-place .btn')].map(b),
                        search: b(document.getElementById('ls-search')), scroll: document.documentElement.scrollWidth - innerWidth, coarse: matchMedia('(pointer:coarse)').matches,
                        sites: document.getElementById('linked-list').textContent, connected: !document.getElementById('connected-accounts').hidden };`);
                assert.deepStrictEqual(got.names, ['Google', 'GitHub', 'TikTok', ...places.map((p) => p.name)], `${at}: sign-in places first, then the code places`);
                assert.ok(got.connected, `${at}: Connected accounts shows`);
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll (${got.scroll})`);
                for (const bx of [...got.buttons, got.search]) assert.ok(bx[0] >= 0 && bx[1] <= width, `${at}: inside the screen ${JSON.stringify(bx)}`);
                if (width === 390) {
                    assert.ok(got.coarse, 'touch emulated');
                    for (const bx of [...got.buttons, got.search]) assert.ok(bx[2] >= 44, `${at}: a 44 px target on touch ${JSON.stringify(bx)}`);
                }
                assert.ok(!/code:gitlab|gitlab/i.test(got.sites) && /Live/.test(got.sites), `${at}: the OpenVibe sites list draws no code link (${got.sites.slice(0, 80)})`);

                // ── One search field over every place ──
                await type('ls-search', 'git');
                got = await ev(`return { names: [...document.querySelectorAll('#sec-linked .signin-method')].filter((r) => !r.hidden && r.offsetParent).map((r) => r.querySelector('.svc-name').textContent), none: !document.getElementById('ls-none').hidden };`);
                assert.deepStrictEqual(got, { names: ['GitHub', 'GitLab', 'Codeberg, Forgejo or Gitea'], none: false }, `${at}: "git" finds the sign-in GitHub first`);
                await type('ls-search', 'fedi');
                got = await ev(`return { names: [...document.querySelectorAll('#sec-linked .signin-method')].filter((r) => r.offsetParent).map((r) => r.querySelector('.svc-name').textContent), signin: getComputedStyle(document.getElementById('ls-signin')).display };`);
                assert.deepStrictEqual(got, { names: ['Mastodon', 'Lemmy', 'PeerTube'], signin: 'none' }, `${at}: a group with nothing left hides`);
                await type('ls-search', 'myspace');
                got = await ev(`const n = document.getElementById('ls-none'); return [!n.hidden, n.textContent];`);
                assert.deepStrictEqual(got, [true, 'No place by that name.'], `${at}: says when nothing matches`);
                await type('ls-search', 'mast');

                // ── The sheet, by keyboard: Link → 1 Profile → 2 Copy → 3 Check ──
                await ev(`document.querySelector('.code-place[data-place="mastodon"] .btn').focus();`);
                await key('Enter');
                got = await ev(`const s = document.getElementById('cl-sheet'); return { open: s.open, title: document.getElementById('cl-title').textContent, focus: document.activeElement.id,
                    step: document.querySelector('.cl-steps [aria-current="step"]').dataset.step, label: document.getElementById('cl-profile-label').textContent };`);
                assert.deepStrictEqual(got, { open: true, title: 'Link Mastodon', focus: 'cl-profile', step: '1', label: 'Your Mastodon handle' }, `${at}: the sheet opens on step 1`);
                await reply({ fail: { status: 400, reason: 'bad_profile' } });
                await type('cl-profile', 'alice');
                await key('Enter');
                got = await ev(`return [document.getElementById('cl-msg').textContent, document.querySelector('.cl-steps [aria-current="step"]').dataset.step];`);
                assert.deepStrictEqual(got, ['That does not look like a Mastodon profile. Like @alice@mastodon.social.', '1'], `${at}: a wrong profile, in plain words`);
                await reply({ ok: { code: 'openvibe-7Q4K-M2XR', expires_at: '2027-01-01T12:30:00Z', profile: 'https://mastodon.social/@alice' } });
                await type('cl-profile', '@alice@mastodon.social');
                await key('Enter');
                got = await ev(`const s = document.getElementById('cl-sheet'), r = s.getBoundingClientRect();
                    const vis = [...s.querySelectorAll('.btn, .qr-close, input')].filter((b) => b.offsetParent).map((b) => Math.round(b.getBoundingClientRect().height));
                    const cs = getComputedStyle(s);
                    return { focus: document.activeElement.id, step: document.querySelector('.cl-steps [aria-current="step"]').dataset.step, code: document.getElementById('cl-code').textContent,
                        where: document.getElementById('cl-where').textContent, open: document.getElementById('cl-open').href, msg: document.getElementById('cl-msg').hidden,
                        box: [Math.round(r.left), Math.round(r.right), Math.round(r.bottom), innerHeight], overflow: s.scrollWidth - s.clientWidth, heights: vis,
                        colors: [cs.color, cs.backgroundColor], panels: [1, 2, 3].map((i) => !document.getElementById('cl-panel-' + i).hidden) };`);
                const sent = await ev(`return window.__calls.filter((c) => c.method === 'POST').pop();`);
                assert.deepStrictEqual(sent, { path: '/api/v1/me/code-links/mastodon/code', method: 'POST', body: { profile: '@alice@mastodon.social' } });
                assert.deepStrictEqual([got.focus, got.step, got.code, got.open, got.msg, got.panels], ['cl-copy', '2', 'openvibe-7Q4K-M2XR', 'https://mastodon.social/@alice', true, [false, true, false]], `${at}: step 2 shows the code, one step in view`);
                assert.strictEqual(got.where, 'Put this code in your bio or one of your profile fields, and save.');
                assert.ok(got.box[0] >= 0 && got.box[1] <= width, `${at}: the sheet fits ${JSON.stringify(got.box)}`);
                if (width === 390) assert.ok(Math.abs(got.box[2] - got.box[3]) <= 1, `${at}: on a phone it sits at the bottom ${JSON.stringify(got.box)}`);
                assert.ok(got.overflow <= 0, `${at}: nothing wider than the sheet`);
                for (const ht of got.heights) assert.ok(ht >= 44, `${at}: every target 44 px (${got.heights})`);
                assert.notStrictEqual(got.colors[0], got.colors[1], `${at}: theme colours`);
                await key('Enter');
                got = await ev(`return [document.getElementById('cl-copy').textContent, document.getElementById('cl-msg').textContent];`);
                assert.ok(got[0] === 'Copied' || /The code is selected/.test(got[1]), `${at}: Copy copies, or says how (${got})`);
                await key('Tab'); await key('Tab');
                assert.strictEqual(await ev('return document.activeElement.textContent;'), 'Next');
                await key('Enter');
                assert.deepStrictEqual(await ev(`return [document.activeElement.id, document.querySelector('.cl-steps [aria-current="step"]').dataset.step, document.querySelectorAll('.cl-steps .is-done').length];`), ['cl-check', '3', 2], `${at}: step 3`);
                await reply({ fail: { status: 409, reason: 'code_missing' } });
                await key('Enter');
                assert.deepStrictEqual(await ev(`return [document.getElementById('cl-msg').textContent, document.querySelector('.cl-steps [aria-current="step"]').dataset.step];`),
                    ['The code is not on it yet. Save your profile there, wait a moment and press Check again.', '3'], `${at}: not there yet`);
                await reply({ fail: { status: 409, reason: 'linked_elsewhere' } });
                await key('Enter');
                assert.deepStrictEqual(await ev(`return [document.getElementById('cl-msg').textContent, document.activeElement.id];`),
                    ['That profile is linked to another OpenVibe account. Unlink it there first.', 'cl-profile'], `${at}: linked to someone else: back to the profile`);
                await reply({ ok: { code: 'openvibe-9ABC-DEFG', expires_at: '2027-01-01T12:40:00Z', profile: 'https://mastodon.social/@alice' } });
                await key('Enter');
                await key('Tab'); await key('Tab'); await key('Enter');
                await ev(`window.__list.links = [{ place: 'mastodon', name: 'alice', url: 'https://mastodon.social/@alice', lapsed: null, proof: 'code' }];`);
                await reply({ ok: { linked: { place: 'mastodon', name: 'alice' } } });
                await key('Enter');
                await wait(60);
                got = await ev(`return { open: document.getElementById('cl-sheet').open, toast: window.__toasts.pop(), row: document.querySelector('.code-place[data-place="mastodon"] .svc-user').textContent,
                    act: document.querySelector('.code-place[data-place="mastodon"] .btn').textContent, body: window.__calls.filter((c) => c.method === 'POST').pop().body };`);
                assert.deepStrictEqual(got, { open: false, toast: ['Linked. It shows on your profile with “Checked”. You can take the code off Mastodon now.', 'success'], row: '@alice · checked', act: 'Unlink', body: { profile: '@alice@mastodon.social' } }, `${at}: linked`);

                // ── Escape closes it; a lapsed link says so and offers Check again ──
                await ev(`window.__list.links.push({ place: 'gitlab', name: 'ann', url: 'https://gitlab.com/ann', lapsed: 'changed', proof: 'code' }); return loadCodePlaces();`);
                await type('ls-search', 'gitlab');
                await wait(30);
                assert.strictEqual(await ev(`return document.querySelector('.code-place[data-place="gitlab"] .svc-user').textContent;`), '@ann · that name is someone else’s now, check again · hidden from others');
                await ev(`document.querySelector('.code-place[data-place="gitlab"] .btn').focus();`);
                await key('Enter');
                assert.deepStrictEqual(await ev(`return [document.getElementById('cl-sheet').open, document.getElementById('cl-title').textContent, document.getElementById('cl-profile').value];`), [true, 'Check GitLab again', 'https://gitlab.com/ann']);
                await key('Escape');
                assert.strictEqual(await ev(`return document.getElementById('cl-sheet').open;`), false, `${at}: Escape closes the sheet`);
                got = await ev(`const s = document.documentElement.scrollWidth - innerWidth, b = document.querySelector('.code-place.is-lapsed').getBoundingClientRect(); return [s, Math.round(b.right)];`);
                assert.ok(got[0] <= 0 && got[1] <= width, `${at}: a lapsed row fits (${got})`);

                // Every reason the server gives has its own words.
                const words = await ev(`const p = { id: 'website', name: 'Your own website', site: true };
                    return ['bad_profile', 'no_code', 'not_found', 'code_missing', 'linked_elsewhere', 'refused', 'unreachable', 'not_allowed', 'anon'].map((r) => clWhy({ status: 409, data: { reason: r } }, p).text)
                        .concat(clWhy({ status: 429, data: {} }, p).text, clWhy({ network: true }, p).text);`);
                assert.strictEqual(new Set(words).size, words.length, `${at}: each failure its own words`);
                assert.ok(words.every((w) => !/undefined|null|_/.test(w)), `${at}: plain words only (${words.find((w) => /undefined|null|_/.test(w))})`);
                if (process.env.OV_SHOTS) {
                    await ev(`clOpen('website');`);
                    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `code-links-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();
            }
        }
        console.log('code-links-sheet-chrome: one list and one search, the three-step sheet by keyboard, at 390 and 1280, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
