'use strict';
// The account hub's one retry of a read follows the server's Retry-After (plan new 32). A fixed 0.6-1.5 s pause landed
// in the same rate-limit minute, so the retry was refused too and spent one more request of the budget.
//   1. Page: apiFetch waits the Retry-After time before its one retry; a wait longer than a few seconds is not waited
//      out (the read fails at once and the card offers Try again); no header keeps the short pause.
//   2. Server: the account API exposes Retry-After to the hub's own origin (openvibe.my), so the page can read it.
//   node test/my-api-retry-after.test.js (or npm test -- my-api-retry-after)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const rateLimit = require('express-rate-limit');
const publicCors = require('../server/public-cors');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'core.js'), 'utf8');

function fnSource(name) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

function page() {
    const calls = [];     // [method, path]
    const waits = [];     // every pause apiFetch took, in ms
    const answers = [];   // a queue of { status, headers, body }
    const response = (a) => ({
        ok: a.status >= 200 && a.status < 300, status: a.status, statusText: '',
        headers: { get: (k) => { const h = a.headers || {}; const key = Object.keys(h).find((x) => x.toLowerCase() === k.toLowerCase()); return key ? h[key] : null; } },
        json: async () => a.body || {},
    });
    const ctx = {
        API: 'https://openvibe.network', API_CREDENTIALS: 'omit',
        getAuthToken: () => 'tok', localStorage: { setItem() {} }, document: {}, location: { protocol: 'https:' },
        AbortController, Date, Math, Number, String, Object, Error, Promise,
        clearTimeout: () => {},
        setTimeout: (fn, ms) => { if (ms !== 15000) { waits.push(ms); fn(); } return 0; },
        fetch: async (url, opts) => { calls.push([opts.method || 'GET', url]); return response(answers.shift()); },
    };
    vm.createContext(ctx);
    const consts = src.match(/^const RETRY_WAIT_MAX_MS = .*$/m);
    assert.ok(consts, 'the wait has a cap');
    vm.runInContext([consts[0], fnSource('retryWaitMs'), fnSource('fetchWithTimeout'), fnSource('apiFetch')].join('\n')
        + '\nthis.apiFetch = apiFetch; this.cap = RETRY_WAIT_MAX_MS;', ctx);
    return { apiFetch: ctx.apiFetch, cap: ctx.cap, calls, waits, answers };
}

