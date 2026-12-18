'use strict';

// Real Chrome, synthetic accounts, and two loopback-resolved HTTPS origins. No OpenVibe service is contacted.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const express = require('express');
const jwt = require('jsonwebtoken');
const h = require('openvibe-shared/browser-harness');
const { createSsoClient } = require('openvibe-sdk/sso');
const { createMyRoutes } = require('../server/my/routes');
const { ssoTargets } = require('../server/auth/sso-targets');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('my-fanout-chrome: skipped (no Chrome)');
    process.exit(0);
}

const ROOT = path.join(__dirname, '..');
const NETWORK = 'https://openvibe.network';
const MY = 'https://openvibe.my';
const tls = {
    key: fs.readFileSync(path.join(__dirname, 'fixtures', 'connect-key.pem')),
    cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'connect-cert.pem')),
};
const listen = (server) => new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const close = (server) => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
const cookie = (req, name) => String(req.headers.cookie || '').split(/;\s*/).some(value => value.startsWith(name + '='));

(async () => {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const access = jwt.sign({ sub: 7, id: 7, subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ', username: 'fixture', role: 'user' },
        rsa.privateKey, { algorithm: 'RS256', issuer: NETWORK, audience: ['openvibe.network'], expiresIn: '1h' });
    const revocations = [];
    const fake = http.createServer(async (req, res) => {
        if (req.method !== 'POST' || req.url !== '/oauth/revoke') { res.writeHead(404).end(); return; }
        let body = '';
        for await (const chunk of req) body += chunk;
        const data = JSON.parse(body);
        revocations.push(data.token === 'fixture-refresh');
        res.setHeader('Content-Type', 'application/json');
        res.end('{"ok":true}');
    });
    await listen(fake);
    const app = express();
    const requests = [];
    let acknowledgments = 0, returns = 0, retainedAtReturn = null;
    app.use((req, _res, next) => {
        if (req.hostname === 'openvibe.my' && ['/sso/fanout-hop', '/auth/logout', '/sso/fanout-hop/complete'].includes(req.path)) {
            requests.push([req.path, cookie(req, 'ov_refresh')]);
        }
        next();
    });
    app.get('/_start-fixture', (req, res) => {
        if (req.hostname === 'openvibe.my') {
            res.cookie('ov_token', access, { secure: true, path: '/', sameSite: 'lax' });
            res.cookie('ov_refresh', 'fixture-refresh', { secure: true, httpOnly: true, path: '/auth', sameSite: 'lax' });
        } else {
            res.cookie('ov_token', 'fixture-network-session', { secure: true, path: '/', sameSite: 'lax' });
            res.cookie('ov_sso', 'fixture-network-sso', { secure: true, httpOnly: true, path: '/', sameSite: 'lax' });
        }
        res.type('html').send('<title>Local fixture credentials</title>');
    });
    const sso = createSsoClient({
        site: 'my', baseUrl: MY, networkUrl: NETWORK, networkInternalUrl: 'http://127.0.0.1:' + fake.address().port,
        clientId: 'my', clientSecret: 'fixture-client-secret', redirectUri: MY + '/auth/callback', issuer: NETWORK,
        audience: ['openvibe.network', 'openvibe.my'], publicKey: rsa.publicKey.export({ type: 'spki', format: 'pem' }),
        secureCookies: true, log: { log() {}, warn() {}, error() {} },
    });
    app.use(await createMyRoutes({ sso, config: { my: { baseUrl: MY } } }));
    app.get('/api/sso/targets', (_req, res) => res.json({ targets: ssoTargets({}).filter(t => t.id === 'my') }));
    app.post('/api/auth/logout', (_req, res) => {
        if (++acknowledgments === 1) return res.status(503).json({ ok: false });
        res.clearCookie('ov_sso', { secure: true, httpOnly: true, path: '/', sameSite: 'lax' });
        return res.json({ ok: true });
    });
    app.get('/sso/fanout', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'sso-fanout.html')));
    app.get('/js/my-fanout-complete.js', (_req, res) => res.sendFile(path.join(ROOT, 'public', 'js', 'my-fanout-complete.js')));
    app.get('/_return-fixture', (req, res) => { returns++; retainedAtReturn = cookie(req, 'ov_sso'); res.type('html').send('<title>Returned</title>'); });

    const web = https.createServer(tls, app);
    // Keep the canonical HTTPS origins in Chrome, but send both only to the local
    // fixture. The test proxy deliberately denies every other destination.
    const proxy = http.createServer((_req, res) => res.writeHead(403).end());
    proxy.on('connect', (req, client, head) => {
        if (!['openvibe.my:443', 'openvibe.network:443'].includes(req.url)) {
            // CONNECT hands us the raw socket, even for a denied request. Chrome can
            // cancel its speculative connection before it reads the denial.
            client.on('error', (err) => {
                if (err.code !== 'ECONNRESET') throw err;
            });
            client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
            return;
        }
        const upstream = net.connect(web.address().port, '127.0.0.1', () => {
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head.length) upstream.write(head);
            client.pipe(upstream).pipe(client);
        });
        client.on('close', () => upstream.destroy());
        client.on('error', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        upstream.on('error', () => client.destroy());
    });
    let browser;
    try {
        await listen(web);
        await listen(proxy);
        browser = await h.launch({ args: ['--disable-background-networking',
            '--proxy-server=http://127.0.0.1:' + proxy.address().port, '--ignore-certificate-errors'] });
        const ctx = await browser.newContext();
        const page = await h.openPage(browser, ctx, { width: 390, height: 844 });
        await page.send('Security.setIgnoreCertificateErrors', { ignore: true });
        await page.goto(NETWORK + '/_start-fixture');
        assert.equal(await page.evaluate('document.title'), 'Local fixture credentials', JSON.stringify(page.state.doc));
        await page.goto(MY + '/_start-fixture');
        assert.equal(await page.evaluate('document.title'), 'Local fixture credentials', JSON.stringify(page.state.doc));
        await page.evaluate("localStorage.setItem('ov_token','fixture'); localStorage.setItem('keep-theme','yes');");
        await page.send('Page.navigate', { url: NETWORK + '/sso/fanout?action=logout&next=%2F_return-fixture' });
        await h.eventually(async () => {
            assert.equal(acknowledgments, 1);
            assert.equal(await page.evaluate("document.getElementById('skip')?.textContent"), 'Retry Network sign-out');
        }, { timeout: 12000 });
        assert.deepEqual(requests, [['/sso/fanout-hop', false], ['/auth/logout', true], ['/sso/fanout-hop/complete', false]]);
        assert.deepEqual(revocations, [true], 'the real browser delivered its scoped cookie to the normal SDK logout');
        assert.equal(returns, 0, 'an unsuccessful local acknowledgment never returns to the original page');
        assert.match(await page.evaluate("document.getElementById('note').textContent"), /My confirmed sign-out.*Network did not confirm/);
        await page.evaluate("document.getElementById('skip').click()");
        await h.eventually(() => assert.equal(returns, 1), { timeout: 5000 });
        assert.equal(acknowledgments, 2);
        assert.equal(retainedAtReturn, false, 'only return after the server actually clears the HttpOnly cookie');
        await page.goto(MY + '/auth/me');
        assert.equal(JSON.parse(await page.evaluate('document.body.textContent')).user, null);
        assert.strictEqual(await page.evaluate("localStorage.getItem('ov_token')"), null);
        assert.strictEqual(await page.evaluate("localStorage.getItem('keep-theme')"), 'yes');
        await ctx.dispose();
        // The shared harness's close() forcibly stops Chrome. Let Chrome complete its
        // own DevTools shutdown first, rather than interrupting the socket handshake.
        await browser.send('Browser.close', {}, undefined, 5000);
        await h.eventually(() => assert.ok(browser.closed, 'Chrome disconnected after Browser.close'), { timeout: 5000 });
    } finally {
        await browser?.close();
        await close(proxy);
        await close(web);
        await close(fake);
    }
    console.log('my-fanout-chrome: real separate origins; SDK refresh revocation, truthful 503 retry, HttpOnly clear before return');
})().catch(err => { console.error(err); process.exitCode = 1; });
