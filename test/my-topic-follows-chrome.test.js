'use strict';
// Topics you follow, in /my's Notifications (public/js/my/topics.js), drawn and used in a real Chrome at 390 and 1280 px,
// dark and light: a topic's Follow link (/my?topic=<slug>#notifications) shows the shared Follow button with the state
// the server holds; a tap follows (Following, aria-pressed) and the list gains it; Stop takes one off; the follow limit's
// refusal is said in words and the button stays Follow; a failed read offers Try again; in anonymous mode the link
// offers sign-in and comes back to the same topic. Every target is 44 px and nothing scrolls sideways. The page's own
// my.html, my.css and openvibe-shared's kit.css (the shared Follow look); the account API is a stand-in in the page.
//   ov test test/my-topic-follows-chrome.test.js        (OV_SHOT_DIR=<dir> also writes the pictures)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { needChrome, start, tapAt, until, say } = require('./helpers/chrome');

needChrome('my-topic-follows-chrome');
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const core = read('public', 'js', 'my', 'core.js');
const from = core.indexOf('function showLoadFailed(');
const showLoadFailed = core.slice(from, core.indexOf('\n}\n', from) + 3);
assert.ok(from >= 0, 'core.js has showLoadFailed');

const LIGHT = '--bg-primary:#f5f7fb;--bg-secondary:#eceff5;--bg-card:#ffffff;--bg-input:#f0f2f7;--border:#d5dae3;--text-primary:#141821;--text-secondary:#465061;--text-muted:#5d6676';
// The page as it ships, its scripts left out: the test runs topics.js on a stand-in account API.
const page = (light) => read('public', 'my.html')
    .replace('<html', `<html data-ov-motion="off" data-theme-mode="${light ? 'light' : 'dark'}"${light ? ` style="${LIGHT}"` : ''}`)
    .replace(/<script\b[^>]*src=[^>]*><\/script>/g, '')
    .replace('</body>', `<script>
window.__calls = []; window.__anon = false; window.__fail = false;
window.__store = { topics: ['news'], max: 50, daily: 5 };
function isAnonSession() { return window.__anon; }
function notifAccountToken() { return 'tok'; }
function showSection(id) { document.querySelectorAll('.section').forEach((s) => s.classList.toggle('active', s.id === 'sec-' + id)); }
${showLoadFailed}
async function apiFetch(p, o = {}) {
    const method = o.method || 'GET', body = o.body ? JSON.parse(o.body) : null, s = window.__store;
    window.__calls.push([method, p, body && body.topic]);
    if (window.__fail) throw Object.assign(new Error('down'), { network: true });
    if (method === 'POST' && !s.topics.includes(body.topic)) {
        if (s.topics.length >= s.max) throw Object.assign(new Error('You follow ' + s.max + ' topics, the most there can be. Stop one to follow this one.'), { status: 409, code: 'topic_limit' });
        s.topics = [...s.topics, body.topic].sort();
    }
    if (method === 'DELETE') s.topics = s.topics.filter((t) => t !== body.topic);
    return { ok: true, topics: s.topics.slice(), max: s.max, daily: s.daily };
}
</script><script src="/js/my/topics.js"></script></body>`);

const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/my') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(page(u.searchParams.get('light') === '1')); }
    const file = u.pathname === '/js/my/topics.js' ? path.join(root, 'public', 'js', 'my', 'topics.js')
        : u.pathname === '/css/my.css' ? path.join(root, 'public', 'css', 'my.css')
        : u.pathname.startsWith('/shared/') ? path.join(shared, path.basename(u.pathname)) : null;
    if (!file || !fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/css' });
    res.end(fs.readFileSync(file));
});