async function pagePart() {
    // 429 with Retry-After: 2 → one pause of about two seconds, then the retry answers.
    let p = page();
    assert.ok(p.cap >= 2000 && p.cap <= 5000, 'the cap is a few seconds');
    p.answers.push({ status: 429, headers: { 'Retry-After': '2' }, body: { error: 'Too many requests' } }, { status: 200, body: { sessions: [] } });
    assert.deepStrictEqual(await p.apiFetch('/api/auth/sessions'), { sessions: [] });
    assert.strictEqual(p.calls.length, 2);
    assert.strictEqual(p.waits.length, 1);
    assert.ok(p.waits[0] >= 2000 && p.waits[0] <= 2600, `waited the Retry-After time (${p.waits[0]} ms)`);

    // Retry-After: 0 → retried almost at once (a little spread, not the old 0.6 s floor).
    p = page();
    p.answers.push({ status: 503, headers: { 'retry-after': '0' } }, { status: 200, body: { ok: true } });
    await p.apiFetch('/api/v1/me/blocks');
    assert.ok(p.waits[0] >= 0 && p.waits[0] <= 600, `Retry-After 0 is short (${p.waits[0]} ms)`);

    // An HTTP date three seconds ahead works too.
    p = page();
    p.answers.push({ status: 503, headers: { 'Retry-After': new Date(Date.now() + 3000).toUTCString() } }, { status: 200, body: { ok: true } });
    await p.apiFetch('/api/auth/mfa');
    assert.ok(p.waits[0] >= 1900 && p.waits[0] <= 3600, `an HTTP date is waited out (${p.waits[0]} ms)`);

    // A wait past the cap (the minute's budget is spent) is not retried in the same minute: one request, a 429 error.
    p = page();
    p.answers.push({ status: 429, headers: { 'Retry-After': '42' }, body: { error: 'Too many requests' } });
    await assert.rejects(p.apiFetch('/api/auth/passkeys'), (e) => e.status === 429 && /Too many requests/.test(e.message));
    assert.strictEqual(p.calls.length, 1, 'no retry that would be refused too');
    assert.deepStrictEqual(p.waits, [], 'and no pause before the card says so');

    // No header (or one the browser hides) keeps the short 0.6-1.5 s pause and the one retry.
    p = page();
    p.answers.push({ status: 502 }, { status: 200, body: { apps: [] } });
    assert.deepStrictEqual(await p.apiFetch('/api/auth/apps'), { apps: [] });
    assert.ok(p.waits[0] >= 600 && p.waits[0] <= 1500, `no header: the short pause (${p.waits[0]} ms)`);
    p = page();
    p.answers.push({ status: 429, headers: { 'Retry-After': 'soon' } }, { status: 200, body: {} });
    await p.apiFetch('/api/auth/apps');
    assert.ok(p.waits[0] >= 600 && p.waits[0] <= 1500, 'an unreadable header: the short pause');

    // Writes are still never retried, whatever the header says.
    p = page();
    p.answers.push({ status: 429, headers: { 'Retry-After': '1' }, body: { error: 'Too many requests' } });
    await assert.rejects(p.apiFetch('/api/auth/sessions/revoke', { method: 'POST', body: '{}' }), (e) => e.status === 429);
    assert.strictEqual(p.calls.length, 1);
    assert.deepStrictEqual(p.waits, []);
}

async function serverPart() {
    // The same wiring as server/index.js: gate(restricted, bearer) in front, a per-address limiter on /api.
    const guard = publicCors.originGuard((o) => o === 'https://openvibe.my', { log: { warn() {} } });
    const app = express();
    app.use(publicCors.gate(publicCors.restrictedCors(guard.origin), publicCors.bearerCors(guard.origin)));
    app.use(guard.denied);
    app.use('/api/', rateLimit({ windowMs: 60_000, max: 1 }));
    app.get('/api/auth/sessions', (_req, res) => res.json({ sessions: [] }));
    app.get('/api/v1/me/home-screen', (_req, res) => res.json({}));
    const srv = http.createServer(app);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const get = (p) => fetch(base + p, { headers: { origin: 'https://openvibe.my', authorization: 'Bearer t' } });
    try {
        assert.strictEqual((await get('/api/auth/sessions')).status, 200);
        const limited = await get('/api/auth/sessions');
        assert.strictEqual(limited.status, 429);
        assert.match(limited.headers.get('retry-after') || '', /^\d+$/, 'the limiter says when');
        assert.strictEqual(limited.headers.get('access-control-allow-origin'), 'https://openvibe.my');
        assert.match(limited.headers.get('access-control-expose-headers') || '', /\bRetry-After\b/i, 'openvibe.my may read Retry-After');
        const bearer = await get('/api/v1/me/home-screen');
        assert.match(bearer.headers.get('access-control-expose-headers') || '', /\bRetry-After\b/i, 'the bearer-only route too');
    } finally {
        srv.close();
    }
    // A renewed session's own expose list keeps Retry-After readable as well.
    for (const f of ['server/auth/session.js', 'server/themes/routes.js']) {
        const s = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
        assert.ok(!/Access-Control-Expose-Headers', 'X-OV-Token'\)/.test(s), `${f} does not hide Retry-After`);
    }
}

(async () => {
    await pagePart();
    await serverPart();
    console.log('my-api-retry-after: ok');
})().catch((e) => { console.error(e); process.exit(1); });
