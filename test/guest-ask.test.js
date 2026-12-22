'use strict';
// A signed-out visitor's question from the menu's box (server/frame/guest-ask.js; the plan's §V.1 guests, 2026-11-20).
// With OpenVibe.AI stood in for:
//   - the human check: a solved, signed, fresh challenge answers one question; an unsolved, forged, expired or reused
//     one is refused;
//   - the answer comes from network.guest_answer with Network's service token, attributed to the guest (a hash), with
//     the page and the site; the reply says how many are left;
//   - three a day per guest, ten per address: then 429 guest.limit with the sign-in line;
//   - the daily budget for all guests: then 503 guest.ai_paused;
//   - an answer that failed does not count; nothing is kept in the clear (keyed hashes only);
//   - the receipt (plan #329): `left` is the smaller of the guest's and the address's, a floor refusal is
//     guest.answer_refused and counts, an empty answer is guest.answer_empty and does not, and two questions at once
//     cannot both take the last one;
//   - guest-ask::upstream-outcomes: an empty answer (every offer empty behind OpenVibe.AI's provider.unavailable), an
//     outage (resting, no provider, refused at the door) and any other failure are three typed replies;
//   - guest-ask::settlement: a question and a hold on the spend are reserved in one transaction, so simultaneous
//     questions cannot overrun the budget; the confirmed cost replaces the hold once; a write that breaks off counts
//     nothing half-way, a settlement that breaks off leaves the reservation standing and says so; an unknown cost
//     keeps the hold;
//   - guest-ask::receipt-order: `left` is read when the reply is written, the paused reply carries it, and the
//     sentence says it for readers that show only the sentence.
//   node test/guest-ask.test.js
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const { getDb } = require('../server/db/database');
const { createGuestAsk, MAX_NUMBER } = require('../server/frame/guest-ask');

const solve = (c) => { for (let n = 0; n <= c.maxnumber; n++) if (crypto.createHash('sha256').update(c.salt + n).digest('hex') === c.challenge) return n; return -1; };

