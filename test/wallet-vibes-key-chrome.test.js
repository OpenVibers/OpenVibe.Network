'use strict';
// Get Vibes with Balance keeps one key for each account until a purchase under it is known to be made (the plan's
// follow-up to #1708): a buy whose reply was lost, then refused for something Billing checks before the key (an amount
// too small, payments closed for another amount), then asked again, is replayed by Billing and never bought twice.
// Another account buying in between neither takes nor drops the first account's key. A purchase that is known to be
// made ends the key, so the next one is a new purchase.
// In real Chrome with the real page and scripts, and a stand-in Billing that checks in Billing's order
// (OpenVibe.Billing server/ops/balance.js buyVibes: the payments gate with its replay, the switch, the minimum, then
// the key) and counts what it really bought.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('wallet-vibes-key-chrome: skipped (no Chrome)');
    process.exit(0);
}
const root = path.join(__dirname, '..');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const RATES = { bits_per_usd: 100, min_purchase_bits: 100, packages: [{ bits: 1000, price_cents: 1000 }], providers: { stripe: true }, payments: { open: true } };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tokenOf = (sub) => `${b64({ alg: 'none' })}.${b64({ sub })}.sig`;
const ANA = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP7';
const BEN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNP8';

// The stand-in Billing: what it bought (one row per key), and how it answers now.
const billing = { open: true, lose: false, rows: new Map(), bought: [], keys: [] };
const subOf = (req) => {
    try { return JSON.parse(Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').split('.')[1], 'base64url').toString()).sub; } catch { return null; }
};
function buyVibes(sub, vibes, key) {
    const row = billing.rows.get(key);
    const same = row && row.sub === sub && row.vibes === vibes;
    if (!billing.open) {
        if (same) return [200, { vibes, replay: true, vibes_credit: 2250 }];
        return [409, { code: 'billing.payments_closed', status: 409, details: { payments: { open: false, title: 'Closed for now', message: 'Nothing was charged.' } } }];
    }
    if (vibes < RATES.min_purchase_bits) return [422, { code: 'billing.amount_too_small', status: 422 }];
    if (row && !same) return [409, { code: 'billing.idempotency_key_reused', status: 409 }];
    if (row) return [200, { vibes, replay: true, vibes_credit: 2250 }];
    billing.rows.set(key, { sub, vibes });
    billing.bought.push({ sub, vibes });
    return [201, { vibes, replay: false, vibes_credit: 2250 }];
}

let html = fs.readFileSync(path.join(root, 'public/wallet.html'), 'utf8');
html = html.replace('<head>', `<head><script>localStorage.setItem("ov_token",${JSON.stringify(tokenOf(ANA))})</script>`);
const type = (f) => (f.endsWith('.css') ? 'text/css' : f.endsWith('.js') ? 'application/javascript' : f.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream');
const server = http.createServer((req, res) => {
    const u = req.url.split('?')[0];
    const sendJson = (o, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u === '/api/auth/me') return sendJson({ user: { id: subOf(req), username: 'ana' } });
    if (u === '/api/wallet') {
        return sendJson({
            state: { balance: 'open', vibes: 'open' },
            balance: { personal: { balance_nano_usd: '500000000000', available_nano_usd: '500000000000' }, projects: [] },
            vibes: { credit: 1250, scale: 0, bits_per_usd: 100 }, opencoins: 0, activity: [], rates: RATES,
        });
    }
    if (u === '/api/wallet/rates') return sendJson({ ...RATES, payments: billing.open ? { open: true } : { open: false, title: 'Closed for now', message: 'Nothing was charged.' } });
    if (u === '/api/wallet/vibes/from-balance') {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const b = JSON.parse(raw || '{}');
            billing.keys.push({ sub: subOf(req), key: b.idempotency_key });
            const [status, body] = buyVibes(subOf(req), Number(b.vibes), String(b.idempotency_key));
            // Billing bought it, and Network gave up waiting for its reply (server/wallet/routes.js answers 502).
            if (billing.lose && status === 201) return sendJson({ error: 'billing.unavailable', detail: 'the Vibes purchase is unavailable' }, 502);
            return sendJson(body, status);
        });
        return undefined;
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
    const base = `http://127.0.0.1:${server.address().port}`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-key-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const p = await h.openPage(browser, context, { width: 390, height: 900 });
        await p.goto(`${base}/wallet`, { maxMs: 8000 });
        await h.eventually(async () => assert.ok(await p.evaluate(`!!window.OVWalletSheets && !!window.OVWallet`)), { timeout: 6000 });

        const state = () => p.evaluate(`document.getElementById('w-vibes-state').textContent`);
        const reset = () => { billing.open = true; billing.lose = false; billing.rows.clear(); billing.bought.length = 0; billing.keys.length = 0; };
        const signIn = (sub) => p.evaluate(`localStorage.setItem('ov_token', ${JSON.stringify(tokenOf(sub))})`);
        const openSheet = async () => {
            await p.evaluate(`window.OVWalletSheets.close()`);
            await p.evaluate(`window.OVWalletSheets.openVibes({ rates: ${JSON.stringify(RATES)}, bitsPerUsd: 100, balanceNano: '500000000000', withBalance: true })`);
            await p.evaluate(`document.getElementById('w-tab-balance').click()`);
        };
        // Type an amount and press "Get … Vibes"; wait for the answer (the busy state ends).
        const buy = async (vibes, { twice = false } = {}) => {
            const sent = billing.keys.length;
            await p.evaluate(`(() => { const i = document.getElementById('w-vibes-input'); i.value = '${vibes}'; i.dispatchEvent(new Event('input'));
                const b = document.getElementById('w-vibes-buy'); b.click(); ${twice ? 'b.click();' : ''} })()`);
            await h.eventually(async () => assert.ok(billing.keys.length > sent && await p.evaluate(`document.getElementById('w-vibes-state').dataset.busy`) === '0'), { timeout: 6000 });
            return state();
        };

        // 1. Lost, then an amount Billing refuses before it reads the key, then the amount again: replayed, not bought twice.
        reset();
        await openSheet();
        billing.lose = true;
        assert.match(await buy(1000), /couldn't confirm/, 'a lost reply is said as not confirmed');
        billing.lose = false;
        assert.match(await buy(50), /not offered/, 'too small is refused');
        assert.match(await buy(1000), /last purchase went through/, 'the retry is replayed: said as the earlier purchase');
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }], `bought once, not twice: ${JSON.stringify(billing.keys)}`);
        assert.strictEqual(new Set(billing.keys.map((k) => k.key)).size, 1, 'one key for the three asks');

        // 2. Lost, then payments closed for another amount (Billing's gate refuses it before the key), then open again
        // and the amount again: replayed, not bought twice.
        reset();
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        billing.open = false;
        await buy(2000);
        assert.strictEqual(await p.evaluate(`!document.getElementById('w-closed').hidden`), true, 'the closed notice takes the form\'s place');
        billing.open = true;
        await openSheet();
        assert.strictEqual(await p.evaluate(`document.getElementById('w-closed').hidden`), true, 'a fresh read says open: the form is back');
        await buy(1000);
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }], `bought once across the closed refusal: ${JSON.stringify(billing.keys)}`);

        // 3. Ana's buy lost, Ben signs in and buys, Ana back: Ana's retry carries Ana's key.
        reset();
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        await signIn(BEN);
        await openSheet();
        assert.match(await buy(500), /500 Vibes added/, 'Ben buys his own');
        await signIn(ANA);
        await openSheet();
        await buy(1000);
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }, { sub: BEN, vibes: 500 }], `Ana bought once, Ben once: ${JSON.stringify(billing.keys)}`);
        const anaKeys = billing.keys.filter((k) => k.sub === ANA).map((k) => k.key);
        assert.ok(anaKeys.length === 2 && anaKeys[0] === anaKeys[1], 'Ana\'s retry is under her first key');
        assert.ok(!anaKeys.includes(billing.keys.find((k) => k.sub === BEN).key), 'Ben never gets Ana\'s key');

        // 4. Lost, then another amount: Billing says the key was used, the sheet says it went through, and the next
        // press is a new purchase.
        reset();
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        assert.match(await buy(2000), /last purchase went through/, 'another amount under a made key: it went through');
        assert.strictEqual(billing.bought.length, 1, 'nothing more bought');
        assert.match(await buy(2000), /2,000 Vibes added/, 'pressed again, a new purchase');
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }, { sub: ANA, vibes: 2000 }]);

        // 5. A purchase answered ends its key: the same amount again is bought again. A double press sends one ask.
        reset();
        await openSheet();
        assert.match(await buy(1000, { twice: true }), /1,000 Vibes added/);
        assert.strictEqual(billing.keys.length, 1, 'a double press sends one ask');
        await buy(1000);
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }, { sub: ANA, vibes: 1000 }], 'a purchase known to be made ends its key');
        assert.notStrictEqual(billing.keys[0].key, billing.keys[1].key, 'the next purchase has a new key');

        // 6. Lost, then the page reloaded (the person presses F5 on "couldn't confirm"): the same key goes again from
        // this tab's sessionStorage, and Billing replays it. Another account after the reload neither gets nor drops it.
        const reload = async () => {
            await p.goto(`${base}/wallet`, { maxMs: 8000 });
            await h.eventually(async () => assert.ok(await p.evaluate(`!!window.OVWalletSheets && !!window.OVWallet`)), { timeout: 6000 });
        };
        const stored = (sub) => p.evaluate(`sessionStorage.getItem(${JSON.stringify(`ov_wallet_vibes_key:${sub}`)})`);
        reset();
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        assert.strictEqual(await stored(ANA), billing.keys[0].key, 'the open key is kept in this tab');
        await reload();
        await signIn(BEN);
        await openSheet();
        await buy(500);
        await signIn(ANA);
        await openSheet();
        assert.match(await buy(1000), /last purchase went through/, 'the retry after a reload is replayed: said as the earlier purchase');
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }, { sub: BEN, vibes: 500 }], `bought once across the reload: ${JSON.stringify(billing.keys)}`);
        assert.strictEqual(billing.keys[2].key, billing.keys[0].key, 'the retry after a reload is under the first key');
        assert.notStrictEqual(billing.keys[1].key, billing.keys[0].key, 'Ben never gets Ana\'s key');
        assert.strictEqual(await stored(ANA), null, 'a purchase known to be made ends the stored key');
        assert.strictEqual(await stored(BEN), null, 'Ben\'s made purchase ends his');

        // 7. A stored value Network would refuse (left by anything else) is never sent: a new key, and it is bought.
        reset();
        await p.evaluate(`sessionStorage.setItem('ov_wallet_vibes_key:${ANA}', 'bad key!')`);
        await reload();
        await openSheet();
        assert.match(await buy(1000), /1,000 Vibes added/);
        assert.match(billing.keys[0].key, /^[A-Za-z0-9._:-]{8,128}$/, 'a key Network takes');

        // 8. Lost, reloaded (the Vibes read after it show the purchase made), and the same pack bought again: the stored
        // key goes again and Billing replays the old purchase, buying nothing. The sheet says the last purchase went
        // through, never "1,000 Vibes added", and the next press is a new purchase.
        reset();
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        await reload();
        await openSheet();
        const replayed = await buy(1000);
        assert.strictEqual(billing.bought.length, 1, 'Billing replayed: nothing more bought');
        assert.doesNotMatch(replayed, /Vibes added/, 'a replay is never said as Vibes added now');
        assert.match(replayed, /last purchase went through/);
        assert.strictEqual(await stored(ANA), null, 'the replayed key is no longer kept');
        assert.match(await buy(1000), /1,000 Vibes added/, 'pressed again, a new purchase');
        assert.strictEqual(billing.bought.length, 2);
        assert.notStrictEqual(billing.keys[2].key, billing.keys[0].key, 'under a new key');

        // 9. The storage can't be read or written (private mode): the key is kept in memory, as before.
        reset();
        await p.evaluate(`void Object.defineProperty(window, 'sessionStorage', { configurable: true, get() { throw new Error('denied'); } })`);
        await openSheet();
        billing.lose = true;
        await buy(1000);
        billing.lose = false;
        assert.match(await buy(1000), /last purchase went through/, 'the retry is replayed: said as the earlier purchase');
        assert.deepStrictEqual(billing.bought, [{ sub: ANA, vibes: 1000 }], 'bought once without storage');
        assert.strictEqual(billing.keys[0].key, billing.keys[1].key);

        await p.close();
        console.log('wallet-vibes-key-chrome: one key per account until a purchase is known to be made; refusals, closed payments, a reload and another account never buy twice');
    } finally { await browser.close(); server.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
