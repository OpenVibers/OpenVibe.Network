'use strict';
// openvibe.my's parts (ask 152 §3-§4, steps 4 to 7; public/js/my/core.js, frame.js, mfa.js, passkeys.js, security.js,
// my.html, my.css). In real Chrome at 390 and 1280 px, dark and light, with the page's own core.js, frame.js,
// security.js and consent.js reading a stand-in account API on the test server:
// - 5, the look: Sign-in and security's authenticator is a card like the others, one line of what it is for, folded
//   behind one button while there is nothing to do; open, its labels stand above full-width fields and its buttons are
//   the page's, one height; Cancel folds it. The passkeys card the same. A phone's session shows a smartphone, a
//   computer's the library's computer glyph, never the handset; "IP: ?" is never shown; every button of a row is 44 px.
// - 4, one place each: one bio field, the main address only in Email addresses, Signed-in apps and Apps you allowed
//   together in Connections › Apps with access, Blocked people its own row, Privacy and AI as parts no longer than
//   two phone screens;
// - 6, a row's second line says its part's state where the page knows it, else its plain words;
// - 7, a part's script and its reads come when the part first opens, once: Home asks for none of them.
// No text under 12 px, no sideways scroll, no script error. Skipped without Chrome.
//   node test/my-parts-chrome.test.js        (OV_SHOTS=<dir> keeps a picture of each part)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const html = read('public', 'my.html');
const core = read('public', 'js', 'my', 'core.js');
const profile = read('public', 'js', 'my', 'profile.js');

// ── The page itself: each thing in one place ──
const part = (id) => html.slice(html.indexOf(`id="sec-${id}"`), html.indexOf('<div class="section"', html.indexOf(`id="sec-${id}"`) + 10));
assert.ok(!html.includes('id="public-page-bio"') && (html.match(/\bid="pf-bio"/g) || []).length === 1, 'one bio field');
assert.ok(part('emails').includes('id="pf-email"') && !part('profile').includes('type="email"'), 'the main address stands in Email addresses only');
assert.ok(part('allowed').includes('id="apps-list"') && part('allowed').includes('id="consent-apps"') && /data-part="allowed"/.test(html.slice(html.indexOf('aria-label="Connections"'), html.indexOf('aria-label="Account"'))), 'Apps with access: one part in Connections');
assert.ok(!part('security').includes('id="apps-list"') && !part('data').includes('id="consent-apps"'), 'neither list stands anywhere else');
assert.ok(part('blocks').includes('id="blocks-card"') && html.includes('class="myf-row" href="#blocks" data-part="blocks"'), 'Blocked people has its own row');
assert.ok(part('ai').includes('id="ai-activity-card"') && part('ai').includes('id="memory-card"') && part('labels').includes('id="labels-card"') && part('export').includes('id="modules-card"'), 'Privacy and AI split into parts');
assert.ok(!/fa-mobile-screen/.test(part('security')), 'no handset in Sign-in and security');
for (const f of ['mfa.js', 'passkeys.js', 'emails.js', 'ai-training.js', 'labels.js']) assert.ok(!html.includes(`src="/js/my/${f}"`), `${f} is not loaded with the page`);
assert.ok(!html.includes('src="/js/passkeys.js"'), '/js/passkeys.js is not loaded with the page');
const firstReads = profile.slice(profile.indexOf('myPageReads = Promise.allSettled(['), profile.indexOf(']);', profile.indexOf('myPageReads = Promise.allSettled([')));
for (const later of ['loadConsent', 'loadLabelPrefs', 'loadNotifPrefs', 'loadQuietHours', 'loadLinked', 'loadSignInMethods', 'loadCodePlaces', 'renderExport', 'renderDeletion', 'loadThemeSubmissions']) {
    assert.ok(!firstReads.includes(`${later}(`), `${later} waits for its part`);
    assert.ok(core.includes(`'${later}'`), `${later} is read when its part opens`);
}

