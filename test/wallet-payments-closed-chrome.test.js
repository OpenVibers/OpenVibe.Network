'use strict';
// Payments closed at Billing (the owner, 12-23: "make sure that friendly messaging is elsewhere for payments for now"):
// Add Vibes opens its sheet with Billing's own two sentences in place of the packs and the buy form, and one button
// that closes it and gives the focus back. No error, no dead button, no field to fill. Open again at Billing, the packs
// come back by themselves. Billing not answering: the same closed form in the page's own plain words. A buy refused as
// closed while the sheet was open turns into the same notice. The Vibes, the activity and the cards keep working.
// In real Chrome at 390 and 1280 px, dark and light, with the real page and scripts and a stand-in /api/wallet.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('wallet-payments-closed-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const TITLE = 'We\u2019re not taking your money yet';
const MESSAGE = 'OpenVibe is open source and still being built. We\u2019ll turn payments on when it\u2019s worth paying for.';
const PACKS = { bits_per_usd: 100, min_purchase_bits: 100, packages: [{ bits: 500, price_cents: 500 }, { bits: 1000, price_cents: 1000 }] };
const RATES = {
    closed: { ...PACKS, providers: { stripe: false }, payments: { open: false, title: TITLE, message: MESSAGE } },
    open: { ...PACKS, providers: { stripe: true }, payments: { open: true } },
    none: null,
};
const now = new Date().toISOString();
let mode = 'closed';
const wallet = () => ({
    state: { balance: 'closed', vibes: 'open' }, balance: null,
    vibes: { credit: 1250, scale: 0, bits_per_usd: 100 }, opencoins: 50,
    activity: [{ id: 'txn_01JAB2C3D4E5F6G7H8J9K0MNP1', at: now, label: 'for a tip to ana', parts: [{ kind: 'vibes', amount: -50 }] }],
    rates: RATES[mode],
});
let html = fs.readFileSync(path.join(root, 'public/wallet.html'), 'utf8');
html = html.replace('<head>', '<head><script>localStorage.setItem("ov_token","test-token")</script>');
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const sendJson = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u === '/api/auth/me') return sendJson({ user: { id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7', username: 'ana' } });
    if (u === '/api/wallet') return sendJson(wallet());
    if (u === '/api/wallet/vibes/from-balance') {
        // Billing closed payments after the sheet opened: its refusal, as Network relays it.
        return sendJson({ code: 'billing.payments_closed', status: 409, error: 'We\u2019re not taking payments yet: OpenVibe is still being built. Nothing was charged.',
            details: { payments: { open: false, title: TITLE, message: MESSAGE } } }, 409);
    }
    if (u.startsWith('/api/')) return sendJson({});
    let f = null;
    if (u.startsWith('/shared/')) f = path.join(shared, u.slice(8));
    else if (u.startsWith('/js/') || u.startsWith('/css/')) f = path.join(root, 'public', u);
    if (f && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200, { 'content-type': type(f) }); return res.end(fs.readFileSync(f)); }
    if (u === '/wallet') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
    res.writeHead(404); res.end();
});

