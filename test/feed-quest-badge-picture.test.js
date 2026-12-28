'use strict';
// The actual feed router and CORS gate, with a disposable local Quest fixture only.
const assert = require('node:assert/strict');
const http = require('node:http');
const { gzipSync } = require('node:zlib');
const express = require('express');
const { createFeedApi } = require('../server/feed/api');
const cors = require('../server/public-cors');
const { performance } = require('node:perf_hooks');

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" viewBox="0 0 128 128"><rect width="128" height="128" fill="#123456"/></svg>');
const MAX = 64 * 1024, padded = Buffer.concat([SVG.subarray(0, -6), Buffer.alloc(MAX - SVG.length, 32), SVG.subarray(-6)]);
const svgHeaders = { 'Content-Type': 'image/svg+xml; charset=utf-8' };
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)));
const close = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });
const pathOf = id => '/api/v1/feed/badges/quests/' + id + '.svg';

(async () => {
    const asked = [], stopped = [];
    const quest = http.createServer((req, res) => {
        asked.push({ path: req.url, auth: req.headers.authorization, cookie: req.headers.cookie, accept: req.headers.accept });
        const u = new URL(req.url, 'http://local'), match = /^\/quests\/([a-z0-9-]{1,80})\/badge\.svg$/.exec(u.pathname);
        if (!match || u.search !== '?shape=square') { res.writeHead(404); return res.end(); }
        const id = match[1];
        if (id === 'absent' || id === 'gone') { res.writeHead(id === 'gone' ? 410 : 404); return res.end(); }
        if (id === 'upstream-error') { res.writeHead(503); return res.end(); }
        if (id === 'redirect') { res.writeHead(302, { Location: '/unrequested-redirect-target' }); return res.end(); }
        if (id === 'wrong-type') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('not an SVG'); }
        if (id === 'empty') { res.writeHead(200, svgHeaders); return res.end(); }
        if (id === 'declared-large') { res.writeHead(200, { ...svgHeaders, 'Content-Length': MAX + 1 }); res.flushHeaders(); return; }
        if (id === 'chunked-large') {
            res.writeHead(200, svgHeaders); res.write(padded); return res.end(Buffer.from(' '));
        }
        if (id === 'compressed-large') {
            const bytes = gzipSync(Buffer.concat([padded, Buffer.from(' ')]));
            res.writeHead(200, { ...svgHeaders, 'Content-Encoding': 'gzip', 'Content-Length': bytes.length });
            return res.end(bytes);
        }
        if (id === 'slow-header') { res.on('close', () => stopped.push(id)); return; }
        if (id === 'slow-body') {
            res.writeHead(200, svgHeaders); res.write(SVG.subarray(0, 20));
            const drip = setInterval(() => { if (!res.destroyed) res.write(' '); }, 500);
            res.on('close', () => { clearInterval(drip); stopped.push(id); }); return;
        }
        res.writeHead(200, svgHeaders); res.end(id === 'exact-limit' ? padded : SVG);
    });
    const questUrl = await listen(quest), fetches = [];
    const guardedFetch = (url, opts) => {
        assert.equal(new URL(url).origin, questUrl, 'only the configured fixture origin can be fetched');
        fetches.push({ url: String(url), opts }); return fetch(url, opts);
    };
    const makeFeed = async configured => {
        const feed = createFeedApi({ db: {}, config: { feed: { sites: [], questUrl: configured } }, fetchImpl: guardedFetch, startCollectors: false });
        const app = express(), guard = cors.originGuard(() => false, { log: { warn() {} } });
        app.use(cors.gate(cors.restrictedCors(guard.origin))); app.use(guard.denied);
        app.use('/api/v1/feed', feed.router);
        const server = http.createServer(app);
        return { server, base: await listen(server) };
    };
    const network = await makeFeed(questUrl);
    const get = (id, opts) => fetch(network.base + pathOf(id), opts);
    try {
        let r = await fetch(network.base + pathOf('sample-quest') + '?unrelated=fixture', { headers: { Origin: 'https://fixture.example', Authorization: 'fixture-only', Cookie: 'fixture=1' } });
        assert.equal(r.status, 200, 'the canonical Network badge route serves the square public Quest image');
        assert.equal(r.headers.get('content-type'), 'image/svg+xml');
        assert.equal(r.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; sandbox");
        assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(r.headers.get('cross-origin-resource-policy'), 'cross-origin');
        assert.equal(r.headers.get('access-control-allow-origin'), '*');
        assert.equal(r.headers.get('access-control-allow-credentials'), null);
        assert.equal(r.headers.get('cache-control'), 'public, max-age=86400');
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), SVG);
        assert.deepEqual(asked[0], { path: '/quests/sample-quest/badge.svg?shape=square', auth: undefined, cookie: undefined, accept: 'image/svg+xml' });
        assert.equal(fetches[0].opts.redirect, 'error'); assert.equal(fetches[0].opts.credentials, 'omit');

        const beforePreflight = asked.length;
        r = await get('sample-quest', { method: 'OPTIONS', headers: { Origin: 'https://fixture.example', 'Access-Control-Request-Method': 'GET' } });
        assert.equal(r.status, 204); assert.equal(r.headers.get('access-control-allow-origin'), '*');
        assert.equal(asked.length, beforePreflight, 'preflight does not query Quest');
        r = await get('a'.repeat(80)); assert.equal(r.status, 200); await r.arrayBuffer();
        const beforeInvalid = asked.length;
        for (const id of ['', 'UPPER', 'a_b', 'a'.repeat(81), 'bad%2Fid', 'bad%0Aid', 'valid%0A']) {
            r = await get(id); assert.ok(r.status === 404 || r.status === 400, 'invalid ID refused'); await r.arrayBuffer();
        }
        assert.equal(asked.length, beforeInvalid, 'invalid IDs never query Quest');
        for (const id of ['absent', 'gone']) {
            r = await get(id); assert.equal(r.status, 404); assert.equal(r.headers.get('cache-control'), 'no-store'); assert.equal((await r.arrayBuffer()).byteLength, 0);
        }
        const beforeRedirect = asked.length;
        r = await get('redirect'); assert.equal(r.status, 502); await r.arrayBuffer();
        assert.equal(asked.length, beforeRedirect + 1, 'redirect destination is not fetched');
        for (const id of ['wrong-type','empty','declared-large','chunked-large','compressed-large','upstream-error']) {
            r = await get(id); assert.equal(r.status, 502, id); assert.equal(r.headers.get('cache-control'), 'no-store'); assert.equal((await r.arrayBuffer()).byteLength, 0);
        }
        r = await get('exact-limit'); assert.equal(r.status, 200); assert.deepEqual(Buffer.from(await r.arrayBuffer()), padded);
        r = await get('sample-quest', { method: 'HEAD' }); assert.equal(r.status, 200); assert.equal((await r.arrayBuffer()).byteLength, 0);
        const timed = await Promise.all(['slow-header','slow-body'].map(async id => {
            const at = performance.now(); const answer = await get(id); const ms = performance.now() - at;
            assert.equal(answer.status, 504, id); assert.equal((await answer.arrayBuffer()).byteLength, 0); assert.ok(ms >= 4800 && ms < 7000, id + ' absolute deadline: ' + ms); return Math.round(ms);
        }));
        await new Promise(resolve => setTimeout(resolve, 50));
        assert.deepEqual(stopped.sort(), ['slow-body','slow-header'], 'both upstream connections were stopped, including a trickling body');
        for (const configured of ['', 'not a URL', questUrl + '/not-an-origin']) {
            const other = await makeFeed(configured), calls = fetches.length;
            try { r = await fetch(other.base + pathOf('sample-quest')); assert.equal(r.status, 404); await r.arrayBuffer(); assert.equal(fetches.length, calls); }
            finally { await close(other.server); }
        }
        assert.equal(cors.isPublicDiscoveryPath('/api/v1/feed/badges/quests/sample-quest.svg'), true);
        assert.equal(cors.isPublicDiscoveryPath('/api/v1/feed/badges/quests/sample-quest.json'), false);
        assert.equal(cors.isPublicDiscoveryPath('/api/v1/feed/badges/quests/UPPER.svg'), false);
        console.log('feed quest badge picture: exact square path, public sandbox/headers, absent/refused/size boundaries, stopped deadlines', timed);
    } finally { await close(network.server); await close(quest); }
})().catch(err => { console.error(err); process.exitCode = 1; });
