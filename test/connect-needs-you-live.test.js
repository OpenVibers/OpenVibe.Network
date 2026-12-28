'use strict';
// The Apps page's Needs you (server/connect/page.js, public/js/connect.js watchApprovals): the section is on the page
// even when nothing waits (hidden then), so an ask that arrives while the page is open shows within one look; when
// the count drops to 0 the rows go and the section hides again. A failed look and an older look answered late change
// nothing. GET /api/v1/connect/approvals?state=pending offers only asks that can still be decided, as the page does.
// The look goes without cookies: a renewal it answers with after a sign-out writes no session cookie back. A look
// answered after a sign-out or a switch paints nothing, and a page with no session (or one refused) shows no rows.
// The page is rendered with a stand-in database and run on linkedom; no network.
//   node test/connect-needs-you-live.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { parseHTML } = require('linkedom');
const { renderPage } = require('../server/connect/page');
const { createConnectRoutes } = require('../server/connect/routes');

const JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'connect.js'), 'utf8');
const soon = () => new Date(Date.now() + 10 * 60 * 1000).toISOString();
const ask = (id, summary) => ({ id, subject: 'usr_me', caller_id: 'cal_1', app: 'slack', action: 'send', summary, state: 'pending', created_at: new Date().toISOString(), expires_at: soon() });

/** A stand-in database: connect_approvals answers `rows`, every other table is empty. */
const fakeDb = (rows) => ({ prepare: (sql) => ({ all: async () => (/connect_approvals/.test(sql) ? rows() : []), get: async () => null, run: async () => ({ changes: 0 }) }) });

async function openPage(rowsAtRender) {
    const html = await renderPage({ db: fakeDb(() => rowsAtRender), config: { baseUrl: 'https://openvibe.network' }, gateway: { listLog: async () => [] }, query: {} }, { subject_id: 'usr_me' });
    const { window, document } = parseHTML(html);
    let tick = null;
    let answer = null;
    // The browser's cookie jar: a renewal's Set-Cookie (ov_token and the httpOnly ov_sso) is stored unless the request
    // went with credentials: 'omit'. The page was drawn for a signed-in person: their page cookie is there.
    let jar = 'ov_token=tok_me';
    const sent = [];
    const ctx = {
        window, document, console, JSON, String, Array, Object, Date, Error,
        localStorage: { getItem: () => null },
        setInterval: (fn) => { tick = fn; return 1; }, setTimeout: () => 0, clearTimeout() {},
        fetch: (url, opts = {}) => { sent.push({ url: String(url), opts }); return answer(String(url), opts); },
    };
    Object.defineProperty(document, 'cookie', { get: () => jar, set: (v) => { jar = v; }, configurable: true });
    vm.createContext(ctx);
    vm.runInContext(JS, ctx);
    document.dispatchEvent(new window.Event('DOMContentLoaded'));
    const reply = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
    const flush = () => new Promise((r) => setTimeout(r, 5));
    return {
        document,
        section: () => document.getElementById('ovk-needs-you'),
        rows: () => [...document.querySelectorAll('#ovk-needs-you .ovk-list li')].map((li) => li.querySelector('strong').textContent),
        look: async (body, status) => { answer = async () => reply(body, status); tick(); await flush(); },
        lookHeld: () => { let release; answer = () => new Promise((r) => { release = (body) => r(reply(body)); }); tick(); return async (body) => { release(body); await flush(); }; },
        // A look the server answers with a renewal (Set-Cookie for both session cookies), released by the caller.
        lookRenewed: (fresh) => {
            let release;
            answer = (_url, opts) => new Promise((r) => { release = (body) => { if (opts.credentials !== 'omit') jar = `ov_token=${fresh}`; r(reply(body)); }; });
            tick();
            return async (body) => { release(body); await flush(); };
        },
        cookie: () => jar,
        setCookie: (v) => { jar = v; },
        sent,
    };
}

