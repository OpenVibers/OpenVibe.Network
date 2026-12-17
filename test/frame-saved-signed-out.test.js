'use strict';
// /api/frame/saved/state for a signed-out page: the read that tells a page which of its items are saved answers an
// empty list instead of 401 (12-17: 12,387 crawler requests and 28,594 in all were refused in a week, each with a
// console error). Only that read: the list, the save and the delete still answer 401, the wallet still does, a
// signed-in read still goes upstream with the person's token (or their Network cookie, never the cookie itself), a
// signed-out read asks upstream nothing, and nothing is kept between the two.
//   node --import ./test/helpers/pg-preload.mjs test/frame-saved-signed-out.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');

const TOKEN = 'Bearer abcdefghijklmnop.qrstu';
const COOKIE_TOKEN = 'abcdefghijklmnop.qrstu';
const KEYS = 'openvibe.news|brief|1234,openvibe.wiki|page|Geese';

(async () => {
    const asked = [];
    let down = false;
    const upstream = http.createServer((req, res) => {
        asked.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', cookie: req.headers.cookie || '' });
        if (down) { res.statusCode = 503; return res.end('{"error":"down"}'); }
        const u = new URL(req.url, 'http://x');
        res.setHeader('content-type', 'application/json');
        if (u.pathname === '/api/v1/me/saved/state') return res.end(JSON.stringify({ saved: u.searchParams.get('keys') ? ['openvibe.news|brief|1234'] : [] }));
        if (u.pathname === '/api/v1/me/saved' && req.method === 'GET') return res.end(JSON.stringify({ items: [], next: null }));
        res.statusCode = 404;
        return res.end('{"error":"no route"}');
    });
    await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
    const svc = await createFrameService(getDb(), { services: { network: { internalUrl: `http://127.0.0.1:${upstream.address().port}` } } }, null);
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use('/api/frame', svc.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/frame`;
    const call = async (method, p, headers = {}, body) => {
        const r = await fetch(base + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, text: await r.text(), type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', vary: r.headers.get('vary') || '', cors: r.headers.get('access-control-allow-origin') || '' };
    };
    try {
        // Signed out, with the keys a page asks about: an empty list, nothing asked upstream.
        let r = await call('GET', `/saved/state?keys=${encodeURIComponent(KEYS)}`);
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(JSON.parse(r.text), { saved: [] });
        assert.match(r.type, /^application\/json/);
        assert.strictEqual(r.cache, 'private, no-store');
        assert.strictEqual(r.vary, 'Authorization, Origin, Cookie');
        assert.strictEqual(r.cors, '*');
        assert.strictEqual(asked.length, 0, 'a signed-out read asks upstream nothing');

        // Without keys, with keys that are not keys, and with headers that carry no token.
        for (const [p, headers] of [
            ['/saved/state', {}],
            ['/saved/state?keys=', {}],
            [`/saved/state?keys=${'x'.repeat(5000)}`, {}],
            [`/saved/state?keys=${encodeURIComponent(KEYS)}`, { Authorization: 'Token abcdefghijklmnop' }],
            ['/saved/state', { Cookie: 'ov_token=x' }],
            [`/saved/state?keys=${encodeURIComponent(KEYS)}`, { Origin: 'https://openvibe.news' }],
        ]) {
            r = await call('GET', p, headers);
            assert.strictEqual(r.status, 200, `${p} ${JSON.stringify(headers)}: ${r.text}`);
            assert.deepStrictEqual(JSON.parse(r.text), { saved: [] });
        }
        assert.strictEqual(asked.length, 0, 'still nothing asked upstream');

        // The upstream being down changes nothing for a signed-out read.
        down = true;
        r = await call('GET', `/saved/state?keys=${encodeURIComponent(KEYS)}`);
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(JSON.parse(r.text), { saved: [] });
        down = false;
        assert.strictEqual(asked.length, 0);

        // Signed in: the person's own answer, with their token. The empty list above was not kept for them.
        r = await call('GET', `/saved/state?keys=${encodeURIComponent(KEYS)}`, { Authorization: TOKEN });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(JSON.parse(r.text), { saved: ['openvibe.news|brief|1234'] });
        assert.strictEqual(r.cache, 'private, no-store');
        assert.strictEqual(asked.length, 1);
        assert.deepStrictEqual(asked[0], { method: 'GET', url: `/api/v1/me/saved/state?keys=${encodeURIComponent(KEYS)}`, auth: TOKEN, cookie: '' });

        // Signed in with the Network cookie: the token goes upstream as the Bearer, the cookie does not.
        r = await call('GET', `/saved/state?keys=${encodeURIComponent(KEYS)}`, { Cookie: `ov_token=${COOKIE_TOKEN}`, Origin: 'https://openvibe.news' });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(JSON.parse(r.text), { saved: ['openvibe.news|brief|1234'] });
        assert.strictEqual(asked.length, 2);
        assert.strictEqual(asked[1].auth, `Bearer ${COOKIE_TOKEN}`);
        assert.strictEqual(asked[1].cookie, '', 'the cookie itself never goes upstream');

        // The other three saved calls, and the wallet, still ask for a sign-in.
        const before = asked.length;
        r = await call('GET', '/saved');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(JSON.parse(r.text), { error: 'sign in to save' });
        r = await call('PUT', '/saved', {}, { site: 'openvibe.news', kind: 'brief', id: '1234', title: 'Rain', url: 'https://openvibe.news/briefs/1234' });
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(JSON.parse(r.text), { error: 'sign in to save' });
        r = await call('DELETE', '/saved?site=openvibe.news&kind=brief&id=1234');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(JSON.parse(r.text), { error: 'sign in to save' });
        r = await call('GET', '/wallet/api/v1/me/wallet');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(JSON.parse(r.text), { error: 'sign in to open your wallet' });
        r = await call('GET', '/wallet/changes');
        assert.strictEqual(r.status, 401);
        assert.deepStrictEqual(JSON.parse(r.text), { error: 'sign in to open your wallet' });
        assert.strictEqual(asked.length, before, 'a signed-out call asks upstream nothing');

        // Signed in, the list still goes upstream with the token.
        r = await call('GET', '/saved?limit=5', { Authorization: TOKEN });
        assert.strictEqual(r.status, 200, r.text);
        assert.deepStrictEqual(JSON.parse(r.text), { items: [], next: null });
        assert.strictEqual(asked[asked.length - 1].url, '/api/v1/me/saved?limit=5');
    } finally {
        server.close();
        upstream.close();
    }
    console.log('frame saved state: a signed-out page reads an empty list; the list, the save, the delete and the wallet still ask for a sign-in');
    process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
