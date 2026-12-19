'use strict';
// The wallet is one currency, your Vibes (D13; the owner 12-09: "account balance is called vibes basically, they're the
// same"). Since Billing #409 a running call is held from your Vibes, so even with pay-as-you-go open the wallet shows
// one money card, no Balance card and no Balance filter; what is held for running work is a line on the Vibes card;
// a held/back pair is one Vibes movement (its float half is not drawn); AI usage reads in Vibes. In real Chrome at
// 390 and 1280 px, with the real page and scripts and a stand-in /api/wallet.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('wallet-vibes-only-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const now = new Date().toISOString();
const DATA = {
    state: { balance: 'open', vibes: 'open' },
    balance: { personal: { balance_nano_usd: '169995679', held_nano_usd: '160000000' } },
    vibes: { credit: 484, scale: 2, bits_per_usd: 100 }, opencoins: 50,
    activity: [
        { id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNP1', at: now, label: 'back from pay-as-you-go use (what it did not cost)', parts: [{ kind: 'balance', amount: '-120000000' }, { kind: 'vibes', amount: 12 }] },
        { id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNP2', at: now, label: 'for AI usage', detail: 'acme/m · 1 request', parts: [{ kind: 'balance', amount: '-30004321' }] },
        { id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNP3', at: now, label: 'held for AI and other pay-as-you-go use', parts: [{ kind: 'balance', amount: '160000000' }, { kind: 'vibes', amount: -16 }] },
    ],
};
let shaky = 0;
let html = fs.readFileSync(path.join(root, 'public/wallet.html'), 'utf8');
html = html.replace('<head>', '<head><script>localStorage.setItem("ov_token","test-token")</script>');
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const sendJson = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u === '/api/auth/me') return sendJson({ user: { id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7', username: 'ana' } });
    if (u === '/api/wallet') {
        // A Vibes read that fails for a moment (Billing restarting): the next `shaky` answers say so, then they are good.
        if (shaky > 0) { shaky -= 1; return sendJson({ ...DATA, vibes: null, state: { ...DATA.state, vibes: 'unavailable' } }); }
        return sendJson(DATA);
    }
    if (u.startsWith('/api/')) return sendJson({});
    let f = null;
    if (u.startsWith('/shared/')) f = path.join(shared, u.slice(8));
    else if (u.startsWith('/js/') || u.startsWith('/css/')) f = path.join(root, 'public', u);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u === '/wallet') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    res.writeHead(404); res.end();
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-vibes-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const p = await h.openPage(browser, context, { width, height: 1000 });
            await p.goto(`http://127.0.0.1:${server.address().port}/wallet`, { maxMs: 8000 });
            await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-amount').textContent`), '4.84'), { timeout: 6000 });
            const f = JSON.parse(await p.evaluate(`JSON.stringify({
                balanceCard: document.querySelector('.w-card--balance').hidden,
                balanceChip: document.querySelector('.w-chip[data-filter="balance"]').hidden,
                vibes: document.getElementById('w-vibes-amount').textContent,
                line: document.getElementById('w-vibes-line').textContent,
                note: document.getElementById('w-vibes-note').textContent,
                sub: document.getElementById('w-activity-sub').textContent,
                rows: [...document.querySelectorAll('#w-activity .w-act')].map((li) => ({ label: li.querySelector('.w-act-label').textContent, amt: li.querySelector('.w-act-amt').textContent, detail: li.querySelector('.w-act-detail').textContent })),
                page: document.body.innerText,
                sw: document.documentElement.scrollWidth,
            })`));
            assert.strictEqual(f.balanceCard, true, `${width}: no Balance card, even with pay-as-you-go open`);
            assert.strictEqual(f.balanceChip, true, `${width}: no Balance filter`);
            assert.strictEqual(f.vibes, '4.84', `${width}: the Vibes at par`);
            assert.ok(f.line.startsWith('$4.84 of credit.'), `${width}: the Vibes say what they are worth in credit: ${f.line}`);
            assert.match(f.note, /^0\.16 Vibes are held for AI/, `${width}: what is held, in Vibes: ${f.note}`);
            assert.strictEqual(f.sub, 'Every movement in your Vibes.');
            const held = f.rows.find((r) => /^held for AI/.test(r.label));
            assert.ok(held && /−0\.16 Vibes/.test(held.amt) && !/\$/.test(held.amt), `${width}: held is one Vibes movement: ${JSON.stringify(held)}`);
            const ai = f.rows.find((r) => r.label === 'for AI usage');
            assert.ok(ai && /0\.030004321 Vibes/.test(ai.amt) && !/\$/.test(ai.amt), `${width}: AI usage reads in Vibes: ${JSON.stringify(ai)}`);
            assert.ok(f.rows.every((r) => !/Balance/.test(r.detail)), `${width}: no row says Balance`);
            assert.ok(!/\bBalance\b/.test(f.page.replace(/Balance is not open|Balance isn't open/g, '')), `${width}: the page never says Balance`);
            assert.ok(f.sw <= width, `${width}: no sideways scroll (${f.sw})`);
            await p.close();
        }
        {
            // The owner (12-11): "Your Vibes couldn't load" after going Back, and nothing tried again. A read that fails
            // once is asked again by itself and the Vibes appear, with no "couldn't load" on the way.
            shaky = 1;
            const p = await h.openPage(browser, context, { width: 390, height: 1000 });
            await p.goto(`http://127.0.0.1:${server.address().port}/wallet`, { maxMs: 8000 });
            await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-amount').textContent`), '4.84'), { timeout: 6000 });
            assert.ok(!/couldn't load/.test(await p.evaluate(`document.body.innerText`)), 'no failure shown for a read that came back');
            assert.strictEqual(shaky, 0);
            await p.close();
        }
        console.log('wallet-vibes-only-chrome: one money card, held in Vibes, held/back once, AI usage in Vibes, at 390 and 1280');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
