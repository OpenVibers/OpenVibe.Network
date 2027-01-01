'use strict';
// The made-up-name line on /my opens the dealt cards (public/js/my/made-up.js, item 124), in a real Chrome at 390 and
// 1280 px, dark and light: with names_dealt the line shows openvibe-shared's living cards (three names, Deal again,
// Type my own) in place of the field, "I'm …" is the one change, and "Keep it" stays one press. Without names_dealt,
// or when no names can be dealt, the line is as before and nothing of the cards is loaded. 44 px targets, nothing
// sideways. The page's own my.html, my.css and Shared's files; the API is a stand-in in the page.
//   ov test test/my-made-up-cards-chrome.test.js        (OV_SHOT_DIR=<dir> also writes the pictures)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { needChrome, start, tapAt, until, say } = require('./helpers/chrome');

needChrome('my-made-up-cards-chrome');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
if (!fs.existsSync(path.join(shared, 'name-cards.js'))) {
    say('my-made-up-cards-chrome: skipped (an openvibe-shared without name-cards.js)');
    process.exit(0);
}
const N = require('openvibe-shared/names');
const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

// As a theme sets them (theme-loader's keys): the cards' buttons stand on --bg-tertiary.
const DARK = '--bg-tertiary:#262b38';
const LIGHT = '--bg-tertiary:#e4e8f0;--bg-primary:#f5f7fb;--bg-secondary:#eceff5;--bg-card:#ffffff;--bg-input:#f0f2f7;--border:#d5dae3;--text-primary:#141821;--text-secondary:#465061;--text-muted:#5d6676;--text:#141821';
const STATE = { subject_id: 'usr_7', identity_version: 3, username: 'vibe_k3x9', display_name: 'vibe_k3x9',
    policy: { min_length: 3, max_length: 24 }, made_up: { until: '2027-01-30T10:00:00.000Z' }, names_dealt: true };
const DEALS = [0, 1, 2].map((i) => N.deal({ at: Date.UTC(2026, 11, 31, 23, 30), seed: 'made-up-' + i }));
// The first deal leads with the longest name there is (16 letters): its "I'm …" is still one line.
DEALS[0][0] = { name: 'ShimmeryMushroom', words: ['Shimmery', 'Mushroom'], family: 'autumn', from: 'anywhere' };
assert.ok(N.read(DEALS[0][0].name), 'a name a deal can hold');
// state: the answer of GET /api/auth/username; dealing: 'ok' or 'down' (the deal answers 503).
const page = (light, state, dealing) => read('public', 'my.html')
    .replace('<html', `<html data-ov-motion="off" data-theme-mode="${light ? 'light' : 'dark'}" style="${light ? LIGHT : DARK}"`)
    .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
    .replace('</body>', `<script>${read('public', 'js', 'username-input.js')}</script><script>
window.__calls = []; window.__saved = [];
const DEALS = ${JSON.stringify(DEALS)};
let dealt = 0;
async function apiFetch(p, o = {}) {
    window.__calls.push([o.method || 'GET', p, o.body ? JSON.parse(o.body) : null]);
    const q = new URL(p, location.href);
    if (q.pathname === '/api/auth/names/deal') {
        if (${JSON.stringify(dealing)} === 'down') throw Object.assign(new Error('Names could not be dealt.'), { status: 503 });
        return { names: DEALS[dealt++ % DEALS.length], held_until: '2027-01-01T00:10:00.000Z' };
    }
    if (q.pathname === '/api/auth/username/availability') return { available: true, kind: 'rename' };
    if (p === '/api/auth/username/made-up/dismiss') return { ok: true, dismissed: true, subject_id: 'usr_7' };
    const body = JSON.parse(o.body);
    return { ...${JSON.stringify(STATE)}, username: body.username.toLowerCase(), display_name: body.username, identity_version: 4, made_up: null, names_dealt: undefined };
}
${read('public', 'js', 'my', 'made-up.js')}
const hooks = { sameAccount: () => true, saved: (next) => { __saved.push(next); paintMadeUp(next, hooks); } };
paintMadeUp(${JSON.stringify(state)}, hooks);
</script></body>`);

