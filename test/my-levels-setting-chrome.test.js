'use strict';
// The Levels leaderboard switch in /my shows only a side the server confirmed (review of #1625 on 6e664302).
//   cold-error-and-save-outcomes: before the first read answers and after a read that failed, the switch has no side
//   (it was "on" from the HTML's checked attribute, so a failed read claimed the person was on the board); a save whose
//   outcome is unknown (dropped connection, 5xx) is read back before the switch shows a side (it used to flip back, which
//   is wrong when the change landed); a refusal (4xx) returns to the confirmed side; Try again reads the setting back.
//   Review of #1625 on e72f79dd: an empty confirmation (a 2xx without a boolean leaderboard) showed the side asked
//   for, and a read back of the old side after an uncertain save showed that side as settled; both stay unknown now,
//   until the PUT's own answer or a read back names the side asked for (Try again sends the same save once more).
//   The first part runs the real block of public/js/my/profile.js against a fake apiFetch; the second draws the
//   unknown state in Chrome (no side, not clickable, Try again in reach).
//   node test/my-levels-setting-chrome.test.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'my.html'), 'utf8');
const profileJs = fs.readFileSync(path.join(root, 'public', 'js', 'my', 'profile.js'), 'utf8');
const start = profileJs.indexOf('// Network owns this choice.');
assert.ok(start >= 0, 'the Levels switch block is in profile.js');
const block = profileJs.slice(start, profileJs.indexOf('\n})();', start) + '\n})();'.length);

// The switch row as the page ships it.
const row = html.match(/<label class="ovk-set-row ovk-set-switch">\s*<input[^>]*id="levels-board"[\s\S]*?<p id="levels-setting-status"[^>]*><\/p>/);
assert.ok(row, 'the switch row and its status line are in my.html');
assert.ok(!/id="levels-board"[^>]*\bchecked\b/.test(row[0]), 'the HTML does not claim a side before the server answers');

const flush = () => new Promise((r) => setImmediate(r));

function mount() {
    const { window: win, document } = parseHTML(`<!doctype html><html><body><div class="form-field">${row[0]}</div></body></html>`);
    const calls = [];
    const apiFetch = (p, opts = {}) => new Promise((resolve, reject) => calls.push({ path: p, method: opts.method || 'GET', body: opts.body, resolve, reject }));
    vm.runInNewContext(block, { document, apiFetch, JSON, console });
    const input = document.getElementById('levels-board');
    const status = document.getElementById('levels-setting-status');
    const view = () => ({
        state: input.dataset.state, checked: !!input.checked, disabled: !!input.disabled,
        text: status.textContent.replace(/\s*Try again$/, '').trim(), retry: !!status.querySelector('button'),
    });
    const toggle = () => { input.checked = !input.checked; input.dispatchEvent(new win.Event('change')); };
    const retry = () => status.querySelector('button').dispatchEvent(new win.Event('click'));
    const next = () => { assert.ok(calls.length, 'a request is waiting'); return calls.shift(); };
    const fail = (c, status) => c.reject(Object.assign(new Error('failed'), status ? { status } : { network: true }));
    return { view, toggle, retry, next, fail, calls };
}

const unknown = (text, retry) => ({ state: 'unknown', checked: false, disabled: true, text, retry });
const known = (on, text = '') => ({ state: on ? 'on' : 'off', checked: on, disabled: false, text, retry: false });
const SAVED = 'Saved. The leaderboards and your rank can take up to 30 seconds to catch up.';

