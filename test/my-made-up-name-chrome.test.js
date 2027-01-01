'use strict';
// The one-time made-up-name line on /my (public/js/my/made-up.js), in a real Chrome at 390 and 1280 px, dark and
// light: "Your name here is vibe_k3x9. Change it?" with the field in it, the name checked as it is typed with the reason
// in plain words, Change saving through the rename once, Keep it pressing the line away, and nothing for an account
// without an offer. 44 px targets, nothing sideways. The page's own my.html, my.css and openvibe-shared's kit.css; the
// username API is a stand-in in the page.
//   ov test test/my-made-up-name-chrome.test.js        (OV_SHOT_DIR=<dir> also writes the pictures)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { needChrome, start, tapAt, until, say } = require('./helpers/chrome');

needChrome('my-made-up-name-chrome');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

const LIGHT = '--bg-primary:#f5f7fb;--bg-secondary:#eceff5;--bg-card:#ffffff;--bg-input:#f0f2f7;--border:#d5dae3;--text-primary:#141821;--text-secondary:#465061;--text-muted:#5d6676;--text:#141821';
const STATE = { subject_id: 'usr_7', identity_version: 3, username: 'vibe_k3x9', display_name: 'vibe_k3x9',
    policy: { min_length: 3, max_length: 24 }, made_up: { until: '2027-01-30T10:00:00.000Z' } };