const asked = [];
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/my') {
        const light = u.searchParams.get('light') === '1';
        const state = u.searchParams.get('plain') === '1' ? { ...STATE, names_dealt: undefined } : STATE;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(page(light, state, u.searchParams.get('down') === '1' ? 'down' : 'ok'));
    }
    asked.push(u.pathname);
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
                const open = async (extra) => {
                    const p = await h.openPage(b, await b.newContext(), { width, height });
                    await p.goto(url(extra), { quietMs: 150, minMs: 50, maxMs: 10000 });
                    return p;
                };
                const shot = async (p, what) => shots && fs.writeFileSync(path.join(shots, `made-up-cards-${what}-${width}-${light ? 'light' : 'dark'}.png`),
                    Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                const tap = async (p, selector) => {
                    const r = JSON.parse(await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' });
                        const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`));
                    if (width < 700) return tapAt(p, r[0], r[1]);
                    for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
                };
                const calls = async (p) => JSON.parse(await p.evaluate(`JSON.stringify(__calls)`));
                const look = async (p) => JSON.parse(await p.evaluate(`JSON.stringify((() => {
                    const seen = (e) => !!e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
                    const box = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
                    const d = document.getElementById('made-up');
                    return { words: document.getElementById('made-up-t').textContent,
                        cards: [...d.querySelectorAll('.ovnc-card')].filter(seen).length,
                        go: (d.querySelector('.ovnc-go') || {}).textContent || null,
                        goLines: (() => { const g = d.querySelector('.ovnc-go'), r = document.createRange(); if (!g) return 0; r.selectNodeContents(g);
                            return new Set([...r.getClientRects()].map((x) => Math.round(x.top))).size; })(),
                        sayWords: (() => { const s = d.querySelector('.ovnc-say'); if (!s || s.hidden) return null;
                            return [...s.childNodes].filter((n) => n.nodeType === 3).some((n) => { const r = document.createRange(); r.selectNodeContents(n);
                                return [...r.getClientRects()].some((x) => x.width > 1); }); })(),
                        field: seen(document.getElementById('made-up-input')), change: seen(document.getElementById('made-up-save')),
                        keep: seen(document.getElementById('made-up-keep')), closing: seen(d.querySelector('.ovnc-keep')),
                        targets: [...d.querySelectorAll('button, input')].filter(seen).map((x) => [x.textContent.trim() || x.tagName, box(x)]),
                        sideways: document.documentElement.scrollWidth > innerWidth };
                })())`));

                // The cards in the line: three names, the field and Change step aside, Keep it stays.
                let p = await open();
                await until(p, `document.querySelectorAll('#made-up-cards .ovnc-card').length === 3 && document.querySelector('#made-up .ovnc').style.visibility !== 'hidden'`,
                    { why: `${name}: the cards are dealt in the line` });
                let v = await look(p);
                assert.strictEqual(v.words, 'Your name here is vibe_k3x9. Change it?', `${name}: the line's own words`);
                assert.strictEqual(v.go, 'I\'m ' + DEALS[0][0].name, `${name}: the front card is offered (${JSON.stringify(v)})`);
                assert.ok(!v.field && !v.change && v.keep, `${name}: no field or Change beside the cards, Keep it stays (${JSON.stringify(v)})`);
                assert.ok(!v.closing, `${name}: no "Closing this keeps …": keeping is the line's own button`);
                assert.strictEqual(v.goLines, 1, `${name}: "I'm ShimmeryMushroom" is one line`);
                if (width < 700 && v.sayWords !== null) assert.strictEqual(v.sayWords, false, `${name}: narrow, "Say it" is the speaker sign alone`);
                assert.ok(v.targets.every((x) => x[1][0] >= 44 && x[1][1] >= 44), `${name}: 44 px targets (${JSON.stringify(v.targets)})`);
                assert.ok(!v.sideways, `${name}: nothing sideways`);
                await shot(p, 'dealt');

                // Deal again, then "I'm …": one rename with that name, the sentence stays and the cards go.
                await tap(p, '#made-up .ovnc-again');
                await until(p, `(document.querySelector('#made-up .ovnc-go') || {}).textContent === ${JSON.stringify('I\'m ' + DEALS[1][0].name)}`, { why: `${name}: dealt again` });
                await tap(p, '#made-up .ovnc-go');
                await until(p, `__saved.length === 1`, { why: `${name}: saved` });
                const writes = (await calls(p)).filter((c) => c[0] === 'POST' && c[1] === '/api/auth/username');
                assert.strictEqual(writes.length, 1, `${name}: one change`);
                assert.deepStrictEqual({ ...writes[0][2], idempotency_key: null },
                    { subject_id: 'usr_7', identity_version: 3, username: DEALS[1][0].name, confirm: true, idempotency_key: null });
                assert.strictEqual(await p.evaluate(`document.getElementById('made-up-said').textContent`),
                    'Done. You are @' + DEALS[1][0].name + ' now. Your old name still leads to you.');
                v = await look(p);
                assert.ok(v.cards === 0 && !v.keep && !(await p.evaluate(`document.getElementById('made-up').hidden`)), `${name}: the cards go, the sentence stays`);
                await shot(p, 'changed');
                await p.close();

                // Keep it: one press, one dismiss, nothing renamed.
                p = await open();
                await until(p, `document.querySelectorAll('#made-up-cards .ovnc-card').length === 3`);
                await tap(p, '#made-up-keep');
                await until(p, `document.getElementById('made-up').hidden`, { why: `${name}: kept in one press` });
                assert.deepStrictEqual((await calls(p)).filter((c) => c[0] === 'POST' && c[1] !== '/api/auth/names/deal'),
                    [['POST', '/api/auth/username/made-up/dismiss', { subject_id: 'usr_7' }]], `${name}: one dismiss, nothing renamed`);
                await p.close();

                // No names to deal: the line as before, with its field.
                p = await open('&down=1');
                await until(p, `__calls.some((c) => c[1] === '/api/auth/names/deal')`);
                v = await look(p);
                assert.ok(v.field && v.change && v.keep && v.cards === 0, `${name}: the field as before (${JSON.stringify(v)})`);
                await p.close();

                // Without names_dealt: nothing of the cards is asked for or loaded.
                asked.length = 0;
                p = await open('&plain=1');
                v = await look(p);
                assert.ok(v.field && v.change && v.cards === 0, `${name}: as before`);
                assert.deepStrictEqual((await calls(p)).filter((c) => c[1].startsWith('/api/auth/names')), [], `${name}: no deal`);
                assert.ok(!asked.some((x) => x.startsWith('/shared/name')), `${name}: no card scripts (${asked})`);
                await p.close();
            }
        }
        say('my-made-up-cards-chrome: the line opens the dealt cards, one change, Keep it in one press, at 390 and 1280, dark and light');
    } finally { await b.close(); server.close(); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
