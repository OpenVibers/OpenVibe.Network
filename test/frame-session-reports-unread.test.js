'use strict';
// /api/frame/session-reports/unread: the Dock reads the person's unread session reports from OpenVibe.Report through
// Network, because every site's connect-src allows openvibe.network and refuses openvibe.report. Only the person's
// Bearer token goes upstream, never a cookie; Report's status and answer come back as they are; nothing is kept;
// it is a read only (Report's nginx lets only GETs through).
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createFrameService } = require('../server/frame/service');

const TOKEN = 'Bearer abcdefghijklmnop.qrstu';
const ANSWER = {
    unread: 2,
    report: { id: 'rps_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', url: 'https://openvibe.report/s/rps_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', title: 'Add a test', source: 'codes', task_ref: 'tsk_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', outcome: 'done' },
};

(async () => {
    const asked = [];
    let down = false;
    const report = http.createServer((req, res) => {
        asked.push({ method: req.method, url: req.url, auth: req.headers.authorization || '', cookie: req.headers.cookie || '' });
        if (down) { req.socket.destroy(); return; }
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/api/v1/me/session-reports/unread' && req.method === 'GET') {
            if (req.headers.authorization !== TOKEN) { res.statusCode = 401; return res.end('{"error":"sign in"}'); }
            return res.end(JSON.stringify(ANSWER));
        }
        res.statusCode = 404;
        return res.end('{"error":"no route"}');
    });
    await new Promise((r) => report.listen(0, '127.0.0.1', r));
    const svc = await createFrameService(getDb(), { services: { report: { internalUrl: `http://127.0.0.1:${report.address().port}` } } }, null);
    const app = express();
    app.set('trust proxy', 'loopback');
    app.use('/api/frame', svc.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/frame`;
    const get = async (p, headers) => { const r = await fetch(`${base}${p}`, { headers }); return { r, d: await r.json().catch(() => null) }; };

    try {
        // The count and the newest unread report, the person's token upstream, Report's answer untouched.
        let { r, d } = await get('/session-reports/unread', { Authorization: TOKEN, Cookie: 'ov_token=secret' });
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(d, ANSWER);
        assert.strictEqual(r.headers.get('access-control-allow-origin'), '*', 'the Dock on any site may ask');
        assert.strictEqual(r.headers.get('cache-control'), 'private, no-store', 'a personal answer is not kept');
        const hit = asked.find((x) => x.url === '/api/v1/me/session-reports/unread');
        assert.ok(hit, 'the read reached Report');
        assert.strictEqual(hit.method, 'GET');
        assert.strictEqual(hit.auth, TOKEN, "the person's token goes along");
        assert.strictEqual(hit.cookie, '', 'a cookie never does');

        // Signed out, or only a cookie: a 401 and nothing asked upstream.
        let before = asked.length;
        ({ r } = await get('/session-reports/unread'));
        assert.strictEqual(r.status, 401, 'no token, no count');
        ({ r } = await get('/session-reports/unread', { Cookie: 'ov_token=secret' }));
        assert.strictEqual(r.status, 401, 'a cookie is not a token here');
        assert.strictEqual(asked.length, before, 'nothing asked upstream');

        // Report's own refusal passes back with its status.
        ({ r } = await get('/session-reports/unread', { Authorization: 'Bearer someone.elses.token' }));
        assert.strictEqual(r.status, 401, "Report's 401 is the relay's 401");

        // A read only: no write reaches Report through this path.
        before = asked.length;
        const post = await fetch(`${base}/session-reports/unread`, { method: 'POST', headers: { Authorization: TOKEN, 'Content-Type': 'application/json' }, body: '{}' });
        assert.strictEqual(post.status, 404, 'no write route');
        assert.strictEqual(asked.length, before, 'Report hears no write');

        // The preflight ends here, for any site.
        const pre = await fetch(`${base}/session-reports/unread`, { method: 'OPTIONS', headers: { Origin: 'https://openvibe.chat', 'Access-Control-Request-Headers': 'authorization' } });
        assert.strictEqual(pre.status, 204);
        assert.strictEqual(pre.headers.get('access-control-allow-origin'), '*');
        assert.match(pre.headers.get('access-control-allow-headers'), /Authorization/);

        // Report down: a 502 that says so.
        down = true;
        ({ r } = await get('/session-reports/unread', { Authorization: TOKEN }));
        assert.strictEqual(r.status, 502);
        console.log('  ok  the Dock reads its unread session reports from Report through the person\u2019s token');
    } finally {
        server.close();
        svc.stop();
        report.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