const SHEET = `JSON.stringify((() => {
    const s = document.getElementById('w-vibes-sheet');
    const shown = (sel) => { const e = s.querySelector(sel); if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const ok = s.querySelector('#w-closed-ok').getBoundingClientRect();
    const box = s.getBoundingClientRect();
    return {
        open: s.open,
        closed: shown('#w-closed'),
        title: s.querySelector('#w-closed-title').textContent,
        message: s.querySelector('#w-closed-message').textContent,
        packs: shown('#w-packs'), cardGo: shown('#w-card-go'), tabs: shown('.w-tabs'), balance: shown('#w-panel-balance'),
        input: shown('#w-vibes-input'), cancel: shown('.w-sheet-cancel'),
        buttons: [...s.querySelectorAll('button, a')].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((b) => b.textContent.trim()),
        okHeight: ok.height, inside: box.left >= 0 && box.right <= innerWidth + 0.5,
        text: s.innerText,
        titleColor: getComputedStyle(s.querySelector('#w-closed-title')).color,
        sheetBg: getComputedStyle(s).backgroundColor,
        sw: document.documentElement.scrollWidth,
    };
})())`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-closed-'));
    const browser = await h.launch({ tmpDir: tmp });
    const painted = new Map();
    try {
        for (const width of [390, 1280]) {
            for (const scheme of ['dark', 'light']) {
                const at = `${width} ${scheme}`;
                const context = await browser.newContext();
                const p = await h.openPage(browser, context, { width, height: 900 });
                await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] });
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "localStorage.setItem('ov_display',JSON.stringify({scheme:'auto',at:Date.now()}));" });
                const visit = async () => {
                    await p.goto(`${base}/wallet`, { maxMs: 8000 });
                    await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-get-vibes').disabled`), false), { timeout: 6000 });
                };
                const addVibes = async () => {
                    await p.evaluate(`document.getElementById('w-get-vibes').focus(), document.getElementById('w-get-vibes').click()`);
                    await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-sheet').open`), true));
                    return JSON.parse(await p.evaluate(SHEET));
                };

                // Closed: Billing's own two sentences in place of the form, one button, nothing to fill in.
                mode = 'closed';
                await visit();
                const card = JSON.parse(await p.evaluate(`JSON.stringify({
                    vibes: document.getElementById('w-vibes-amount').textContent,
                    btn: document.getElementById('w-get-vibes').textContent,
                    rows: document.querySelectorAll('#w-activity .w-act').length,
                    banner: document.getElementById('w-banner').hidden,
                })`));
                assert.deepStrictEqual(card, { vibes: '1,250', btn: 'Add Vibes', rows: 1, banner: true }, `${at}: the Vibes, the activity and a live Add Vibes button keep working`);
                let s = await addVibes();
                assert.ok(s.closed, `${at}: the notice shows`);
                assert.strictEqual(s.title, TITLE, `${at}: Billing's title as it is`);
                assert.strictEqual(s.message, MESSAGE, `${at}: Billing's message as it is`);
                assert.deepStrictEqual([s.packs, s.cardGo, s.tabs, s.balance, s.input, s.cancel], [false, false, false, false, false, false], `${at}: no packs, no buy form, no second button`);
                assert.deepStrictEqual(s.buttons, ['×', 'Got it'], `${at}: close and one button`);
                assert.ok(!/error|couldn't|could not|opening soon|\$\d/i.test(s.text), `${at}: no error and no price to pay: ${s.text}`);
                assert.ok(s.okHeight >= 44, `${at}: a 44 px target (${s.okHeight})`);
                assert.ok(s.inside && s.sw <= width, `${at}: no sideways scroll (${s.sw})`);
                assert.notStrictEqual(s.titleColor, s.sheetBg, `${at}: the title reads on the sheet`);
                assert.strictEqual(await p.evaluate(`document.documentElement.getAttribute('data-theme-mode')`), scheme, `${at}: the page paints ${scheme}`);
                painted.set(scheme, s.titleColor);
                await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.activeElement && document.activeElement.id`), 'w-closed-ok'));
                await p.evaluate(`document.getElementById('w-closed-ok').click()`);
                assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-sheet').open`), false, `${at}: Got it closes the sheet`);
                assert.strictEqual(await p.evaluate(`document.activeElement && document.activeElement.id`), 'w-get-vibes', `${at}: the focus goes back to Add Vibes`);

                // Open again at Billing: the packs come back by themselves, with no notice.
                mode = 'open';
                await visit();
                s = await addVibes();
                assert.ok(!s.closed && s.packs && s.cardGo, `${at}: open, the packs are back: ${JSON.stringify(s.buttons)}`);
                assert.ok(s.buttons.includes('Open the packs'), `${at}: the buy form is back`);
                await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);

                // Billing not answering: the closed form, in plain words.
                mode = 'none';
                await visit();
                s = await addVibes();
                assert.ok(s.closed && !s.packs && !s.input, `${at}: no answer is closed`);
                assert.strictEqual(s.title, "Adding Vibes isn't open right now", `${at}: plain words`);
                assert.ok(!s.text.includes(TITLE), `${at}: never Billing's words typed here`);
                assert.deepStrictEqual(s.buttons, ['×', 'Got it'], `${at}: one button`);
                assert.ok(s.inside && s.sw <= width, `${at}: no sideways scroll`);
                await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);

                if (width === 390 && scheme === 'dark') {
                    // The pay sheet's call (no withBalance, the Balance tab shown) while closed: the same notice, no tabs.
                    s = JSON.parse(await p.evaluate(`(window.OVWalletSheets.openVibes({ rates: ${JSON.stringify(RATES.closed)}, bitsPerUsd: 100, balanceNano: '50000000000' }), ${SHEET})`));
                    assert.ok(s.closed && !s.tabs && !s.balance && s.title === TITLE, `the pay sheet's call shows the notice too: ${JSON.stringify(s)}`);
                    await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);
                    // Open when the sheet opened, closed at Billing before the buy: the refusal turns into the notice.
                    await p.evaluate(`window.OVWalletSheets.openVibes({ rates: ${JSON.stringify(RATES.open)}, bitsPerUsd: 100, balanceNano: '50000000000', withBalance: true })`);
                    await p.evaluate(`document.getElementById('w-tab-balance').click(); const i = document.getElementById('w-vibes-input'); i.value = '1000'; i.dispatchEvent(new Event('input'));`);
                    assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-buy').disabled`), false, 'the buy button works while open');
                    await p.evaluate(`document.getElementById('w-vibes-buy').click()`);
                    await h.eventually(async () => assert.strictEqual(JSON.parse(await p.evaluate(SHEET)).closed, true));
                    s = JSON.parse(await p.evaluate(SHEET));
                    assert.ok(s.title === TITLE && s.message === MESSAGE && !s.balance && !s.input, `the late refusal shows Billing's words in place of the form: ${JSON.stringify(s)}`);
                    await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);
                }
                await p.close();
            }
        }
        assert.notStrictEqual(painted.get('dark'), painted.get('light'), 'the notice follows the theme (tokens, not fixed colours)');
        console.log('wallet-payments-closed-chrome: closed shows Billing\'s words, open shows the packs, no answer is closed in plain words, 390/1280 dark/light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