(async () => {
    const db = getDb();
    let t = Date.parse('2026-11-20T12:00:00Z');
    const calls = [];
    let aiFails = false;
    let aiMode = 'answer';
    let aiHook = null;
    const failedRun = (code, attempts) => ({ ok: true, status: 201, json: async () => ({ run: { status: 'failed', output: null, error: { code, detail: 'no provider on this route could answer' }, explain: { attempts } } }) });
    const fetchImpl = async (url, init) => {
        calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
        if (aiHook) await aiHook(JSON.parse(init.body));
        if (aiMode === 'allEmpty') return failedRun('provider.unavailable', [{ provider: 'a', status: 'failed', error: 'the provider answered with nothing', error_class: 'request' }, { provider: 'b', status: 'failed', error: 'the provider answered with nothing', error_class: 'empty' }, { provider: 'c', status: 'skipped' }]);
        if (aiMode === 'noProvider') return failedRun('provider.unavailable', [{ provider: 'a', status: 'timeout', error: 'timed out', error_class: 'transient' }, { provider: 'b', status: 'failed', error: 'the provider answered with nothing', error_class: 'empty' }]);
        if (aiMode === 'resting') return { ok: false, status: 503, json: async () => ({ code: 'ai.resting', detail: 'AI is resting for a moment', retry_after_seconds: 30 }) };
        if (aiMode === 'refusedConn') throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
        if (aiMode === 'internal') return failedRun('run.internal', []);
        if (aiMode === 'timeout') throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
        if (aiMode === 'running') return { ok: true, status: 202, json: async () => ({ run: { status: 'running', output: null } }) };
        if (aiMode === 'quarter') return { ok: true, status: 201, json: async () => ({ run: { status: 'succeeded', output: { text: 'A quarter.' }, usage: { cost_usd: 0.25 }, provenance: { model: 'cheap-1' } } }) };
        if (aiFails) return { ok: false, status: 502, json: async () => ({ error: 'down' }) };
        if (aiMode === 'refused') return { ok: false, status: 403, json: async () => ({ code: 'policy.floor_refused', detail: 'this request breaks the hard floor' }) };
        if (aiMode === 'refusedRun') return { ok: true, status: 201, json: async () => ({ run: { status: 'failed', output: null, error: { code: 'policy.floor_refused', detail: 'the answer broke the floor' }, cost_usd: 0.001 } }) };
        if (aiMode === 'empty') return { ok: true, status: 201, json: async () => ({ run: { status: 'succeeded', output: { text: '   ' }, provenance: { model: 'cheap-1' } } }) };
        return { ok: true, status: 201, json: async () => ({ run: { status: 'succeeded', output: { text: 'You can go live from your browser on openvibe.live.' }, cost_usd: 0.002, provenance: { model: 'cheap-1' }, receipt: { chose: 'cheap-1', why: 'the cheapest model that fits this task' } } }) };
    };
    // A database whose next statement on one counter breaks off (a write interrupted half-way), for the settlement.
    let faultOn = null;
    const wrapStmt = (st) => ({
        get: (...a) => { if (faultOn && a[1] === faultOn) { faultOn = null; return Promise.reject(new Error('the write broke off')); } return st.get(...a); },
        all: (...a) => st.all(...a), run: (...a) => st.run(...a),
    });
    const faulty = { ...db, prepare: (q) => wrapStmt(db.prepare(q)), tx: (fn, o) => db.tx((tx) => fn({ ...tx, prepare: (q) => wrapStmt(tx.prepare(q)) }), o) };
    const servers = [];
    const mount = (opts) => {
        const gi = createGuestAsk({ db, secret: 'test-secret', aiUrl: 'http://ai.test', serviceToken: () => 'svc-token', fetchImpl, now: () => t, log: { warn() {} }, dailyAsks: 11, dailyUsd: 1, ...opts });
        const app = express();
        app.set('trust proxy', true);
        app.use('/api/frame/ask/guest', gi.router);
        const s = app.listen(0);
        servers.push(s);
        const at = `http://127.0.0.1:${s.address().port}/api/frame/ask/guest`;
        const ask = async (body, ip = '203.0.113.7') => {
            const r = await fetch(at, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify(body) });
            return { status: r.status, body: await r.json(), headers: r.headers };
        };
        return { g: gi, ask, base: at };
    };
    const { g, ask, base } = mount({});
    const proof = async () => {
        const c = await (await fetch(`${base}/challenge`)).json();
        assert.strictEqual(c.maxnumber, MAX_NUMBER);
        return { ...c, number: solve(c) };
    };
    try {
        // The human check.
        let r = await ask({ text: 'How do I go live?' });
        assert.deepStrictEqual([r.status, r.body.code], [403, 'guest.check_failed'], 'no proof');
        const p = await proof();
        r = await ask({ text: 'How do I go live?', proof: { ...p, number: (p.number + 1) % MAX_NUMBER } });
        assert.strictEqual(r.body.reason, 'not solved');
        r = await ask({ text: 'How do I go live?', proof: { ...p, signature: 'a'.repeat(64) } });
        assert.strictEqual(r.body.reason, 'not ours', 'a forged signature');
        assert.strictEqual(calls.length, 0, 'nothing reached AI');

        // A good one: the answer, the workflow, the token, the attribution.
        r = await ask({ text: 'How do I go live?', context: 'The Go live page', site: 'live', guest: 'guest_ABCDEFGHIJKLMNOP', proof: p });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        assert.deepStrictEqual([r.body.answer, r.body.model, r.body.left], ['You can go live from your browser on openvibe.live.', 'cheap-1', 2]);
        assert.deepStrictEqual(r.body.receipt, { chose: 'cheap-1', why: 'the cheapest model that fits this task' }, 'Auto\'s receipt comes along');
        const call = calls[0];
        assert.strictEqual(call.url, 'http://ai.test/api/v1/runs?wait=40000');
        assert.strictEqual(call.auth, 'Bearer svc-token');
        assert.deepStrictEqual([call.body.workflow, call.body.input], ['network.guest_answer', { question: 'How do I go live?', context: 'The Go live page', site: 'live' }]);
        assert.ok(call.body.attribution.service === 'network' && call.body.attribution.type === 'guest' && /^[0-9a-f]{32}$/.test(call.body.attribution.id), 'attributed to a hash, never the id');
        r = await ask({ text: 'Again?', guest: 'guest_ABCDEFGHIJKLMNOP', proof: p });
        assert.strictEqual(r.body.reason, 'used', 'one proof, one question');
        t += 6 * 60_000;
        const old = await proof();
        t += 6 * 60_000;
        r = await ask({ text: 'Late?', guest: 'guest_ABCDEFGHIJKLMNOP', proof: old });
        assert.strictEqual(r.body.reason, 'expired');

        // Three a day per guest.
        for (let i = 0; i < 2; i++) assert.strictEqual((await ask({ text: `q${i}`, guest: 'guest_ABCDEFGHIJKLMNOP', proof: await proof() })).status, 200);
        r = await ask({ text: 'a fourth', guest: 'guest_ABCDEFGHIJKLMNOP', proof: await proof() });
        assert.deepStrictEqual([r.status, r.body.code], [429, 'guest.limit']);
        assert.match(r.body.error, /Sign in \(free\) to ask up to 100 a day/);

        // A failed answer does not count (OpenVibe.AI answering 502: it is out).
        aiFails = true;
        r = await ask({ text: 'down?', guest: 'guest_OTHERGUESTOTHER1', proof: await proof() }, '198.51.100.9');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.ai_unavailable', false, 3]);
        aiFails = false;
        const other = await db.prepare("SELECT n FROM guest_asks WHERE scope = 'guest' AND key = ?").get(g._hashOf('guest', 'guest_OTHERGUESTOTHER1'));
        assert.strictEqual(Number(other.n), 0, 'refunded');

        // Ten per address: new guests behind the same address.
        // The receipt says the address's count when it is the smaller: the ninth from here leaves 1, the tenth 0.
        for (let i = 0; i < 7; i++) {
            r = await ask({ text: `x${i}`, guest: `guest_ADDRESS${String(i).padStart(8, '0')}`, proof: await proof() });
            assert.strictEqual(r.status, 200, `ask ${i}`);
            assert.deepStrictEqual([r.body.counted, r.body.left], [true, i === 6 ? 0 : i === 5 ? 1 : 2], `left after ask ${i}`);
        }
        r = await ask({ text: 'eleventh from this address', guest: 'guest_ADDRESSFRESH0000', proof: await proof() });
        assert.deepStrictEqual([r.status, r.body.code], [429, 'guest.limit'], 'ten per address');

        // The budget for all guests (11 questions in this test): past it, resting for today.
        r = await ask({ text: 'from elsewhere', guest: 'guest_ELSEWHEREELSEWH', proof: await proof() }, '192.0.2.1');
        assert.strictEqual(r.status, 200);
        r = await ask({ text: 'one more', guest: 'guest_ELSEWHEREELSEWH', proof: await proof() }, '192.0.2.1');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted], [503, 'guest.ai_paused', false]);
        assert.match(r.body.error, /resting for today/);

        // Nothing in the clear.
        const keys = (await db.prepare("SELECT key FROM guest_asks WHERE day = '2026-11-20'").all()).map((x) => x.key);
        assert.ok(keys.every((k) => k === '*' || /^[0-9a-f]{32}$/.test(k)), keys.join(','));
        assert.ok(!keys.some((k) => k.includes('203.0') || k.includes('guest_')));
        // The next day: a refusal, an empty answer and a race, told apart on the receipt.
        t += 24 * 3600_000;
        const R = 'guest_REFUSEDREFUSED1';
        const nOf = async (guest) => Number((await db.prepare("SELECT n FROM guest_asks WHERE day = '2026-11-21' AND scope = 'guest' AND key = ?").get(g._hashOf('guest', guest)) || {}).n || 0);
        aiMode = 'refused';
        r = await ask({ text: 'something the floor refuses', guest: R, proof: await proof() }, '198.51.100.20');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [422, 'guest.answer_refused', true, 2], JSON.stringify(r.body));
        assert.strictEqual(r.body.answer, undefined, 'a refusal is not an answer');
        assert.match(r.body.error, /That counted: 2 guest questions left today\./, 'the sentence carries the receipt');
        aiMode = 'refusedRun';
        r = await ask({ text: 'an answer the floor stops', guest: R, proof: await proof() }, '198.51.100.20');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [422, 'guest.answer_refused', true, 1]);
        assert.strictEqual(await nOf(R), 2, 'refusals count');
        aiMode = 'empty';
        r = await ask({ text: 'an empty one', guest: R, proof: await proof() }, '198.51.100.20');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_empty', false, 1]);
        assert.match(r.body.error, /That did not count: 1 guest question left today\./);
        assert.strictEqual(await nOf(R), 2, 'an empty answer does not count');
        aiMode = 'answer';
        r = await ask({ text: 'a real one', guest: R, proof: await proof() }, '198.51.100.20');
        assert.deepStrictEqual([r.status, r.body.counted, r.body.left], [200, true, 0]);

        const C = 'guest_RACERACERACERACE';
        for (let i = 0; i < 2; i++) assert.strictEqual((await ask({ text: `r${i}`, guest: C, proof: await proof() }, '198.51.100.30')).status, 200);
        const [p1, p2] = [await proof(), await proof()];
        const both = await Promise.all([ask({ text: 'first', guest: C, proof: p1 }, '198.51.100.30'), ask({ text: 'second', guest: C, proof: p2 }, '198.51.100.30')]);
        assert.deepStrictEqual(both.map((x) => x.status).sort(), [200, 429], 'one of two at once takes the last question');
        assert.strictEqual(await nOf(C), 3, 'the refused one was taken back');

        const dayN = (n) => `2026-11-${String(20 + n).padStart(2, '0')}`;
        const row = async (day, scope, key) => {
            const x = await db.prepare('SELECT n, cost_usd FROM guest_asks WHERE day = ? AND scope = ? AND key = ?').get(day, scope, key);
            return { n: Number(x && x.n) || 0, usd: Number(x && x.cost_usd) || 0 };
        };
        const counters = async (day, guest, ip) => [(await row(day, 'all', '*')), (await row(day, 'guest', g._hashOf('guest', guest))).n, (await row(day, 'ip', g._hashOf('ip', ip))).n];

        // guest-ask::upstream-outcomes (day 2): empty, out, and failed are three typed replies, and none counts.
        t += 24 * 3600_000;
        const U = 'guest_UPSTREAMUPSTREAM', UIP = '198.51.100.40';
        const outcome = async (mode) => { aiMode = mode; return ask({ text: `upstream ${mode}`, guest: U, proof: await proof() }, UIP); };
        r = await outcome('allEmpty');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_empty', false, 3], 'every offer answered with nothing: an empty answer, not an outage');
        r = await outcome('resting');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left, r.headers.get('retry-after')], [502, 'guest.ai_unavailable', false, 3, '30'], 'AI resting is an outage');
        assert.match(r.body.error, /not reachable right now/);
        r = await outcome('noProvider');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted], [502, 'guest.ai_unavailable', false], 'no provider could answer, not all of them empty: an outage');
        r = await outcome('refusedConn');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted], [502, 'guest.ai_unavailable', false], 'AI refused the connection: an outage');
        r = await outcome('internal');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_failed', false, 3], 'anything else is a failure');
        let [all] = await counters(dayN(2), U, UIP);
        assert.deepStrictEqual([all.n, all.usd, ...(await counters(dayN(2), U, UIP)).slice(1)], [0, 0, 0, 0], 'none counted, nothing spent');

        // guest-ask::settlement (day 3): a hold of $0.50 on a $1 budget, answers that cost $0.25.
        t += 24 * 3600_000;
        const s = mount({ db: faulty, holdUsd: 0.5, dailyUsd: 1, dailyAsks: 100 });
        aiMode = 'quarter';
        // The first two to reach AI wait there, holding their reservations, until the third has its reply or reaches AI too.
        const threeProofs = [await proof(), await proof(), await proof()];
        let reachedN = 0, secondIn, thirdIn, release;
        const second = new Promise((res) => { secondIn = res; }), third = new Promise((res) => { thirdIn = res; });
        const held = new Promise((res) => { release = res; });
        aiHook = async () => { reachedN++; if (reachedN === 2) secondIn(); if (reachedN === 3) thirdIn(); await held; };
        const asks = [0, 1, 2].map((i) => s.ask({ text: `at once ${i}`, guest: `guest_SETTLESETTLE000${i}`, proof: threeProofs[i] }, `198.51.100.${70 + i}`));
        await second;
        const firstOut = await Promise.race([Promise.race(asks).then(() => 'a reply'), third.then(() => 'AI')]);
        release();
        const three = await Promise.all(asks);
        aiHook = null;
        assert.strictEqual(firstOut, 'a reply', 'the third was answered while two were in flight, without reaching AI');
        assert.deepStrictEqual(three.map((x) => x.status).sort(), [200, 200, 503], 'three at once on a budget that holds two: the third waits for tomorrow');
        assert.strictEqual(three.find((x) => x.status === 503).body.counted, false);
        all = await row(dayN(3), 'all', '*');
        assert.deepStrictEqual([all.n, all.usd], [2, 0.5], 'the confirmed cost, counted once: the holds are gone');
        r = await s.ask({ text: 'a fourth', guest: 'guest_SETTLESETTLE0003', proof: await proof() }, '198.51.100.73');
        assert.strictEqual(r.status, 200);
        r = await s.ask({ text: 'a fifth', guest: 'guest_SETTLESETTLE0004', proof: await proof() }, '198.51.100.74');
        assert.deepStrictEqual([r.status, r.body.code], [503, 'guest.ai_paused'], '$0.75 spent and a $0.50 hold would pass the $1 budget');
        all = await row(dayN(3), 'all', '*');
        assert.deepStrictEqual([all.n, all.usd], [3, 0.75]);

        // A write that breaks off half-way through the reservation counts nothing anywhere.
        t += 24 * 3600_000;
        const W = 'guest_INTERRUPTEDWRITE', WIP = '198.51.100.80';
        const before = calls.length;
        faultOn = 'ip';
        r = await s.ask({ text: 'interrupted', guest: W, proof: await proof() }, WIP);
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_failed', false, 3]);
        assert.strictEqual(calls.length, before, 'nothing reached AI');
        all = await row(dayN(4), 'all', '*');
        assert.deepStrictEqual([all.n, all.usd, ...(await counters(dayN(4), W, WIP)).slice(1)], [0, 0, 0, 0], 'nothing half-counted');
        // A settlement that breaks off leaves the reservation standing, and the reply says so.
        aiMode = 'allEmpty';
        aiHook = async () => { faultOn = 'ip'; };
        r = await s.ask({ text: 'an empty one, then a broken refund', guest: W, proof: await proof() }, WIP);
        aiHook = null;
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_empty', true, 2], JSON.stringify(r.body));
        assert.match(r.body.error, /That counted: 2 guest questions left today\./);
        all = await row(dayN(4), 'all', '*');
        assert.deepStrictEqual([all.n, all.usd, ...(await counters(dayN(4), W, WIP)).slice(1)], [1, 0.5, 1, 1], 'all three counters and the hold, as reserved');
        // A cost that cannot be known keeps the hold spent; the question is given back.
        const roomy = mount({ holdUsd: 0.5, dailyUsd: 10, dailyAsks: 100 });
        for (const mode of ['timeout', 'running']) {
            aiMode = mode;
            r = await roomy.ask({ text: `unknown cost ${mode}`, guest: `guest_UNKNOWNCOST${mode.toUpperCase().padEnd(7, 'X')}`, proof: await proof() }, '198.51.100.81');
            assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [502, 'guest.answer_failed', false, 3], mode);
        }
        all = await row(dayN(4), 'all', '*');
        assert.deepStrictEqual([all.n, all.usd], [1, 1.5], 'two holds kept for two runs whose cost is not known');

        // guest-ask::receipt-order (day 5): `left` is what is left when the reply is written.
        t += 24 * 3600_000;
        aiMode = 'answer';
        const X = '198.51.100.90', L = 'guest_LATELATELATELATE';
        assert.strictEqual((await ask({ text: 'first', guest: L, proof: await proof() }, X)).body.left, 2);
        for (let i = 0; i < 7; i++) assert.strictEqual((await ask({ text: `n${i}`, guest: `guest_NEIGHBOUR000000${i}`, proof: await proof() }, X)).status, 200);
        let reachedAi, openGate;
        const reached = new Promise((res) => { reachedAi = res; });
        const gate = new Promise((res) => { openGate = res; });
        aiHook = async (body) => { if (body.input.question === 'a slow one') { reachedAi(); await gate; } };
        const [pSlow, pMeanwhile] = [await proof(), await proof()];
        const slow = ask({ text: 'a slow one', guest: L, proof: pSlow }, X);
        await reached;
        r = await ask({ text: 'meanwhile', guest: 'guest_MEANWHILEMEANWH', proof: pMeanwhile }, X);
        assert.deepStrictEqual([r.status, r.body.left], [200, 0], 'the tenth from this address');
        openGate();
        r = await slow;
        aiHook = null;
        assert.deepStrictEqual([r.status, r.body.counted, r.body.left], [200, true, 0], 'the late answer says what is left now, not what was left when it was asked');
        // The paused reply carries the receipt too.
        const P = 'guest_PAUSEDPAUSEDPAUS';
        assert.strictEqual((await ask({ text: 'before the pause', guest: P, proof: await proof() }, '198.51.100.91')).body.left, 2);
        const paused = mount({ dailyUsd: 0.005, holdUsd: 0.01 });
        r = await paused.ask({ text: 'during the pause', guest: P, proof: await proof() }, '198.51.100.91');
        assert.deepStrictEqual([r.status, r.body.code, r.body.counted, r.body.left], [503, 'guest.ai_paused', false, 2], JSON.stringify(r.body));
        assert.match(r.body.error, /did not count/);

        console.log('guest ask: a human check, three a day per guest, ten per address, a budget for all; hashes only; refused, empty, out and answered told apart; reserved and settled once; a receipt read when the reply is written');
    } finally { for (const s of servers) s.close(); }
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
