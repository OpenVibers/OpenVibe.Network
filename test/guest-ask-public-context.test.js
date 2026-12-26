'use strict';
// A guest's question and the page it was asked on (server/frame/guest-ask.js; plan #329, 12-24), with OpenVibe.AI
// stood in for:
//   - guest-ask::public-context: with NETWORK_GUEST_AI_PUBLIC_CONTEXT on, a question asked on an open site's home page
//     goes to network.guest_answer as public_context, text Network writes from the site list, and not one word of the
//     page line the browser sent; any other page (a path, a query, http, a port, a subdomain, an unknown host, a site
//     that is not open) keeps it as context, which OpenVibe.AI never shares;
//   - the switch is off by default: the browser's page line goes as context, as before;
//   - guest-ask::cached: a cached answer (no provider called, cost 0) counts as an answer and gives the whole hold back
//     to the day's spend; a cached answer with no words is guest.answer_empty and does not count.
//   node test/guest-ask-public-context.test.js
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createGuestAsk, publicPage } = require('../server/frame/guest-ask');
const { SITES, fullName } = require('../server/frame/sites');

const solve = (c) => { for (let n = 0; n <= c.maxnumber; n++) if (crypto.createHash('sha256').update(c.salt + n).digest('hex') === c.challenge) return n; return -1; };

(async () => {
    delete process.env.NETWORK_GUEST_AI_PUBLIC_CONTEXT;
    const db = getDb();
    const t = Date.parse('2026-12-24T12:00:00Z');
    const open = SITES.find((s) => s.status === 'open' && s.tagline);
    assert.ok(open, 'an open site to ask on');
    const closed = SITES.find((s) => s.status !== 'open');
    const calls = [];
    let reply = null;
    const fetchImpl = async (url, init) => {
        calls.push(JSON.parse(init.body));
        return reply || { ok: true, status: 201, json: async () => ({ run: { status: 'succeeded', output: { text: 'Press Go live.' }, usage: { cost_usd: 0.002 }, provenance: { model: 'cheap-1' } } }) };
    };
    const servers = [];
    const mount = (opts) => {
        const g = createGuestAsk({ db, secret: 'public-context-secret', aiUrl: 'http://ai.test', serviceToken: () => 'svc', fetchImpl, now: () => t, log: { warn() {} }, ...opts });
        const app = express();
        app.set('trust proxy', true);
        app.use('/g', g.router);
        const s = app.listen(0);
        servers.push(s);
        const at = `http://127.0.0.1:${s.address().port}/g`;
        return async (body, ip) => {
            const c = await (await fetch(`${at}/challenge`)).json();
            const r = await fetch(at, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ ...body, proof: { ...c, number: solve(c) } }) });
            return { status: r.status, body: await r.json(), sent: calls[calls.length - 1] };
        };
    };
    try {
        // The page line as the shared client writes it: "<document.title> (<origin><pathname>)".
        const home = `https://${open.host}/`;
        const secretTitle = '(3) Alice: the code is 4417';
        const page = publicPage(`${secretTitle} (${home})`);
        const text = page && page.text;
        assert.ok(text.includes(fullName(open)) && text.includes(open.tagline) && text.includes(home), text);
        assert.strictEqual(page.site, open.id);
        assert.ok(!/Alice|4417/.test(text), 'not a word of the browser\'s title');
        for (const line of [
            `${secretTitle} (https://${open.host}/messages)`, `${secretTitle} (https://${open.host}/?q=1)`, `${secretTitle} (http://${open.host}/)`,
            `${secretTitle} (https://${open.host}:8443/)`, `${secretTitle} (https://alice.${open.host}/)`, `${secretTitle} (https://example.com/)`,
            `${secretTitle} (https://${open.host}/) and more`, `(https://${open.host}/`, home, '', null,
            ...(closed ? [`Soon (https://${closed.host}/)`] : []),
        ]) assert.strictEqual(publicPage(line), null, `not public: ${line}`);

        // guest-ask::public-context, the switch on.
        const on = mount({ publicContext: true });
        let r = await on({ text: 'How do I start?', context: `${secretTitle} (${home})`, site: 'alice-code-4417', guest: 'guest_PUBLICPAGE000001' }, '203.0.113.21');
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual(r.sent.input, { question: 'How do I start?', public_context: text, site: open.id }, 'public_context only');
        assert.ok(!/Alice|alice|4417/.test(JSON.stringify(r.sent.input)), 'nothing the browser wrote reaches OpenVibe.AI on a public page, its site slug neither');
        r = await on({ text: 'What is this?', context: `${secretTitle} (https://${open.host}/messages)`, site: open.id, guest: 'guest_PUBLICPAGE000002' }, '203.0.113.22');
        assert.deepStrictEqual(r.sent.input, { question: 'What is this?', context: `${secretTitle} (https://${open.host}/messages)`, site: open.id }, 'any other page stays context');

        // Off by default: the page line goes as context, as before.
        const off = mount({});
        r = await off({ text: 'How do I start?', context: `${secretTitle} (${home})`, guest: 'guest_PUBLICPAGE000003' }, '203.0.113.23');
        assert.deepStrictEqual(r.sent.input, { question: 'How do I start?', context: `${secretTitle} (${home})` });

        // guest-ask::cached: an answer from OpenVibe.AI's hour of cache.
        const day = '2026-12-24';
        const spent = async () => Number((await db.prepare("SELECT cost_usd FROM guest_asks WHERE day = ? AND scope = 'all' AND key = '*'").get(day)).cost_usd);
        const before = await spent();
        reply = { ok: true, status: 201, json: async () => ({ run: { status: 'cached', output: { text: 'Press Go live.' }, usage: { tokens_in: 0, tokens_out: 0, cost_usd: 0 }, provenance: { model: 'cheap-1', cached_from: 'run_1' } } }) };
        r = await off({ text: 'How do I go live?', guest: 'guest_CACHEDANSWER0001' }, '203.0.113.24');
        assert.deepStrictEqual([r.status, r.body.answer, r.body.counted, r.body.left], [200, 'Press Go live.', true, 2], JSON.stringify(r.body));
        assert.ok(Math.abs(await spent() - before) < 1e-9, 'a cached answer spends nothing: the hold is given back');
        reply = { ok: true, status: 201, json: async () => ({ run: { status: 'cached', output: { text: ' ' }, usage: { cost_usd: 0 }, provenance: { cached_from: 'run_2' } } }) };
        r = await off({ text: 'And again?', guest: 'guest_CACHEDANSWER0001' }, '203.0.113.24');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_empty', false, 2], JSON.stringify(r.body));
        assert.ok(Math.abs(await spent() - before) < 1e-9);
        console.log('guest-ask public context and cached answers: ok');
    } finally {
        for (const s of servers) s.close();
    }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