(async () => {
    // Opened with nothing waiting: the section is there, hidden, with an empty list.
    const p = await openPage([]);
    assert.ok(p.section(), 'Needs you is on the page with nothing waiting');
    assert.strictEqual(p.section().hidden, true, 'hidden while it is empty');
    assert.strictEqual(p.section().querySelector('.ovk-count').textContent, '0');
    assert.ok(/#ovk-needs-you\[hidden\]\{display:none\}/.test(p.document.toString()), 'hidden stays hidden whatever the section\'s own style');

    // The agent asks: the next look shows it.
    await p.look({ approvals: [ask('apr_1', 'Send “hi” to #general')] });
    assert.strictEqual(p.section().hidden, false, 'shown once something waits');
    assert.deepStrictEqual(p.rows(), ['Send “hi” to #general']);
    assert.strictEqual(p.section().querySelector('.ovk-count').textContent, '1');

    // A failed look, or an answer without a list, keeps what the page shows.
    await p.look({ error: 'down' }, 503);
    await p.look({});
    assert.deepStrictEqual(p.rows(), ['Send “hi” to #general'], 'an error is not "nothing waits"');
    assert.strictEqual(p.section().hidden, false);

    // An older look that answers after a newer one is not painted over it.
    const older = p.lookHeld();
    await p.look({ approvals: [] });
    await older({ approvals: [ask('apr_1', 'Send “hi” to #general'), ask('apr_2', 'Delete a file')] });
    assert.deepStrictEqual(p.rows(), [], 'the late, older answer is dropped');

    // Down to 0: the old rows go and the section hides.
    await p.look({ approvals: [ask('apr_3', 'Pay $5')] });
    assert.deepStrictEqual(p.rows(), ['Pay $5']);
    await p.look({ approvals: [] });
    assert.deepStrictEqual(p.rows(), [], 'no old rows at 0');
    assert.strictEqual(p.section().hidden, true, 'hidden again at 0');
    assert.strictEqual(p.section().querySelector('.ovk-count').textContent, '0');

    // Opened with nothing waiting, signed in: a look renews the session and its answer lands after a sign-out. Before,
    // the look went with the cookies, so the answer's Set-Cookie wrote both session cookies back: signed in again here
    // and, through ov_sso, on every other site. Now it goes with the Bearer alone and stores no cookie.
    {
        const r = await openPage([]);
        r.setCookie('ov_token=tok_me');
        const late = r.lookRenewed('tok_fresh');
        const look = r.sent[r.sent.length - 1];
        assert.ok(/\/approvals\?state=pending$/.test(look.url), look.url);
        assert.strictEqual(look.opts.headers.Authorization, 'Bearer tok_me', 'the look still goes as the person');
        assert.strictEqual(look.opts.credentials, 'omit', 'the look sends no cookie, so its answer stores none');
        r.setCookie('');                        // POST /api/auth/logout while the look is out
        await late({ approvals: [] });
        assert.strictEqual(r.cookie(), '', 'the sign-out stands: the late renewal wrote no cookie back');
    }

    // Review point 4: opened with nothing waiting, signed in as A; A's look is out when the browser signs out (the page
    // cookie cleared), and its answer lands after. Before, A's private ask was painted on the signed-out page and the
    // 401s of the looks after it left it there. Now a look answered for a session the page no longer has paints nothing.
    {
        const r = await openPage([]);
        const late = r.lookHeld();
        r.setCookie('');                        // signed out while A's look is out
        await late({ approvals: [ask('apr_a', 'A’s private ask')] });
        assert.deepStrictEqual(r.rows(), [], 'A’s ask is not shown after the sign-out');
        assert.strictEqual(r.section().hidden, true);
        // The looks after a sign-out: no session, so nothing is asked and nothing is shown.
        const before = r.sent.length;
        await r.look({ approvals: [ask('apr_a', 'A’s private ask')] });
        assert.strictEqual(r.sent.length, before, 'no look goes without a session');
        assert.deepStrictEqual(r.rows(), []);
    }
    // A's asks on screen, then the browser signs out: the next look takes them away.
    {
        const r = await openPage([ask('apr_a', 'A’s private ask')]);
        assert.deepStrictEqual(r.rows(), ['A’s private ask']);
        r.setCookie('');
        await r.look({ error: 'Unauthorized' }, 401);
        assert.deepStrictEqual(r.rows(), [], 'signed out: A’s rows go');
        assert.strictEqual(r.section().hidden, true);
        assert.strictEqual(r.section().querySelector('.ovk-count').textContent, '0');
    }
    // A's asks on screen and the server refuses the session (revoked elsewhere): 401 takes them away; 403 too.
    for (const status of [401, 403]) {
        const r = await openPage([]);
        await r.look({ approvals: [ask('apr_a', 'A’s private ask')] });
        assert.deepStrictEqual(r.rows(), ['A’s private ask']);
        await r.look({ error: 'Token revoked' }, status);
        assert.deepStrictEqual(r.rows(), [], `${status}: the refused session's rows go`);
        assert.strictEqual(r.section().hidden, true);
    }
    // A switch to B while A's look is out: A's answer is not painted for B, and A's rows go.
    {
        const r = await openPage([]);
        await r.look({ approvals: [ask('apr_a', 'A’s private ask')] });
        const late = r.lookHeld();
        r.setCookie('ov_token=tok_b');
        await late({ approvals: [ask('apr_a', 'A’s private ask'), ask('apr_a2', 'A’s other ask')] });
        assert.deepStrictEqual(r.rows(), [], 'nothing of A’s on B’s screen');
        await r.look({ approvals: [ask('apr_b', 'B’s ask')] });
        assert.deepStrictEqual(r.rows(), ['B’s ask'], 'the next look shows B’s own');
        assert.strictEqual(r.sent[r.sent.length - 1].opts.headers.Authorization, 'Bearer tok_b');
    }

    // Opened with something waiting: shown at once, with its row.
    const q = await openPage([ask('apr_9', 'Send a reply')]);
    assert.strictEqual(q.section().hidden, false);
    assert.deepStrictEqual(q.rows(), ['Send a reply']);

    // The API the page looks at: an ask past its time is not pending any more.
    const rows = [ask('apr_live', 'Still open'), { ...ask('apr_old', 'Too late'), expires_at: new Date(Date.now() - 1000).toISOString() }];
    const app = express();
    app.use(express.json());
    app.use('/api/v1/connect', createConnectRoutes({ db: fakeDb(() => rows), config: {}, requireAuth: (req, _res, next) => { req.user = { subject_id: 'usr_me' }; next(); }, gateway: {} }));
    const s = http.createServer(app);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    try {
        const at = `http://127.0.0.1:${s.address().port}/api/v1/connect/approvals`;
        const pending = await (await fetch(`${at}?state=pending`)).json();
        assert.deepStrictEqual(pending.approvals.map((a) => a.id), ['apr_live'], 'only what can still be decided');
        const all = await (await fetch(at)).json();
        assert.deepStrictEqual(all.approvals.map((a) => a.id), ['apr_live', 'apr_old'], 'the full list is unchanged');
    } finally { s.close(); }

    console.log('connect-needs-you-live: a new ask shows while the page is open, and 0 clears and hides the section');
})().catch((e) => { console.error(e); process.exit(1); });
