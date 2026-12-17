'use strict';
const assert = require('assert');
const os = require('os');
const http = require('http');
const fs = require('fs');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
if (!h.findChrome()) throw new Error('Chrome is required for wallet-signin-browser');
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');
const page = (query, pathname) => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><script>window.API_BASE='';</script></head><body><p id="login-purpose" hidden></p><script>history.replaceState(null,'',${JSON.stringify(pathname + query)});</script><script src="/login.js"></script></body></html>`;
const server = http.createServer((req, res) => {
    if (req.url === '/login.js') { res.type = 'application/javascript'; res.setHeader('Content-Type', 'application/javascript'); return res.end(js); }
    const [p, q = ''] = req.url.split('?');
    res.setHeader('Content-Type', 'text/html');
    res.end(page(q ? '?' + q : '', p));
});
(async () => {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-wallet-login-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        const ctx = await h.openPage(browser, context, { width: 390, height: 844 });
        for (const [pathname, query, hidden, text] of [
            ['/login', '?return=%2Fwallet', false, 'Sign in to your Wallet.'],
            ['/login', '?return=%2Fmy', true, ''],
            ['/login', '?return=%2Fwallet-export', true, ''],
            ['/reset-password', '?return=%2Fwallet', true, ''],
        ]) {
            await ctx.goto(`http://127.0.0.1:${server.address().port}${pathname}${query}`);
            const got = JSON.parse(await ctx.evaluate(`JSON.stringify({ hidden: document.getElementById('login-purpose').hidden, text: document.getElementById('login-purpose').textContent })`));
            assert.strictEqual(got.hidden, hidden, `${pathname}${query} hidden`);
            if (text) assert.strictEqual(got.text, text);
        }
        await ctx.close();
    } finally { await browser.close(); server.close(); }
})().catch((e) => { console.error(e); process.exit(1); });