const logic = (async () => {
    // Cold: no side until the read answers; a failed read stays unknown with Try again, which reads again.
    let m = mount();
    assert.deepStrictEqual(m.view(), unknown('', false), 'before the first read answers');
    let c = m.next();
    assert.deepStrictEqual([c.method, c.path], ['GET', '/api/v1/me/levels']);
    m.fail(c); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not load this setting.', true), 'a failed first read');
    m.toggle(); await flush();
    assert.strictEqual(m.calls.length, 0, 'an unknown switch saves nothing');
    assert.deepStrictEqual(m.view(), unknown('Could not load this setting.', true));
    m.retry(); await flush();
    assert.deepStrictEqual(m.view(), unknown('', false), 'Try again reads again');
    m.fail(m.next(), 503); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not load this setting.', true), 'a 5xx read is not an answer');
    m.retry(); await flush();
    m.next().resolve({}); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not load this setting.', true), 'an answer without the setting is not one');
    m.retry(); await flush();
    m.next().resolve({ leaderboard: false }); await flush();
    assert.deepStrictEqual(m.view(), known(false), 'the confirmed side once read');

    // An ordinary save, then a refusal: the refusal is an answer, back to the confirmed side.
    m.toggle(); await flush();
    assert.deepStrictEqual(m.view(), { state: 'off', checked: true, disabled: true, text: 'Saving…', retry: false });
    c = m.next();
    assert.deepStrictEqual([c.method, c.body], ['PUT', '{"leaderboard":true}']);
    c.resolve({ leaderboard: true }); await flush();
    assert.deepStrictEqual(m.view(), known(true, SAVED));
    m.toggle(); await flush();
    m.fail(m.next(), 403); await flush();
    assert.deepStrictEqual(m.view(), known(true, 'Could not save. Try again.'), 'a refusal leaves it on');
    assert.strictEqual(m.calls.length, 0, 'a refusal needs no read back');

    // A save whose outcome is unknown and that landed: read back, shown as saved.
    m.toggle(); await flush();
    m.fail(m.next()); await flush();
    assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…', false), 'a dropped save claims no side');
    c = m.next();
    assert.deepStrictEqual([c.method, c.path], ['GET', '/api/v1/me/levels']);
    c.resolve({ leaderboard: false }); await flush();
    assert.deepStrictEqual(m.view(), known(false, SAVED), 'it landed: off, not flipped back on');

    // A 5xx save whose read back fails: unknown with Try again until a read answers; this one had not landed.
    m.toggle(); await flush();
    m.fail(m.next(), 502); await flush();
    assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…', false));
    m.fail(m.next()); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not confirm it saved.', true), 'unknown until confirmed');
    m.retry(); await flush();
    assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…', false));
    m.next().resolve({ leaderboard: false }); await flush();
    // The old side for now, but the 502 save may still land: not a settlement (review of #1625 on e72f79dd).
    assert.deepStrictEqual(m.view(), unknown('Not saved yet.', true), 'a read back of the old side settles nothing');
    m.toggle(); await flush();
    assert.strictEqual(m.calls.length, 0, 'still not clickable');
    m.retry(); await flush();
    assert.deepStrictEqual(m.view(), unknown('Saving…', false), 'Try again sends the same save once more');
    c = m.next();
    assert.deepStrictEqual([c.method, c.body], ['PUT', '{"leaderboard":true}']);
    c.resolve({ leaderboard: true }); await flush();
    assert.deepStrictEqual(m.view(), known(true, SAVED), 'settled by the answer to the same save');
    assert.strictEqual(m.calls.length, 0);

    // An empty confirmation: a 2xx that does not name the setting (a proxy page, {}, a wrong type) is no answer.
    for (const empty of [{}, { leaderboard: 'false' }, null]) {
        m.toggle(); await flush();
        m.next().resolve(empty); await flush();
        assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…', false), `an empty confirmation (${JSON.stringify(empty)}) claims no side`);
        c = m.next();
        assert.deepStrictEqual([c.method, c.path], ['GET', '/api/v1/me/levels']);
        c.resolve({ leaderboard: true }); await flush();
        assert.deepStrictEqual(m.view(), unknown('Not saved yet.', true), 'the read back shows the old side: still unknown');
        m.retry(); await flush();
        m.next().resolve({ leaderboard: false }); await flush();
        assert.deepStrictEqual(m.view(), known(false, SAVED));
        m.toggle(); await flush();
        m.next().resolve({ leaderboard: true }); await flush();
        assert.deepStrictEqual(m.view(), known(true, SAVED));
    }
    m.toggle(); await flush();
    m.next().resolve({}); await flush();
    m.next().resolve({ leaderboard: false }); await flush();
    assert.deepStrictEqual(m.view(), known(false, SAVED), 'an empty confirmation whose read back shows the side asked for');

    // A 408 is a timeout, not a refusal: read back. A refusal of a repeated save settles nothing either.
    m.toggle(); await flush();
    m.fail(m.next(), 408); await flush();
    assert.deepStrictEqual(m.view(), unknown('Checking whether it saved…', false), 'a 408 save claims no side');
    m.next().resolve({ leaderboard: false }); await flush();
    assert.deepStrictEqual(m.view(), unknown('Not saved yet.', true));
    m.retry(); await flush();
    m.fail(m.next(), 403); await flush();
    assert.deepStrictEqual(m.view(), unknown('Could not save.', true), 'the first save may still land: no side');
    m.retry(); await flush();
    m.next().resolve({ leaderboard: true }); await flush();
    assert.deepStrictEqual(m.view(), known(true, SAVED));
    assert.strictEqual(m.calls.length, 0);

    // A cold read that answers at once.
    m = mount();
    m.next().resolve({ leaderboard: true }); await flush();
    assert.deepStrictEqual(m.view(), known(true));
    console.log('my-levels-setting: cold read, failed read, save, refusal and unknown outcomes');
})();

