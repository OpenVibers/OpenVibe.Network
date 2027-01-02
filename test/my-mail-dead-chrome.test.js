'use strict';
// A dead address on /my (public/js/my/security.js, paintDeadAddress), in a real Chrome at 390 and 1280 px, dark and
// light: when the account's own status says mail does not arrive, the page says "Mail does not arrive at this address.
// Change it or take it out." first, with what the mail service said and both buttons, each 44 px; Change it opens
// Account › Email addresses with the field ready; Take it out saves an empty Email and the notice goes. A working address shows
// nothing. Nothing scrolls sideways. The page's own my.html, my.css and openvibe-shared's kit.css; the account API is a
// stand-in in the page.
//   ov test test/my-mail-dead-chrome.test.js        (OV_SHOT_DIR=<dir> also writes the pictures)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { needChrome, start, tapAt, until, say } = require('./helpers/chrome');

needChrome('my-mail-dead-chrome');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const security = read('public', 'js', 'my', 'security.js');
const from = security.indexOf('// A dead address');
const to = security.indexOf('async function resendVerification');
assert.ok(from >= 0 && to > from, 'security.js has the dead-address code before resendVerification');
const code = security.slice(from, to);

const LIGHT = '--bg-primary:#f5f7fb;--bg-secondary:#eceff5;--bg-card:#ffffff;--bg-input:#f0f2f7;--border:#d5dae3;--text-primary:#141821;--text-secondary:#465061;--text-muted:#5d6676;--text:#141821';
const REASON = 'Invalid `to` field. The email address needs to follow the `email@example.com` format.';
const page = (light) => read('public', 'my.html')
    .replace('<html', `<html data-ov-motion="off" data-theme-mode="${light ? 'light' : 'dark'}"${light ? ` style="${LIGHT}"` : ''}`)
    .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
    .replace('</body>', `<script>
window.__calls = []; window.__st = { ok: true, email: 'ann@gmial.com', verified: false, bounced: true, bounce_reason: ${JSON.stringify(REASON)}, addresses: [] };
var myPageAccount = { token: 'tok', userId: '7' }, currentUser = { email: 'ann@gmial.com' };
function isAnonSession() { return false; }
function esc(s) { return String(s); }
function toast(m) { window.__toast = m; }
function mergeProfileResponse(u) { Object.assign(currentUser, u); }
function showSection(id) { document.querySelectorAll('.section').forEach((s) => s.classList.toggle('active', s.id === 'sec-' + id)); }
async function apiFetch(p, o = {}) {
    window.__calls.push([o.method || 'GET', p, o.token || null, o.body ? JSON.parse(o.body) : null]);
    if (p === '/api/auth/profile') { window.__st = { ok: true, email: null, bounced: false, addresses: [] }; return { user: { email: null } }; }
    return window.__st;
}
document.getElementById('pf-email').value = 'ann@gmial.com';
${code}
</script></body>`);

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/my') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(u.searchParams.get('light') === '1')); }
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
                const p = await h.openPage(b, await b.newContext(), { width, height });
                await p.goto(`${base}/my${light ? '?light=1' : ''}`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                const tap = async (selector) => {
                    const r = JSON.parse(await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' });
                        const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`));
                    if (width < 700) return tapAt(p, r[0], r[1]);
                    for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
                };
                const look = async () => JSON.parse(await p.evaluate(`JSON.stringify((() => {
                    const box = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
                    const d = document.getElementById('mail-dead'), s = getComputedStyle(d);
                    return { shown: !d.hidden && d.getBoundingClientRect().height > 0, top: Math.round(d.getBoundingClientRect().top),
                        words: document.getElementById('mail-dead-t').textContent, why: document.getElementById('mail-dead-why').textContent,
                        buttons: [...d.querySelectorAll('button')].map((x) => [x.textContent, box(x)]),
                        ink: s.color, ground: s.backgroundColor, sideways: document.documentElement.scrollWidth > innerWidth };
                })())`));
                const big = (wh) => wh[0] >= 44 && wh[1] >= 44;

                await p.evaluate('loadEmailStatus()');
                await until(p, `!document.getElementById('mail-dead').hidden`);
                let v = await look();
                assert.ok(v.shown, `${name}: the owner is told`);
                assert.strictEqual(v.words, 'Mail does not arrive at this address. Change it or take it out.');
                assert.strictEqual(v.why, `What the mail service said: ${REASON}`);
                assert.deepStrictEqual(v.buttons.map((x) => x[0]), ['Change it', 'Take it out']);
                assert.ok(v.buttons.every((x) => big(x[1])), `${name}: both buttons are 44 px (${JSON.stringify(v.buttons)})`);
                assert.ok(v.ink !== v.ground && !v.sideways, `${name}: readable, nothing sideways (${JSON.stringify(v)})`);
                if (shots) fs.writeFileSync(path.join(shots, `mail-dead-${width}-${light ? 'light' : 'dark'}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

                // Change it: Account › Email addresses (the address's one place, ask 152 §4), the field ready to type over.
                await tap('#mail-dead-change');
                await until(p, `document.activeElement && document.activeElement.id === 'pf-email'`);
                assert.ok(await p.evaluate(`document.getElementById('sec-emails').classList.contains('active')`), `${name}: Email addresses is open`);
                if (shots) fs.writeFileSync(path.join(shots, `mail-dead-change-${width}-${light ? 'light' : 'dark'}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

                // Take it out: an empty Email, saved as this page's account; the notice goes.
                await tap('#mail-dead-remove');
                await until(p, `document.getElementById('mail-dead').hidden`);
                const calls = JSON.parse(await p.evaluate('JSON.stringify(__calls.filter((c) => c[0] === "PUT"))'));
                assert.deepStrictEqual(calls, [['PUT', '/api/auth/profile', 'tok', { expect_user_id: '7', email: '' }]], `${name}: one save, as this account`);
                assert.deepStrictEqual(JSON.parse(await p.evaluate(`JSON.stringify([document.getElementById('pf-email').value, __toast])`)),
                    ['', 'The address is out of your account. You can add one any time in Account, Email addresses.']);
                assert.ok(!(await look()).sideways);
                await p.close();

                // A working address: nothing is said.
                const q = await h.openPage(b, await b.newContext(), { width, height });
                await q.goto(`${base}/my${light ? '?light=1' : ''}`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                await q.evaluate(`__st = { ok: true, email: 'ann@gmail.com', verified: true, bounced: false, addresses: [] }; loadEmailStatus()`);
                await until(q, `__calls.length > 0`);
                assert.strictEqual(await q.evaluate(`document.getElementById('mail-dead').hidden`), true, `${name}: a working address shows nothing`);
                await q.close();
            }
        }
        say('my-mail-dead-chrome: the dead-address notice, Change it and Take it out at 390 and 1280, dark and light');
    } finally { await b.close(); server.close(); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