(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-parts-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    const day = '2026-12-30T09:30:00Z';
    // The account API (core.js's apiFetch reads this origin off openvibe.my); every read is written down.
    const API = {
        '/api/auth/mfa': { available: true, enabled: false, has_factor: false, recovery_codes_left: null, devices: [] },
        '/api/auth/passkeys': { available: true, keys: [{ id: 'k1', name: 'Work laptop', backed_up: true, last_used_at: Date.parse(day) }] },
        '/api/auth/sessions': { sessions: [
            { id: 1, device_name: 'iPhone · Safari', ip: null, last_used: day },
            { id: 2, device_name: 'Firefox on Linux', ip: '203.0.113.9', last_used: day },
            { id: 3, device_name: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36', ip: '', last_used: day },
        ] },
        '/api/auth/apps': { apps: [] },
        '/api/v1/me/consent/apps': { apps: [] },
        '/api/v1/me/blocks': { blocks: [
            { subject: 'usr_01JABCDEFGHJKMNPQRSTVWXYZ0', username: 'carol', blocked_at: day },
            { subject: 'usr_01JABCDEFGHJKMNPQRSTVWXYZ1', username: 'dave', blocked_at: day },
        ] },
        '/api/v1/me/emails': { emails: [{ id: 'e1', email: 'ann@example.com', verified: false, primary: true }] },
        '/api/v1/me/ai-training': { use_for_training: true, revision: 1, subject: 'usr_01JABCDEFGHJKMNPQRSTVWXY99' },
    };
    let asked = [];
    const FILES = new Set(['core.js', 'frame.js', 'security.js', 'consent.js', 'mfa.js', 'passkeys.js', 'emails.js', 'ai-training.js', 'labels.js']);
    const stubs = `localStorage.setItem('ov_token', 'tok'); localStorage.setItem('openvibe_active_account', '7');
        localStorage.setItem('openvibe_accounts', JSON.stringify([{ id: 7, username: 'ann', token: 'tok' }]));
        window.usernameInput = { label: (u) => u.username };`;
    // The header's account, as loadUser leaves it (core.js declares both).
    const after = `<script>myPageAccount = { active: '7', token: 'tok', userId: '7' }; currentUser = { id: 7, username: 'ann' };</script>`;
    const scripts = ['core.js', 'frame.js', 'security.js', 'consent.js'].map((f) => `<script src="/js/my/${f}"></script>`).join('') + after;
    const page0 = html.replace('<html', '<html data-ov-motion="off"').replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
        .replace('</body>', () => `<script src="/shared/ov-glyphs.js"></script><script>${stubs}</script>${scripts}</body>`);
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        if (u.pathname.startsWith('/api/')) {
            asked.push(u.pathname);
            const body = API[u.pathname];
            res.writeHead(body ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
            return res.end(JSON.stringify(body || { error: 'not here' }));
        }
        if (u.pathname.startsWith('/js/')) asked.push(u.pathname);
        const name = path.basename(u.pathname);
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, name)
            : u.pathname.startsWith('/js/my/') && FILES.has(name) ? path.join(root, 'public', 'js', 'my', name)
            : u.pathname === '/js/passkeys.js' ? path.join(root, 'public', 'js', 'passkeys.js')
            : /^\/css\/my(-frame)?\.css$/.test(u.pathname) ? path.join(root, 'public', u.pathname) : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': /\.css$/.test(file) ? 'text/css' : 'text/javascript' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-my-parts-'));
    const browser = await h.launch({ tmpDir: tmp });
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const LAZY = ['/js/passkeys.js', '/js/my/passkeys.js', '/js/my/mfa.js', '/js/my/emails.js', '/js/my/ai-training.js', '/js/my/labels.js'];
    const PART_READS = ['/api/auth/mfa', '/api/auth/passkeys', '/api/auth/sessions', '/api/auth/apps', '/api/v1/me/consent/apps', '/api/v1/me/consent', '/api/v1/me/blocks', '/api/v1/me/emails', '/api/v1/me/ai-training'];
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const at = `${width} ${theme}`;
                asked = [];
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
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `parts-${name}-${width}-${theme}.png`), Buffer.from(data, 'base64'));
                };
                // What every part must keep: 12 px text at least, nothing sideways, 44 px buttons, one height in a row.
                const LOOK = (sel) => `const root = document.querySelector(${JSON.stringify(sel)});
                    const vis = (el) => el.offsetParent !== null && el.getBoundingClientRect().height > 0;
                    const small = [...root.querySelectorAll('*')].filter((el) => vis(el) && [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(getComputedStyle(el).fontSize) < 12).map((el) => el.textContent.trim().slice(0, 30));
                    const buttons = [...root.querySelectorAll('button, a.btn')].filter(vis);
                    const low = buttons.filter((b) => b.getBoundingClientRect().height < 44).map((b) => b.textContent.trim().slice(0, 30));
                    const rows = [...root.querySelectorAll('.btn-row')].filter(vis).map((r) => [...new Set([...r.children].filter((b) => vis(b) && /^(BUTTON|A|LABEL)$/.test(b.tagName)).map((b) => Math.round(b.getBoundingClientRect().height)))]).filter((hs) => hs.length > 1);
                    return { small, low, rows, sideways: document.documentElement.scrollWidth - innerWidth, height: Math.round(root.getBoundingClientRect().height) };`;
                const look = async (sel, name) => {
                    const v = await ev(LOOK(sel));
                    assert.deepStrictEqual(v.small, [], `${at} ${name}: no text under 12 px`);
                    assert.deepStrictEqual(v.low, [], `${at} ${name}: every button is 44 px`);
                    assert.deepStrictEqual(v.rows, [], `${at} ${name}: the buttons of one row have one height`);
                    assert.ok(v.sideways <= 0, `${at} ${name}: no sideways scroll (${v.sideways})`);
                    return v;
                };

                // ── 7. Home asks for no part's script and no part's read ──
                assert.strictEqual(await ev('return document.body.dataset.myAt;'), 'home', `${at}: Home`);
                assert.deepStrictEqual(asked.filter((p) => LAZY.includes(p) || PART_READS.includes(p)), [], `${at}: Home reads nothing of the parts`);
                assert.strictEqual(await ev(`return typeof loadMfaSettings;`), 'undefined', `${at}: the authenticator's script is not there yet`);

                // ── 5. Sign-in and security ──
                await go('#security');
                await until(`const c = document.getElementById('mfa-settings'); return c && !c.hidden && c.querySelector('h3');`, 'the authenticator card');
                await until(`return document.querySelectorAll('#sessions-list .session-row').length === 3 && document.querySelector('#passkey-settings [data-keys] .sec-line');`, 'the sessions and the passkeys');
                for (const f of ['/js/passkeys.js', '/js/my/passkeys.js', '/js/my/mfa.js']) assert.strictEqual(asked.filter((p) => p === f).length, 1, `${at}: ${f} loads once, with its part`);
                for (const r of ['/api/auth/mfa', '/api/auth/passkeys', '/api/auth/sessions']) assert.strictEqual(asked.filter((p) => p === r).length, 1, `${at}: ${r} read once`);
                assert.deepStrictEqual(asked.filter((p) => ['/api/auth/apps', '/api/v1/me/blocks'].includes(p)), [], `${at}: Sign-in and security reads no other part's list`);
                let got = await ev(`const c = document.getElementById('mfa-settings'), pw = document.getElementById('password-form').closest('.card');
                    const cs = getComputedStyle(c), ps = getComputedStyle(pw);
                    return { card: [cs.backgroundColor, cs.borderTopWidth, cs.borderRadius, cs.paddingTop], like: [ps.backgroundColor, ps.borderTopWidth, ps.borderRadius, ps.paddingTop],
                        title: c.querySelector('h3').textContent.trim(), what: c.querySelectorAll('.sec-what').length, gap: Math.round(document.getElementById('passkey-settings').getBoundingClientRect().top - c.getBoundingClientRect().bottom),
                        fields: [...c.querySelectorAll('input')].filter((x) => x.offsetParent).length, button: [...c.querySelectorAll('button')].filter((x) => x.offsetParent).map((b) => b.textContent) };`);
                assert.deepStrictEqual(got.card, got.like, `${at}: the authenticator is a card like the others`);
                assert.deepStrictEqual([got.title, got.what], ['Authenticator', 1], `${at}: its name and one line of what it is for`);
                assert.ok(got.gap >= 12, `${at}: it does not stick to the next card (${got.gap} px)`);
                assert.deepStrictEqual([got.fields, got.button], [0, ['Set up an authenticator']], `${at}: folded while there is nothing to do`);
                await ev(`[...document.querySelectorAll('#mfa-settings button')].find((b) => b.textContent === 'Set up an authenticator').click();`);
                await wait(30);
                const FIELDS = (sel) => `const c = document.querySelector(${JSON.stringify(sel)}), inner = c.getBoundingClientRect().width - parseFloat(getComputedStyle(c).paddingLeft) - parseFloat(getComputedStyle(c).paddingRight);
                    return [...c.querySelectorAll('.form-field')].filter((f) => f.offsetParent).map((f) => { const l = f.querySelector('label').getBoundingClientRect(), i = f.querySelector('input').getBoundingClientRect();
                        return { above: l.bottom <= i.top + 1, full: i.width >= inner - 2, tall: i.height >= 40, named: f.querySelector('label').htmlFor === f.querySelector('input').id }; });`;
                got = await ev(FIELDS('#mfa-settings'));
                assert.ok(got.length === 2 && got.every((f) => f.above && f.full && f.tall && f.named), `${at}: labels above full-width fields ${JSON.stringify(got)}`);
                await look('#mfa-settings', 'authenticator, open');
                await shot('security-open');
                await ev(`document.querySelector('#mfa-settings [data-cancel]').click();`);
                assert.strictEqual(await ev(`return [...document.querySelectorAll('#mfa-settings input')].filter((x) => x.offsetParent).length;`), 0, `${at}: Cancel folds it again`);
                got = await ev(FIELDS('#passkey-settings'));
                assert.ok(got.length === 3 && got.every((f) => f.above && f.full && f.named), `${at}: the passkeys card the same ${JSON.stringify(got)}`);
                // The sessions: a smartphone for a phone, the computer glyph otherwise, and only what is known.
                got = await ev(`return [...document.querySelectorAll('#sessions-list .session-row')].map((r) => { const i = r.querySelector('.svc-icon i'), b = i.getBoundingClientRect();
                    return { phone: i.classList.contains('my-i-phone'), computer: i.getAttribute('data-ov-icon') === 'computer' && !!i.querySelector('svg'), seen: b.width > 4 && b.height > 8, meta: r.querySelector('.svc-user').textContent }; });`);
                assert.deepStrictEqual(got.map((s) => [s.phone, s.computer, s.seen]), [[true, false, true], [false, true, true], [true, false, true]], `${at}: a smartphone or a computer, by what the session says ${JSON.stringify(got)}`);
                assert.ok(got.every((s) => !/IP: \?|IP: ·|IP: $/.test(s.meta)) && got[1].meta.startsWith('IP: 203.0.113.9 · ') && !got[0].meta.includes('IP'), `${at}: no "IP: ?" ${JSON.stringify(got.map((s) => s.meta))}`);
                assert.strictEqual(await ev(`return document.querySelectorAll('#sec-security [class*="fa-mobile"], #qr-signin-card i:not(.my-i-phone)').length;`), 0, `${at}: no telephone handset`);
                const sec = await look('#sec-security', 'Sign-in and security');
                if (width === 390) assert.ok(sec.height <= 2 * 844, `${at}: Sign-in and security within two phone screens (${sec.height} px)`);
                await shot('security');

                // ── 4. Apps with access: both lists, one part, read when it opens ──
                await go('#allowed');
                assert.deepStrictEqual(await ev(`return [document.body.dataset.myAt, [...document.querySelectorAll('.settings > .section')].filter((s) => s.offsetParent).map((s) => s.id)];`), ['connections', ['sec-allowed']], `${at}: #allowed opens Connections › Apps with access`);
                await until(`return /No apps are signed in/.test(document.getElementById('apps-list').textContent) && /No app has asked you/.test(document.getElementById('consent-apps').textContent);`, 'both lists');
                await look('#sec-allowed', 'Apps with access');
                await shot('allowed');
                await go('#security'); await go('#allowed');
                for (const r of ['/api/auth/apps', '/api/v1/me/consent/apps']) assert.strictEqual(asked.filter((p) => p === r).length, 1, `${at}: ${r} read once, when the part first opened`);
                // A row that says where an app is turned off opens this part.
                await go('#consent-apps');
                assert.strictEqual(await ev(`return document.body.dataset.myAt + ':' + document.querySelector('.myf-row.active').dataset.part;`), 'connections:allowed', `${at}: #consent-apps is in Apps with access`);

                // ── 4 and 6. Blocked people: its own row, and the row says how many ──
                await go('#blocks');
                await until(`return document.querySelectorAll('#blocks-list .module-row').length === 2;`, 'the blocked people');
                assert.strictEqual(await ev(`return document.querySelector('.myf-row[data-part="blocks"] small').textContent;`), '2 blocked', `${at}: the row says how many`);
                await look('#sec-blocks', 'Blocked people');
                await shot('blocks');

                // ── 4 and 7. Email addresses: the main address here, the list read when the part opens ──
                await go('#emails');
                await until(`return /ann@example\\.com/.test(document.getElementById('account-emails-list').textContent);`, 'the addresses');
                assert.strictEqual(asked.filter((p) => p === '/js/my/emails.js').length, 1, `${at}: emails.js with its part`);
                assert.ok(await ev(`return !!document.getElementById('pf-email').offsetParent && document.getElementById('pf-email').closest('#sec-emails') !== null;`), `${at}: the main address is in Email addresses`);
                await look('#sec-emails', 'Email addresses');
                await shot('emails');

                // ── Privacy and AI: parts no longer than two phone screens ──
                for (const [hash, id] of [['#data', 'sec-data'], ['#ai', 'sec-ai'], ['#labels', 'sec-labels'], ['#content', 'sec-content'], ['#export', 'sec-export'], ['#standing', 'sec-standing']]) {
                    await go(hash);
                    await wait(60);
                    const v = await look(`#${id}`, hash);
                    if (width === 390) { assert.ok(v.height <= 2 * 844, `${at} ${hash}: within two phone screens (${v.height} px)`); console.log(`  390 ${hash}: ${v.height} px`); }
                    await shot(id.slice(4));
                }
                assert.strictEqual(asked.filter((p) => p === '/js/my/ai-training.js').length, 1, `${at}: ai-training.js with Privacy`);
                assert.strictEqual(asked.filter((p) => p === '/js/my/labels.js').length, 1, `${at}: labels.js with What you see`);

                // ── 6. Row lines from the account's own answer; unknown keeps the plain words ──
                got = await ev(`myRowStates({ id: 7, username: 'Ann', profile_public: 1, email: 'ann@example.com', email_verified: 0, adult_confirmed_at: null });
                    const line = (p) => document.querySelector('.myf-row[data-part="' + p + '"] small').textContent;
                    const before = line('data');
                    myRowState('machines', '3 paired, 2 online'); const m = line('machines'); myRowState('machines', '');
                    return { profile: line('profile'), emails: line('emails'), content: line('content'), data: before, machines: m, plain: line('machines') };`);
                // Privacy's line is the side the AI training switch read when the part opened (the answer above sent no field for it).
                assert.deepStrictEqual(got, { profile: 'Public at @ann', emails: 'ann@… · not verified', content: 'Off', data: 'AI training of your posts: on', machines: '3 paired, 2 online', plain: 'Paired computers, their jobs' }, `${at}: the rows' lines ${JSON.stringify(got)}`);
                assert.deepStrictEqual(page.state.errors.filter((e) => e.source === 'exception'), [], `${at}: no script errors`);
                await page.close();
            }
        }
        console.log('my-parts-chrome: Security, Apps with access, Blocked people, Email addresses, Privacy and AI at 390 and 1280, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