(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const shots = process.env.OV_SHOT_DIR || '';
    const b = await start();
    try {
        for (const [width, height] of [[390, 844], [1280, 900]]) {
            for (const light of [false, true]) {
                const name = `${width} ${light ? 'light' : 'dark'}`;
                const p = await h.openPage(b, await b.newContext(), { width, height });
                await p.goto(`${base}/my?topic=trains${light ? '&light=1' : ''}#notifications`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                const tap = async (selector) => {
                    const r = JSON.parse(await p.evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.scrollIntoView({ block: 'center' });
                        const r = e.getBoundingClientRect(); return JSON.stringify([r.x + r.width / 2, r.y + r.height / 2]); })()`));
                    if (width < 700) return tapAt(p, r[0], r[1]);
                    for (const type of ['mousePressed', 'mouseReleased']) await p.send('Input.dispatchMouseEvent', { type, x: r[0], y: r[1], button: 'left', clickCount: 1 });
                };
                const look = async () => JSON.parse(await p.evaluate(`(() => {
                    const box = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; };
                    const f = document.querySelector('#topic-ask [data-act="follow"]'), cs = f && getComputedStyle(f);
                    return JSON.stringify({
                        open: document.getElementById('sec-notifications').classList.contains('active'),
                        ask: document.getElementById('topic-ask').hidden ? null : document.querySelector('.topic-ask-name').textContent,
                        follow: f && [f.textContent, f.getAttribute('aria-pressed'), f.disabled, box(f)],
                        shared: !!cs && cs.getPropertyValue('--ov-action-ink').trim() !== '' && cs.color !== cs.backgroundColor,
                        rows: [...document.querySelectorAll('#topic-list .topic-row')].map((r) => [r.querySelector('.topic-name').textContent, box(r.querySelector('button'))]),
                        count: document.getElementById('topic-count').textContent, status: document.getElementById('topic-status').textContent,
                        daily: document.querySelector('[data-topic-daily]').textContent,
                        sideways: document.documentElement.scrollWidth > innerWidth,
                    });
                })()`));
                const big = (wh) => wh && wh[0] >= 44 && wh[1] >= 44;

                // Signed in: the Follow card asks about the topic in the address, with the state the server holds.
                await p.evaluate('loadTopicFollows()');
                let v = await look();
                assert.ok(v.open, `${name}: the link opens Notifications`);
                assert.strictEqual(v.ask, 'trains');
                assert.deepStrictEqual(v.follow.slice(0, 3), ['Follow', 'false', false], `${name}: not followed yet`);
                assert.ok(big(v.follow[3]) && v.shared, `${name}: the shared Follow button, 44 px (${JSON.stringify(v)})`);
                assert.deepStrictEqual(v.rows.map((r) => r[0]), ['news']);
                assert.ok(v.rows.every((r) => big(r[1])), `${name}: Stop is 44 px`);
                assert.deepStrictEqual([v.count, v.daily, v.sideways], ['1 of 50 topics.', '5', false]);
                if (shots) {
                    await p.evaluate(`document.getElementById('topics-card').scrollIntoView({ block: 'start' })`);
                    fs.writeFileSync(path.join(shots, `topic-follow-${width}-${light ? 'light' : 'dark'}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                }

                // A tap follows: Following, pressed, in the list.
                await tap('#topic-ask [data-act="follow"]');
                await until(p, `document.querySelector('#topic-ask [data-act="follow"]').getAttribute('aria-pressed') === 'true'`);
                v = await look();
                assert.deepStrictEqual([v.follow[0], v.rows.map((r) => r[0]), v.status, v.count], ['Following', ['news', 'trains'], 'You follow trains.', '2 of 50 topics.']);
                assert.ok(v.shared && !v.sideways, `${name}: following keeps the shared look`);
                if (shots) fs.writeFileSync(path.join(shots, `topic-following-${width}-${light ? 'light' : 'dark'}.png`), Buffer.from((await p.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));

                // Stop takes one off; tapping Following stops this one.
                await tap('#topic-list .topic-row:first-child button');
                await until(p, `document.querySelectorAll('#topic-list .topic-row').length === 1`);
                assert.deepStrictEqual((await look()).status, 'You stopped following news.');
                await tap('#topic-ask [data-act="follow"]');
                await until(p, `document.querySelector('#topic-ask [data-act="follow"]').textContent === 'Follow'`);
                v = await look();
                assert.deepStrictEqual([v.rows, v.count], [[], 'You follow no topics yet.']);
                assert.deepStrictEqual(await p.evaluate('JSON.stringify(__calls.filter((c) => c[0] !== "GET"))'),
                    JSON.stringify([['POST', '/api/notifications/topic-follows', 'trains'], ['DELETE', '/api/notifications/topic-follows', 'news'], ['DELETE', '/api/notifications/topic-follows', 'trains']]));

                // At the limit: the refusal is said, and the button stays Follow.
                await p.evaluate(`__store.topics = ['a', 'b']; __store.max = 2; loadTopicFollows()`);
                await tap('#topic-ask [data-act="follow"]');
                await until(p, `/the most there can be/.test(document.getElementById('topic-status').textContent)`);
                v = await look();
                assert.deepStrictEqual([v.follow[0], v.follow[1], v.count], ['Follow', 'false', '2 of 2 topics.']);

                // A failed read: no state claimed, Try again in reach.
                await p.evaluate(`__fail = true; loadTopicFollows()`);
                await until(p, `!!document.querySelector('#topic-status .load-again')`);
                v = await look();
                assert.deepStrictEqual([v.follow[2], v.rows], [true, []], `${name}: no state shown without an answer`);
                assert.ok(big(JSON.parse(await p.evaluate(`JSON.stringify((() => { const r = document.querySelector('#topic-status .load-again').getBoundingClientRect(); return [r.width, r.height]; })())`))), 'Try again is 44 px');
                await p.evaluate('__fail = false');
                await tap('#topic-status .load-again');
                await until(p, `document.getElementById('topic-count').textContent === '2 of 2 topics.'`);
                await p.close();

                // Anonymous mode: the same link offers sign-in, and comes back to the same topic.
                const q = await h.openPage(b, await b.newContext(), { width, height });
                await q.goto(`${base}/my?topic=trains${light ? '&light=1' : ''}`, { quietMs: 150, minMs: 50, maxMs: 10000 });
                const anon = JSON.parse(await q.evaluate(`__anon = true; loadTopicFollows(); JSON.stringify((() => {
                    const c = document.querySelector('#sec-anon .topic-signin'), a = c && c.querySelector('a'), r = a && a.getBoundingClientRect();
                    return { shown: document.getElementById('sec-anon').classList.contains('active'), h: c && c.querySelector('h3').textContent,
                        href: a && a.getAttribute('href'), box: r && [r.width, r.height], sideways: document.documentElement.scrollWidth > innerWidth, calls: __calls.length };
                })())`));
                assert.deepStrictEqual([anon.shown, anon.h, anon.href, anon.sideways, anon.calls], [true, 'Follow trains', `/login?return=${encodeURIComponent(`/my?topic=trains${light ? '&light=1' : ''}#notifications`)}`, false, 0], `${name}: ${JSON.stringify(anon)}`);
                assert.ok(big(anon.box), 'Sign in is 44 px');
                if (shots) {
                    await q.evaluate(`document.querySelector('#sec-anon .topic-signin').scrollIntoView({ block: 'start' })`);
                    fs.writeFileSync(path.join(shots, `topic-signin-${width}-${light ? 'light' : 'dark'}.png`), Buffer.from((await q.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
                }
                await q.close();
            }
        }
        say('my-topic-follows-chrome: Follow, Following, Stop, the limit, a failed read and the anonymous sign-in offer at 390 and 1280, dark and light');
    } finally { await b.close(); server.close(); }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
