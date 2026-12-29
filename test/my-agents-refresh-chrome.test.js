'use strict';
/**
 * The account home's Agents row is counted again when the Action Center closes (plan 61): an item approved inside it
 * leaves the row's waiting count and Needs you. Real Chrome runs the real my/today.js and the real openvibe-shared
 * action-center.js against a small server that keeps one person's queue:
 * - opened from the row, Approve, ×: the row and Needs you lose the item;
 * - opened from the ✦ (another anchor), Escape: the row counts the new item too;
 * - Approve answering after ×: the late "Approved" asks once more;
 * - a failed read says "See what your agents are doing", never the old counts, and Needs you stays;
 * - two closes whose answers come back in the wrong order, and a slow first load: only the newest answer draws.
 *   node test/my-agents-refresh-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let h;
try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
if (process.env.OV_SKIP_BROWSER === '1' || !h || !h.findChrome()) { console.log('my-agents-refresh-chrome: skipped (no Chrome)'); process.exit(0); }

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const MY = read('public', 'my.html');
const cut = (re) => { const m = re.exec(MY); assert.ok(m, `my.html has ${re}`); return m[0]; };
// The account home as my.html has it, from the header through You, today: Needs you, the quick actions, the Agents row.
const home = cut(/<div class="page" id="main">[\s\S]*?(?=<div class="card" id="account-emails-card">)/);
assert.ok(home.includes('id="needs-you"') && home.includes('id="me-agents"'));
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));

// The page's own helpers, as my/core.js gives them: apiFetch to this host, a session, no guest.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/my.css"></head><body><button id="star" type="button">✦</button>${home}</div>
<script>
var API = location.origin; var currentUser = { role: 'user' };
function getAuthToken() { return 'tok'; }
function isAnonSession() { return false; }
function showSection() {}
async function apiFetch(p, o = {}) {
    // no-store as my/core.js: Chrome otherwise holds a second read of the same address until the first has answered.
    const r = await fetch(API + p, { method: o.method || 'GET', cache: 'no-store', headers: { authorization: 'Bearer tok', 'x-from': 'page' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
}
</script><script src="/today.js"></script></body></html>`;

const task = (id, bucket) => ({ service: 'actor', id, kind: 'agent_task', bucket, state: bucket, title: `Task ${id}`, summary: '', href: '#', updated_at: new Date().toISOString(),
    actions: bucket === 'waiting' ? ['approve', 'decline', 'open'] : ['open'] });
const state = { running: ['r1'], waiting: ['w1'], done: [], failed: [], fail: false, approveMs: 0, slow: [] };
const snapshot = () => {
    const buckets = { running: state.running.map((id) => task(id, 'running')), waiting: state.waiting.map((id) => task(id, 'waiting')), scheduled: [], done: state.done.map(id => task(id, 'done')), failed: state.failed.map(id => task(id, 'failed')) };
    return { buckets, counts: Object.fromEntries(Object.entries(buckets).map(([k, v]) => [k, v.length])), sources: { actor: 'ok' }, partial: false, generated_at: new Date().toISOString() };
};
const pageReads = [];
const server = http.createServer((req, res) => {
    const send = (code, type, body) => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(body); };
    const json = (code, body) => send(code, 'application/json', JSON.stringify(body));
    const u = req.url.split('?')[0];
    if (u === '/') return send(200, 'text/html; charset=utf-8', html);
    if (u === '/today.js') return send(200, 'text/javascript', read('public', 'js', 'my', 'today.js'));
    if (u === '/my.css') return send(200, 'text/css', read('public', 'css', 'my.css'));
    if (u.startsWith('/shared/action-center.')) return send(200, u.endsWith('.css') ? 'text/css' : 'text/javascript', fs.readFileSync(path.join(shared, path.basename(u))));
    if (u === '/api/v1/confirmations') return json(200, { confirmations: [] });
    if (u === '/api/v1/me/actions' && req.method === 'GET') {
        // The answer is what the queue was when it was asked; the page's own reads can be held back on purpose.
        const body = snapshot();
        const page = req.headers['x-from'] === 'page';
        if (page) pageReads.push(body.buckets.waiting.length);
        const ms = page && state.slow.length ? state.slow.shift() : 0;
        return setTimeout(() => (state.fail ? json(503, { title: 'down' }) : json(200, body)), ms);
    }
    const m = /^\/api\/v1\/me\/actions\/actor\/([^/]+)\/approve$/.exec(u);
    if (m && req.method === 'POST') return setTimeout(() => { state.waiting = state.waiting.filter((id) => id !== m[1]); json(200, { item: {} }); }, state.approveMs);
    json(404, { title: 'not here' });
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const browser = await h.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'my-agents-')) });
    try {
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const context = await browser.newContext();
            const shotPage = await h.openPage(browser, context, { width, height: 900 });
            state.done = ['d1', 'd2']; state.failed = ['f1'];
            try {
                await shotPage.goto(origin + '/');
                const palette = BUILTIN_THEMES.find(t => t.mode === theme);
                assert.ok(palette, `${theme} palette exists`);
                await shotPage.evaluate(`for (const [key, value] of Object.entries(${JSON.stringify(palette.variables)})) document.documentElement.style.setProperty(key, value); document.documentElement.dataset.theme = '${theme}'; document.getElementById('user-name').textContent = 'Your account'; loadToday();`);
                await h.eventually(async () => assert.equal(await shotPage.evaluate(`document.getElementById('me-agents-counts').textContent`), '1 running1 waiting for you2 done today1 needs a hand'), { timeout: 10000 });
                assert.ok(await shotPage.evaluate('document.documentElement.scrollWidth <= innerWidth'), `${width}px fits`);
                if (process.env.OV_AGENT_SHOTS) {
                    fs.mkdirSync(process.env.OV_AGENT_SHOTS, { recursive: true });
                    const shot = await shotPage.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_AGENT_SHOTS, `home-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                }
            } finally { await shotPage.close(); await context.dispose(); }
        }
        state.done = []; state.failed = [];
        const p = await h.openPage(browser, await browser.newContext(), { width: 390, height: 844 });
        const words = () => p.evaluate(`document.getElementById('me-agents-counts').textContent`);
        const until = (want, why) => h.eventually(async () => assert.strictEqual(await words(), want, why), { timeout: 4000 });
        const nyItems = () => p.evaluate(`document.getElementById('needs-you').hidden ? 0 : document.querySelectorAll('#needs-you-list .ny-item').length`);
        const openFromRow = async () => {
            await p.evaluate(`document.getElementById('me-agents').click()`);
            await h.eventually(async () => assert.ok(await p.evaluate(`!!document.querySelector('.ovac.open .ovac-list')?.textContent.trim() && !document.querySelector('.ovac.open .ovac-wait')`)), { timeout: 4000 });
        };
        const approve = (id) => p.evaluate(`document.querySelector('.ovac.open .ovac-item[data-id="${id}"] button[data-do="approve"]').click()`);
        const closeX = () => p.evaluate(`document.querySelector('.ovac [data-act="close"]').click()`);
        const settle = (ms) => new Promise((r) => setTimeout(r, ms));
        // The held read reached the server while one item still waited, before the test changes the queue.
        const heard = (n) => h.eventually(() => assert.deepStrictEqual(pageReads.slice(n, n + 1), [1], 'the held read saw the waiting item'), { timeout: 4000 });

        await p.goto(`${origin}/`, { maxMs: 6000 });
        await p.evaluate('loadToday()');
        await until('1 running1 waiting for you', 'loadToday draws the row');
        assert.strictEqual(await nyItems(), 1);

        // From the row: Approve inside the Action Center, then ×. The item leaves the row and Needs you.
        await openFromRow();
        await approve('w1');
        await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.querySelector('.ovac-item[data-id="w1"] button[data-do="approve"]').textContent`), 'Approved'), { timeout: 4000 });
        await closeX();
        await until('1 running', 'closing the Action Center counts the queue again');
        assert.strictEqual(await nyItems(), 0, 'and Needs you lets the approved item go');

        // The ✦ beside the bell opens the same Action Center with its own anchor; Escape closes it.
        state.waiting = ['w2'];
        await p.evaluate(`OpenVibeActionCenter.open({ anchor: document.getElementById('star'), token: () => 'tok', apiBase: API })`);
        await h.eventually(async () => assert.ok(await p.evaluate(`!!document.querySelector('.ovac.open .ovac-item[data-id="w2"]')`)), { timeout: 4000 });
        await p.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
        await until('1 running1 waiting for you', 'closed from the ✦, the row follows too');
        assert.strictEqual(await nyItems(), 1);

        // Approve, then × before the approval has answered: the late "Approved" asks once more.
        state.approveMs = 700;
        await openFromRow();
        await approve('w2');
        await closeX();
        await settle(300);
        assert.strictEqual(await words(), '1 running1 waiting for you', 'the read at × came before the approval landed');
        await until('1 running', 'the approval that answered after × takes the item out');
        state.approveMs = 0;

        // A failed read is not "nothing" and not the old counts; Needs you keeps what it showed.
        state.waiting = ['w3'];
        await openFromRow();
        await closeX();
        await until('1 running1 waiting for you');
        state.fail = true;
        await openFromRow();
        await closeX();
        await until('See what your agents are doing', 'a failed read says so');
        assert.strictEqual(await nyItems(), 1, 'Needs you is not emptied by a failed read');
        state.fail = false;

        // Two closes, the first answer held back: it comes last and is not drawn.
        state.slow = [2000, 0];
        let asked = pageReads.length;
        await openFromRow();
        await closeX();                               // asks while w3 still waits, answers in 2 s
        await heard(asked);
        state.waiting = [];
        await openFromRow();
        await closeX();                               // asks now, answers at once
        await until('1 running');
        await settle(2300);
        assert.strictEqual(await words(), '1 running', 'the older answer that came last is not drawn');
        assert.strictEqual(await nyItems(), 0);

        // A fresh page whose first load is slow: the Action Center closes before it answers; the late load is not drawn.
        state.waiting = ['w4'];
        state.slow = [2000];
        await p.goto(`${origin}/`, { maxMs: 6000 });
        asked = pageReads.length;
        await p.evaluate('loadToday(), 0');
        await heard(asked);
        // The bell loads the Action Center on the ✦'s first click, as here.
        await p.evaluate(`new Promise((ok) => { const s = document.createElement('script'); s.src = '/shared/action-center.js'; s.onload = ok; document.head.appendChild(s); })`);
        state.waiting = [];
        await p.evaluate(`OpenVibeActionCenter.open({ anchor: document.getElementById('star'), token: () => 'tok', apiBase: API })`);
        await settle(300);
        await closeX();
        await until('1 running', 'the close draws the row');
        await settle(2300);
        assert.deepStrictEqual([await words(), await nyItems()], ['1 running', 0], 'the slow first load that answered last is not drawn');
        assert.ok(pageReads.length >= 9, `the page read the queue at each close (${pageReads.length})`);
        console.log('my-agents-refresh-chrome: the Agents row and Needs you follow the queue when the Action Center closes: passed');
    } finally {
        await browser.close();
        server.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
