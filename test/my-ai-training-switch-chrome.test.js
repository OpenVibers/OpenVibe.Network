'use strict';
// The "Use my public posts for AI training" switch in /my (public/js/my/ai-training.js): it shows only a side the
// server confirmed (no side before the first answer, so a person who turned it off is never shown on); every save names
// the account the page showed and the revision it saw; a refused late "on" reads the switch again; a save for an account
// another tab switched to locks the card; a save whose outcome is unknown is read back before it shows a side.
// The first part runs the real script against a fake apiFetch; the second draws the card in Chrome at 390 and 1280 px,
// dark and light: no sideways scroll, the row and Try again at least 44 px tall, the terms link inside the card.
//   node test/my-ai-training-switch-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'ai-training.js'), 'utf8');
const card = html.match(/<div class="card" id="ai-training-card">[\s\S]*?<p id="ai-training-status" role="status"><\/p>\s*<\/div>\s*<\/div>/);
assert.ok(card, 'the card is in my.html');
assert.ok(!/id="ai-training-use"[^>]*\bchecked\b/.test(card[0]), 'the HTML claims no side before the server answers');
assert.ok(html.indexOf('id="ai-training-card"') > html.indexOf('id="sec-data"') && html.indexOf('id="ai-training-card"') < html.indexOf('id="consent-card"'), 'in AI & Data, before the consent purposes');

const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0AAAA';
const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0BBBB';
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r)); };

function mount() {
    const { window: win, document } = parseHTML(`<!doctype html><html><body>${card[0]}</body></html>`);
    const calls = [];
    const apiFetch = (p, opts = {}) => new Promise((resolve, reject) => calls.push({ path: p, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, resolve, reject }));
    vm.runInNewContext(script, { document, apiFetch, JSON, Number, console });
    const input = document.getElementById('ai-training-use');
    const status = document.getElementById('ai-training-status');
    const view = () => ({ state: input.dataset.state, checked: !!input.checked, disabled: !!input.disabled, text: status.textContent.replace(/\s*Try again$/, '').trim(), retry: !!status.querySelector('button') });
    const toggle = () => { input.checked = !input.checked; input.dispatchEvent(new win.Event('change')); };
    const retry = () => status.querySelector('button').dispatchEvent(new win.Event('click'));
    const next = () => { assert.ok(calls.length, 'a request is waiting'); return calls.shift(); };
    const fail = (c, status, code) => c.reject(Object.assign(new Error('failed'), status ? { status, code } : { network: true }));
    return { view, toggle, retry, next, fail, calls };
}
const unknown = (text, retry = false) => ({ state: 'unknown', checked: false, disabled: true, text, retry });
const known = (on, text = '') => ({ state: on ? 'on' : 'off', checked: on, disabled: false, text, retry: false });
const answer = (use, revision, subject = ANN) => ({ subject, use_for_training: use, revision });

const logic = (async () => {
    // Cold: no side until the read answers; then on (the default) or off.
    let m = mount();
    assert.deepStrictEqual(m.view(), unknown(''));
    let c = m.next();
    assert.deepStrictEqual([c.method, c.path], ['GET', '/api/v1/me/ai-training']);
    m.fail(c); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not load this setting.', true), 'a failed read claims no side');
    m.toggle(); await flush();
    assert.strictEqual(m.calls.length, 0, 'an unknown switch saves nothing');
    m.retry(); await flush();
    m.next().resolve(answer(true, 0)); await flush();
    assert.deepStrictEqual(m.view(), known(true), 'on by default');

    // Off: names the account and the revision; settled by its own answer.
    m.toggle(); await flush();
    c = m.next();
    assert.deepStrictEqual([c.method, c.body], ['PUT', { use_for_training: false, expect_subject: ANN, if_revision: 0 }]);
    c.resolve({ changed: true, ...answer(false, 1) }); await flush();
    assert.deepStrictEqual(m.view(), known(false, 'Saved.'));

    // A late "on": refused, read again, the page says so.
    m.toggle(); await flush();
    c = m.next();
    assert.deepStrictEqual(c.body, { use_for_training: true, expect_subject: ANN, if_revision: 1 });
    m.fail(c, 409, 'ai_training.stale'); await flush();
    m.next().resolve(answer(false, 3)); await flush();
    assert.deepStrictEqual(m.view(), known(false, 'This was changed in another tab or on another device. Check it and try again.'));
    m.toggle(); await flush();
    c = m.next();
    assert.deepStrictEqual(c.body, { use_for_training: true, expect_subject: ANN, if_revision: 3 }, 'the next save names the revision read back');
    c.resolve({ changed: true, ...answer(true, 4) }); await flush();
    assert.deepStrictEqual(m.view(), known(true, 'Saved.'));
    // An "off" whose answer is lost: read back. The old side for now is not settled; Try again sends the same save.
    m.toggle(); await flush();
    m.fail(m.next(), 502); await flush();
    assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…'));
    m.next().resolve(answer(true, 4)); await flush();
    assert.deepStrictEqual(m.view(), unknown('Not saved yet.', true));
    m.toggle(); await flush();
    assert.strictEqual(m.calls.length, 0, 'not clickable meanwhile');
    m.retry(); await flush();
    c = m.next();
    assert.deepStrictEqual([c.method, c.body], ['PUT', { use_for_training: false, expect_subject: ANN, if_revision: 4 }]);
    c.resolve({ changed: true, ...answer(false, 5) }); await flush();
    assert.deepStrictEqual(m.view(), known(false, 'Saved.'));

    // Another tab switched accounts: the server refuses the save, the card locks and saves nothing more.
    m.toggle(); await flush();
    m.fail(m.next(), 409, 'ai_training.account_changed'); await flush();
    assert.deepStrictEqual(m.view(), unknown('You switched accounts in another tab. Reload this page to change this.'));
    m.toggle(); await flush();
    assert.strictEqual(m.calls.length, 0, 'locked');
    // A read back that answers for another account locks it too, never painting their side.
    m = mount();
    m.next().resolve(answer(true, 0)); await flush();
    m.toggle(); await flush();
    m.fail(m.next()); await flush();
    m.next().resolve(answer(false, 7, BOB)); await flush();
    assert.deepStrictEqual(m.view(), unknown('You switched accounts in another tab. Reload this page to change this.'));
    // A guest.
    m = mount();
    m.fail(m.next(), 403); await flush();
    assert.deepStrictEqual(m.view(), unknown('Sign in with an account to choose this.'));
    console.log('my-ai-training-switch: cold, failed, late, lost and switched-account saves');
})();