const page = (light, offer) => read('public', 'my.html')
    .replace('<html', `<html data-ov-motion="off" data-theme-mode="${light ? 'light' : 'dark'}"${light ? ` style="${LIGHT}"` : ''}`)
    .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
    .replace('</body>', `<script>${read('public', 'js', 'username-input.js')}</script><script>
window.__calls = []; window.__saved = [];
const TAKEN = ['taken_one'];
async function apiFetch(p, o = {}) {
    window.__calls.push([o.method || 'GET', p, o.body ? JSON.parse(o.body) : null]);
    const q = new URL(p, location.href);
    if (q.pathname === '/api/auth/username/availability') {
        const name = q.searchParams.get('username');
        return TAKEN.includes(name.toLowerCase()) ? { available: false, kind: 'rename', error: 'That username is unavailable.' } : { available: true, kind: 'rename' };
    }
    if (p === '/api/auth/username/made-up/dismiss') return { ok: true, dismissed: true, subject_id: 'usr_7' };
    const body = JSON.parse(o.body);
    return { ...${JSON.stringify(STATE)}, username: body.username.toLowerCase(), display_name: body.username, identity_version: 4, made_up: null };
}
${read('public', 'js', 'my', 'made-up.js')}
const hooks = { sameAccount: () => true, saved: (next) => { __saved.push(next); paintMadeUp(next, hooks); } };
paintMadeUp(${JSON.stringify(offer ? STATE : { ...STATE, made_up: null })}, hooks);
</script></body>`);

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/my') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(page(u.searchParams.get('light') === '1', u.searchParams.get('none') !== '1'));
    }
    const file = u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css')
        : u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : null;
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/css' });
    res.end(fs.readFileSync(file));
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shots = process.env.OV_SHOT_DIR || '';
    if (shots) fs.mkdirSync(shots, { recursive: true });
    const b = await start();
    try {
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            for (const light of [false, true]) {
                const name = `${width} ${light ? 'light' : 'dark'}`;
                const url = (extra = '') => `${base}/my?x=1${light ? '&light=1' : ''}${extra}`;
                const shot = async (p, what) => shots && fs.writeFileSync(path.join(shots, `made-up-${what}-${width}-${light ? 'light' : 'dark'}.png`),
                    Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                const p = await h.openPage(b, await b.newContext(), { width, height });
                await p.goto(url(), { quietMs: 150, minMs: 50, maxMs: 10000 });
                const tap = async (selector) => {
                    const r = JSON.parse(await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' });
                        const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`));
                    if (width < 700) return tapAt(p, r[0], r[1]);
                    for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
                };
                const type = async (text) => {
                    await p.evaluate(`(() => { const i = document.getElementById('made-up-input'); i.focus(); i.select(); return 1; })()`);
                    await p.send('Input.insertText', { text });
                };
                const said = () => p.evaluate(`document.getElementById('made-up-said').textContent`);
                const look = async () => JSON.parse(await p.evaluate(`JSON.stringify((() => {
                    const box = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
                    const d = document.getElementById('made-up'), s = getComputedStyle(d);
                    return { shown: !d.hidden && d.getBoundingClientRect().height > 0, words: document.getElementById('made-up-t').textContent,
                        targets: [...d.querySelectorAll('button, input')].map((x) => [x.textContent || x.tagName, box(x)]),
                        ink: s.color, ground: s.backgroundColor, sideways: document.documentElement.scrollWidth > innerWidth };
                })())`));

                // Shown: one line with the field in it.
                let v = await look();
                assert.ok(v.shown, `${name}: the line shows`);
                assert.strictEqual(v.words, 'Your name here is vibe_k3x9. Change it?');
                assert.deepStrictEqual(v.targets.map((x) => x[0]), ['INPUT', 'Change', 'Keep it']);
                assert.ok(v.targets.every((x) => x[1][0] >= 44 && x[1][1] >= 44), `${name}: 44 px targets (${JSON.stringify(v.targets)})`);
                assert.ok(v.ink !== v.ground && !v.sideways, `${name}: readable, nothing sideways (${JSON.stringify(v)})`);
                await shot(p, 'line');

                // Checked as it is typed, with the reason in plain words: other letters, right to left, combining marks.
                for (const [typed, reason] of [['محمد', /^Use only letters \(A–Z\)/], ['e\u0301lise', /^Use only letters \(A–Z\)/],
                    ['ab', /^Use 3 to 24 letters/], ['vibe_k3x9', /^That is your name now\.$/],
                    ['Taken_One', /^Somebody has @Taken_One or it is kept back\. Try another\.$/]]) {
                    await type(typed);
                    await until(p, `(t => ${reason}.test(t))(document.getElementById('made-up-said').textContent)`, { why: `${name}: ${typed} → ${reason}` });
                    assert.ok(await p.evaluate(`document.getElementById('made-up-save').disabled`), `${name}: ${typed} cannot be saved`);
                }
                assert.ok(!(await look()).sideways, `${name}: a long reason does not scroll sideways`);
                await shot(p, 'refused');
                await type('Sakura_T');
                await until(p, `document.getElementById('made-up-said').textContent === '@Sakura_T is free. You can change your name once.'`);
                await until(p, `!document.getElementById('made-up-save').disabled`);
                await tap('#made-up-save');
                await until(p, `__saved.length === 1`);
                const writes = JSON.parse(await p.evaluate(`JSON.stringify(__calls.filter((c) => c[0] === 'POST'))`));
                assert.strictEqual(writes.length, 1, `${name}: one save`);
                assert.deepStrictEqual({ ...writes[0][2], idempotency_key: null },
                    { subject_id: 'usr_7', identity_version: 3, username: 'Sakura_T', confirm: true, idempotency_key: null });
                assert.strictEqual(await said(), 'Done. You are @Sakura_T now. Your old name still leads to you.');
                assert.ok(await p.evaluate(`document.getElementById('made-up-form').getBoundingClientRect().height === 0 && !document.getElementById('made-up').hidden`),
                    `${name}: the field goes, the sentence stays`);
                await shot(p, 'changed');
                await p.close();

                // Pressed away: the line goes, with one dismiss for this account.
                const q = await h.openPage(b, await b.newContext(), { width, height });
                await q.goto(url(), { quietMs: 150, minMs: 50, maxMs: 10000 });
                const r = JSON.parse(await q.evaluate(`JSON.stringify(document.getElementById('made-up-keep').getBoundingClientRect())`));
                if (width < 700) await tapAt(q, r.x + r.width / 2, r.y + r.height / 2);
                else for (const t of ['mousePressed', 'mouseReleased']) await q.send('Input.dispatchMouseEvent', { type: t, x: r.x + r.width / 2, y: r.y + r.height / 2, button: 'left', clickCount: 1 });
                await until(q, `document.getElementById('made-up').hidden`);
                assert.deepStrictEqual(JSON.parse(await q.evaluate(`JSON.stringify(__calls)`)),
                    [['POST', '/api/auth/username/made-up/dismiss', { subject_id: 'usr_7' }]], `${name}: one dismiss, nothing renamed`);
                await q.close();

                // No offer (a chosen name, pressed away, past 30 days): nothing shows.
                const n = await h.openPage(b, await b.newContext(), { width, height });
                await n.goto(url('&none=1'), { quietMs: 150, minMs: 50, maxMs: 10000 });
                assert.strictEqual(await n.evaluate(`document.getElementById('made-up').hidden`), true, `${name}: nothing without an offer`);
                await n.close();
            }
        }
        say('my-made-up-name-chrome: the made-up-name line, checked, changed once and pressed away at 390 and 1280, dark and light');
    } finally { await b.close(); server.close(); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