const drawn = logic.then(async () => {
    const h = require('openvibe-shared/browser-harness');
    if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('my-levels-setting-chrome: drawing skipped (no Chrome; set CHROME_BIN)'); return; }
    const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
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
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-levels-setting-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const page = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        await page.goto(`http://127.0.0.1:${server.address().port}/`, { quietMs: 150, minMs: 50, maxMs: 10000 });
        const look = `(() => {
            const i = document.getElementById('levels-board'), b = document.querySelector('#levels-setting-status button');
            const knob = new DOMMatrix(getComputedStyle(i, '::after').transform === 'none' ? undefined : getComputedStyle(i, '::after').transform).m41;
            const br = b && b.getBoundingClientRect();
            return JSON.stringify({ state: i.dataset.state, disabled: i.disabled, checked: i.checked, knob, outline: getComputedStyle(i).outlineStyle,
                text: document.getElementById('levels-setting-status').textContent, button: br ? [br.width, br.height, br.right] : null });
        })()`;
        // Cold, before any script: the HTML itself shows no side.
        let got = JSON.parse(await page.evaluate(look));
        assert.strictEqual(got.state, 'unknown');
        assert.strictEqual(got.checked, false);
        assert.strictEqual(got.knob, 10, 'the thumb rests in the middle, neither on nor off');
        assert.strictEqual(got.outline, 'dashed');
        // The read fails: still no side, not clickable, Try again in reach on a phone.
        await page.evaluate(`window.__answer = () => Promise.reject(Object.assign(new Error('down'), { network: true }));
            window.apiFetch = (p, o) => window.__answer(p, o);
            (0, eval)(${JSON.stringify(block)}); new Promise((r) => setTimeout(r, 0))`);
        got = JSON.parse(await page.evaluate(look));
        assert.deepStrictEqual([got.state, got.disabled, got.checked, got.knob], ['unknown', true, false, 10], 'a failed read claims no side');
        assert.match(got.text, /^Could not load this setting\. Try again$/);
        assert.ok(got.button && got.button[0] >= 44 && got.button[1] >= 44 && got.button[2] <= 390, 'Try again is a full-size target on the phone');
        // Try again, and the read answers "off": the thumb goes to the off side.
        await page.evaluate(`window.__answer = () => Promise.resolve({ leaderboard: false });
            document.querySelector('#levels-setting-status button').click(); new Promise((r) => setTimeout(r, 0))`);
        got = JSON.parse(await page.evaluate(look));
        assert.deepStrictEqual([got.state, got.disabled, got.checked, got.knob, got.button], ['off', false, false, 0, null]);
        assert.notStrictEqual(got.outline, 'dashed');
        await page.close();
        console.log('my-levels-setting-chrome: the unknown switch drawn with no side, Try again in reach');
    } finally { await browser.close(); await server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

drawn.then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