const drawn = logic.then(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-ai-training-switch-chrome: drawing skipped (no Chrome; set CHROME_BIN)'); return; }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
    const paper = require('openvibe-shared/builtin-themes').BUILTIN_THEMES.find((t) => t.slug === 'paper');
    const page0 = html.replace('<html', '<html data-ov-motion="off"')
        .replace('</head>', '<link rel="stylesheet" href="/shared/kit.css"><link rel="stylesheet" href="/shared/ov-forms.css"></head>')
        .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '');
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (u.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page0); }
        const file = u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css') : null;
        if (file && fs.existsSync(file)) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(file)); }
        res.writeHead(404); res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-ai-training-switch-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        for (const width of [390, 1280]) {
            for (const theme of ['dark', 'light']) {
                const page = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                await page.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                await page.evaluate(`(() => {
                    document.querySelectorAll('.section').forEach((s) => s.classList.remove('active'));
                    document.getElementById('sec-data').classList.add('active');
                    ${theme === 'light' ? `const v = ${JSON.stringify(paper.variables)}; for (const k in v) document.documentElement.style.setProperty(k, v[k]); document.documentElement.setAttribute('data-theme', 'paper');` : ''}
                    window.apiFetch = () => Promise.reject(Object.assign(new Error('down'), { network: true }));
                    (0, eval)(${JSON.stringify(script)});
                    document.getElementById('ai-training-card').scrollIntoView();
                    return new Promise((r) => setTimeout(r, 50));
                })()`);
                const got = JSON.parse(await page.evaluate(`JSON.stringify((() => {
                    const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right), Math.round(r.height)]; };
                    const cardEl = document.getElementById('ai-training-card'), row = cardEl.querySelector('.ovk-set-row'), link = cardEl.querySelector('a[href="/terms"]');
                    const again = document.querySelector('#ai-training-status button');
                    const text = getComputedStyle(cardEl.querySelector('.ovk-set-text')).color, bg = getComputedStyle(cardEl).backgroundColor;
                    return { scroll: document.documentElement.scrollWidth - innerWidth, card: box(cardEl), row: box(row), link: box(link), again: again && box(again), text, bg,
                        state: document.getElementById('ai-training-use').dataset.state, status: document.getElementById('ai-training-status').textContent };
                })())`));
                const at = `${width} ${theme}`;
                assert.ok(got.scroll <= 0, `${at}: no sideways scroll (${got.scroll})`);
                assert.ok(got.card[0] >= 0 && got.card[1] <= width, `${at}: the card fits ${JSON.stringify(got.card)}`);
                assert.ok(got.row[2] >= 44, `${at}: the switch row is a full-size target`);
                assert.ok(got.link[1] <= got.card[1], `${at}: the terms link stays in the card`);
                assert.ok(got.again && got.again[2] >= 44, `${at}: Try again is a full-size target`);
                assert.notStrictEqual(got.text, got.bg, `${at}: the words are drawn in theme colours`);
                assert.deepStrictEqual([got.state, got.status], ['unknown', 'Could not load this setting. Try again']);
                if (process.env.OV_SHOTS) {
                    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `ai-training-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
                await page.close();
            }
        }
        console.log('my-ai-training-switch-chrome: drawn at 390 and 1280, dark and light');
    } finally { await browser.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

drawn.then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
