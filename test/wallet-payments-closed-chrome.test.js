'use strict';
// Payments closed at Billing (the owner, 12-23: "make sure that friendly messaging is elsewhere for payments for now"):
// Add Vibes opens its sheet with Billing's own two sentences in place of the packs and the buy form, and one button
// that closes it and gives the focus back. No error, no dead button, no field to fill. Open again at Billing, the packs
// come back by themselves. Billing not answering: the same closed form in the page's own plain words. A buy refused as
// closed while the sheet was open turns into the same notice. The Vibes, the activity and the cards keep working.
// In the same tab, with no reload (the review of 286c0942): each open reads payments again, so Billing back after an
// outage brings the form back, and Billing's own refusal stays until a fresh read says open (Add Vibes and Add money).
// A purchase whose reply was lost goes again under its own key, so Billing replays it instead of buying twice.
// The notice is the network's one (openvibe-shared/ov-payments-note, Shared #1012): Billing's words with its look, links
// and small print; with no answer, the shared words for it; without that script, the plain sentences as before.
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
const SMALL = 'Your Vibes and Balance stay as they are.';
const UNKNOWN = require('openvibe-shared/ov-payments-note').UNKNOWN;
const PACKS = { bits_per_usd: 100, min_purchase_bits: 100, packages: [{ bits: 500, price_cents: 500 }, { bits: 1000, price_cents: 1000 }] };
const RATES = {
    closed: { ...PACKS, providers: { stripe: false }, payments: { open: false, title: TITLE, message: MESSAGE, note: SMALL } },
    open: { ...PACKS, providers: { stripe: true }, payments: { open: true } },
    none: null,
};
const now = new Date().toISOString();
let mode = 'closed';
let balanceOpen = false;
// The shared notice's script answers 404 (an old or broken /shared): the sheet falls back to its plain sentences.
let noNote = false;
// The Vibes purchase at Billing: 'closed' refuses it as closed; 'lost' makes it and loses the reply; 'ok' answers it.
let buyMode = 'closed';
const keys = [];
const wallet = () => ({
    state: { balance: balanceOpen ? 'open' : 'closed', vibes: 'open' },
    balance: balanceOpen ? { personal: { balance_nano_usd: '50000000000', available_nano_usd: '50000000000' }, projects: [] } : null,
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
    // The rates read now: Billing's answer as Network relays it, or none at all ('none', 'down').
    if (u === '/api/wallet/rates') return RATES[mode] ? sendJson(RATES[mode]) : sendJson({ code: 'billing.rates_unavailable', status: 503 }, 503);
    const refusal = () => sendJson({ code: 'billing.payments_closed', status: 409, error: 'We\u2019re not taking payments yet: OpenVibe is still being built. Nothing was charged.',
        details: { payments: { open: false, title: TITLE, message: MESSAGE } } }, 409);
    if (u === '/api/wallet/vibes/from-balance') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            keys.push(JSON.parse(raw || '{}').idempotency_key);
            // Billing closed payments after the sheet opened: its refusal, as Network relays it.
            if (buyMode === 'closed') return refusal();
            // Billing bought it, and the reply never reached the page.
            if (buyMode === 'lost') return req.socket.destroy();
            return sendJson({ vibes_credit: 2250, replay: keys.length > 1 && keys[keys.length - 2] === keys[keys.length - 1] }, 200);
        });
        return undefined;
    }
    if (u === '/api/wallet/topups') return refusal();
    if (u.startsWith('/api/')) return sendJson({});
    let f = null;
    if (noNote && u === '/shared/ov-payments-note.js') { res.writeHead(404); return res.end(); }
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
    const note = s.querySelector('#w-closed .ov-paynote');
    const titleEl = shown('#w-closed .ov-paynote-title') ? s.querySelector('#w-closed .ov-paynote-title') : s.querySelector('#w-closed-title');
    const messageEl = shown('#w-closed .ov-paynote p') ? s.querySelector('#w-closed .ov-paynote p') : s.querySelector('#w-closed-message');
    return {
        open: s.open,
        closed: shown('#w-closed'),
        note: !!note && shown('#w-closed .ov-paynote'),
        notes: s.querySelectorAll('.ov-paynote').length,
        plain: shown('#w-closed-title') || shown('#w-closed-message'),
        title: shown('#w-closed') ? titleEl.textContent : '',
        message: shown('#w-closed') ? messageEl.textContent : '',
        small: note && note.querySelector('small') ? note.querySelector('small').textContent : null,
        off: note ? [...note.querySelectorAll('.ov-paynote-off li')].map((li) => li.textContent.trim()) : [],
        badge: note && note.querySelector('.ov-paynote-badge') ? note.querySelector('.ov-paynote-badge').getBoundingClientRect().width : 0,
        links: note ? [...note.querySelectorAll('a')].map((a) => ({ text: a.textContent.trim(), href: a.href, h: a.getBoundingClientRect().height })) : [],
        packs: shown('#w-packs'), cardGo: shown('#w-card-go'), tabs: shown('.w-tabs'), balance: shown('#w-panel-balance'),
        input: shown('#w-vibes-input'), cancel: shown('.w-sheet-cancel'),
        buttons: [...s.querySelectorAll('button, a')].filter((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).map((b) => b.textContent.trim()),
        okHeight: ok.height, inside: box.left >= 0 && box.right <= innerWidth + 0.5,
        text: s.innerText,
        titleColor: getComputedStyle(titleEl).color,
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
                assert.ok(s.note && !s.plain, `${at}: the shared notice, not the page's own copy: ${JSON.stringify(s)}`);
                assert.strictEqual(s.small, SMALL, `${at}: Billing's small print too`);
                assert.deepStrictEqual(s.off, ['Cards', 'PayPal', 'Crypto'], `${at}: what is switched off`);
                assert.strictEqual(s.badge, 64, `${at}: the notice's own look (ov-payments-note.css) loaded`);
                assert.deepStrictEqual(s.links.map((l) => [l.text, l.href]), [['Read the code', 'https://github.com/OpenVibers'], ['Report a bug', 'https://openvibe.help/']], `${at}: the notice's two links`);
                assert.ok(s.links.every((l) => l.h >= 44), `${at}: 44 px links: ${JSON.stringify(s.links)}`);
                assert.deepStrictEqual(s.buttons, ['×', 'Read the code', 'Report a bug', 'Got it'], `${at}: close, the notice's links and one button`);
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
                assert.ok(s.note && !s.plain, `${at}: the shared notice for no answer`);
                assert.strictEqual(s.title, UNKNOWN.title, `${at}: the shared words for no answer`);
                assert.strictEqual(s.message, UNKNOWN.message, `${at}: the shared words for no answer`);
                assert.ok(!s.text.includes(TITLE), `${at}: never Billing's words typed here`);
                assert.deepStrictEqual(s.buttons, ['×', 'Got it'], `${at}: one button`);
                assert.ok(s.inside && s.sw <= width, `${at}: no sideways scroll`);
                await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);

                if (width === 390 && scheme === 'dark') {
                    // The pay sheet's call (no withBalance, the Balance tab shown) while closed: the same notice, no tabs.
                    mode = 'closed';
                    s = JSON.parse(await p.evaluate(`window.OVWalletSheets.openVibes({ rates: ${JSON.stringify(RATES.closed)}, bitsPerUsd: 100, balanceNano: '50000000000' }).then(() => ${SHEET})`));
                    assert.ok(s.closed && !s.tabs && !s.balance && s.title === TITLE, `the pay sheet's call shows the notice too: ${JSON.stringify(s)}`);
                    await p.evaluate(`document.getElementById('w-vibes-sheet').close()`);
                    // Open when the sheet opened, closed at Billing before the buy: the refusal turns into the notice.
                    mode = 'open';
                    const openSheet = () => p.evaluate(`window.OVWalletSheets.openVibes({ rates: ${JSON.stringify(RATES.open)}, bitsPerUsd: 100, balanceNano: '50000000000', withBalance: true }).then(() => ${SHEET})`).then(JSON.parse);
                    const fill = () => p.evaluate(`(() => { document.getElementById('w-tab-balance').click(); const i = document.getElementById('w-vibes-input'); i.value = '1000'; i.dispatchEvent(new Event('input')); })()`);
                    const closeSheet = () => p.evaluate(`document.getElementById('w-vibes-sheet').close()`);
                    await openSheet();
                    await fill();
                    assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-buy').disabled`), false, 'the buy button works while open');
                    await p.evaluate(`document.getElementById('w-vibes-buy').click()`);
                    await h.eventually(async () => assert.strictEqual(JSON.parse(await p.evaluate(SHEET)).closed, true));
                    s = JSON.parse(await p.evaluate(SHEET));
                    assert.ok(s.title === TITLE && s.message === MESSAGE && !s.balance && !s.input, `the late refusal shows Billing's words in place of the form: ${JSON.stringify(s)}`);
                    await closeSheet();

                    // The same tab, opened again with the same open snapshot: Billing's refusal stands while no fresh
                    // read says otherwise (here the rates read fails), on this sheet and on the page's Add Vibes.
                    mode = 'down';
                    s = await openSheet();
                    assert.ok(s.closed && s.title === TITLE && !s.balance && !s.input && !s.packs, `a second open after the refusal keeps Billing's words: ${JSON.stringify(s)}`);
                    assert.strictEqual(s.notes, 1, 'drawn again, the sheet holds one notice, never two');
                    await closeSheet();
                    s = await addVibes();
                    assert.ok(s.closed && s.title === TITLE, `the page's Add Vibes keeps the refusal too: ${JSON.stringify(s.buttons)}`);
                    await closeSheet();
                    // A fresh read that says open (Billing open again): the form is back, with no reload.
                    mode = 'open';
                    s = await openSheet();
                    assert.ok(!s.closed && s.tabs && s.packs, `a fresh read after the refusal says open: the form is back: ${JSON.stringify(s.buttons)}`);
                    await closeSheet();

                    // Loaded while Billing did not answer, Billing back: the next open in the same tab shows the packs.
                    mode = 'none';
                    await visit();
                    s = await addVibes();
                    assert.ok(s.closed && s.title === UNKNOWN.title, 'loaded during the outage: closed');
                    await closeSheet();
                    mode = 'open';
                    s = await addVibes();
                    assert.ok(!s.closed && s.packs && s.buttons.includes('Open the packs'), `Billing back, same tab: the packs are back: ${JSON.stringify(s.buttons)}`);
                    await closeSheet();

                    // A purchase made at Billing whose reply was lost, retried as the sheet asks: the same key goes
                    // again (Billing replays it), and only the next purchase has a new one.
                    keys.length = 0;
                    buyMode = 'lost';
                    await openSheet();
                    await fill();
                    await p.evaluate(`document.getElementById('w-vibes-buy').click()`);
                    await h.eventually(async () => assert.match(await p.evaluate(`document.getElementById('w-vibes-state').textContent`), /couldn't confirm/));
                    assert.strictEqual(await p.evaluate(`document.getElementById('w-vibes-buy').disabled`), false, 'the retry is offered');
                    buyMode = 'ok';
                    await p.evaluate(`document.getElementById('w-vibes-buy').click()`);
                    await h.eventually(async () => assert.match(await p.evaluate(`document.getElementById('w-vibes-state').textContent`), /last purchase went through/));
                    assert.ok(keys.length >= 2 && new Set(keys).size === 1, `the retry carries the lost purchase's key: ${JSON.stringify(keys)}`);
                    const retried = keys[0];
                    await fill();
                    await p.evaluate(`document.getElementById('w-vibes-buy').click()`);
                    await h.eventually(async () => assert.ok(keys.length >= 3 && keys[keys.length - 1] !== retried, 'a new purchase, a new key'));
                    await closeSheet();
                    buyMode = 'closed';

                    // Add money, same tab: loaded during the outage it is closed; Billing back, its form returns; Billing's
                    // refusal of a top-up stands while the rates read fails, and goes on a fresh read that says open.
                    balanceOpen = true;
                    mode = 'none';
                    await visit();
                    const ADD = `JSON.stringify((() => { const d = document.getElementById('w-add-dialog'); return { open: d.open,
                        amount: !document.getElementById('w-add-amount').closest('.w-field').hidden, go: !document.getElementById('w-add-go').hidden,
                        lede: d.querySelector('.w-sheet-lede').textContent, state: document.getElementById('w-add-state').textContent }; })())`;
                    const addMoney = async () => {
                        await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-add-money').disabled`), false));
                        await p.evaluate(`document.getElementById('w-add-money').click()`);
                        await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-add-dialog').open`), true));
                        const out = JSON.parse(await p.evaluate(ADD));
                        await p.evaluate(`document.getElementById('w-add-dialog').close()`);
                        return out;
                    };
                    let a = await addMoney();
                    assert.ok(!a.amount && !a.go && a.lede === "Adding Vibes isn't open right now", `Add money during the outage: closed: ${JSON.stringify(a)}`);
                    mode = 'open';
                    a = await addMoney();
                    assert.ok(a.amount && a.go, `Billing back, same tab: Add money's form is back: ${JSON.stringify(a)}`);
                    await p.evaluate(`document.getElementById('w-add-money').click()`);
                    await h.eventually(async () => assert.strictEqual(await p.evaluate(`!document.getElementById('w-add-go').hidden`), true));
                    await p.evaluate(`document.getElementById('w-add-amount').value = '20.00'; document.getElementById('w-add-amount').dispatchEvent(new Event('input')); document.getElementById('w-add-go').click()`);
                    await h.eventually(async () => assert.strictEqual(await p.evaluate(`document.getElementById('w-add-go').hidden`), true));
                    assert.strictEqual(JSON.parse(await p.evaluate(ADD)).lede, TITLE, 'the late top-up refusal shows Billing\'s words');
                    await p.evaluate(`document.getElementById('w-add-dialog').close()`);
                    mode = 'down';
                    a = await addMoney();
                    assert.ok(!a.amount && !a.go && a.lede === TITLE && a.state === MESSAGE, `Add money again after the refusal keeps Billing's words: ${JSON.stringify(a)}`);
                    mode = 'open';
                    a = await addMoney();
                    assert.ok(a.amount && a.go, `a fresh read that says open brings Add money's form back: ${JSON.stringify(a)}`);
                    balanceOpen = false;

                    // The shared notice's script did not load: Billing's two sentences as plain text, one button, and
                    // with no answer the page's own plain words.
                    noNote = true;
                    mode = 'closed';
                    await visit();
                    s = await addVibes();
                    assert.ok(s.closed && !s.note && s.plain && s.title === TITLE && s.message === MESSAGE, `no shared notice: Billing's words in plain text: ${JSON.stringify(s)}`);
                    assert.deepStrictEqual(s.buttons, ['×', 'Got it'], 'no shared notice: close and one button');
                    await closeSheet();
                    mode = 'none';
                    s = await addVibes();
                    assert.ok(s.closed && !s.note && s.title === "Adding Vibes isn't open right now", `no shared notice, no answer: plain words: ${JSON.stringify(s)}`);
                    await closeSheet();
                    noNote = false;

                    // The shared notice throws while it draws: the sheet still opens, with the plain sentences.
                    mode = 'closed';
                    await visit();
                    await p.evaluate(`window.OVPayments.note = () => { throw new Error('broken'); }`);
                    s = await addVibes();
                    assert.ok(s.closed && !s.note && s.plain && s.title === TITLE, `a notice that throws: the plain sentences: ${JSON.stringify(s)}`);
                    await closeSheet();
                }
                await p.close();
            }
        }
        assert.notStrictEqual(painted.get('dark'), painted.get('light'), 'the notice follows the theme (tokens, not fixed colours)');
        console.log('wallet-payments-closed-chrome: closed shows Billing\'s words, open shows the packs, no answer is closed in plain words, 390/1280 dark/light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
