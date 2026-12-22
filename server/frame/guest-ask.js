'use strict';
/**
 * A signed-out visitor's question from the menu's box (2026-11-20; the plan's §V.1 guests, the owner's register #801:
 * "anons should be able to … use AI features with abuse prevention, severe rate limits … a global cap").
 *
 *   GET  /api/frame/ask/guest/challenge   { algorithm, salt, challenge, maxnumber, signature }
 *   POST /api/frame/ask/guest             { text, context?, site?, guest?, proof }  → 200 { answer, model, left, counted }
 *
 * The gate, in order:
 *   1. a proof of work (ALTCHA's scheme): the browser finds the number n ≤ maxnumber whose SHA-256 of salt + n is the
 *      challenge (a second or two); the challenge is signed here, lives five minutes and is good for one question;
 *   2. a daily budget for all guests (questions and dollars): past it, 503 guest.ai_paused, "resting for today";
 *   3. three questions a day per guest (the id the browser keeps) and ten per address: 429 guest.limit with the
 *      sign-in line (an account asks 100 a day).
 * The answer is OpenVibe.AI's network.guest_answer, run with Network's own service token: no tools, no search, no
 * files, 450 tokens, the cheapest interactive model, attributed to the guest. Counters are by day in guest_asks, keyed
 * by keyed hashes (never an address or an id in the clear).
 *
 * The receipt (plan #329, 12-22): after the human check every reply says whether the question `counted` and how many
 * are `left` today, the smaller of the guest's and the address's. A question is counted first and checked after, one
 * atomic step per counter, so two at once cannot both take the last one. Three outcomes are told apart:
 *   - an answer: 200, counted;
 *   - refused by OpenVibe.AI's floor (policy.floor_refused): 422 guest.answer_refused, counted, so the floor cannot be
 *     probed for free;
 *   - no answer (an empty one, guest.answer_empty, or a failure, guest.answer_failed): 502, not counted.
 */
const crypto = require('crypto');
const express = require('express');

const MAX_NUMBER = 100_000;          // the work: on average 50k SHA-256s in the browser
const CHALLENGE_MS = 5 * 60_000;
const PER_GUEST = 3;
const PER_ADDRESS = 10;
const GUEST_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SITE_RE = /^[a-z][a-z0-9-]{0,39}$/;

const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const today = (ms) => new Date(ms).toISOString().slice(0, 10);

function createGuestAsk({
    db, secret, aiUrl = 'http://127.0.0.1:4700', serviceToken, fetchImpl = globalThis.fetch, now = Date.now, log = console,
    dailyAsks = Number(process.env.NETWORK_GUEST_AI_DAILY_ASKS) || 3000,
    dailyUsd = Number(process.env.NETWORK_GUEST_AI_DAILY_USD) || 5,
} = {}) {
    if (!secret) throw new Error('guest ask: a secret is required');
    const key = crypto.createHash('sha256').update(`guest-ask:${secret}`).digest();
    const hmac = (s) => crypto.createHmac('sha256', key).update(s).digest('hex');
    const hashOf = (kind, v) => hmac(`${kind}:${v}`).slice(0, 32);
    const used = new Map();   // challenge → expiry: each proof answers one question
    const aiBase = String(aiUrl || '').replace(/\/+$/, '');

    function challenge() {
        const expires = now() + CHALLENGE_MS;
        const salt = `${crypto.randomBytes(12).toString('hex')}?expires=${Math.floor(expires / 1000)}`;
        const number = crypto.randomInt(0, MAX_NUMBER + 1);
        const c = sha256hex(salt + number);
        return { algorithm: 'SHA-256', salt, challenge: c, maxnumber: MAX_NUMBER, signature: hmac(c) };
    }

    /** A proof is good once, before it expires, signed here, and solved. → null or the refusal's reason. */
    function checkProof(p) {
        if (!p || typeof p !== 'object') return 'no proof';
        const salt = String(p.salt || ''), c = String(p.challenge || ''), sig = String(p.signature || '');
        const n = Number(p.number);
        if (!/^[0-9a-f]{24}\?expires=\d{10}$/.test(salt) || !/^[0-9a-f]{64}$/.test(c) || !/^[0-9a-f]{64}$/.test(sig)) return 'malformed';
        if (!Number.isSafeInteger(n) || n < 0 || n > MAX_NUMBER) return 'malformed';
        const expires = Number(salt.split('=')[1]) * 1000;
        if (!(expires > now())) return 'expired';
        const want = Buffer.from(hmac(c), 'hex'), got = Buffer.from(sig, 'hex');
        if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return 'not ours';
        if (sha256hex(salt + n) !== c) return 'not solved';
        for (const [k, at] of used) if (at < now()) used.delete(k);
        if (used.has(c)) return 'used';
        used.set(c, expires);
        return null;
    }

    /** Adds to one counter and answers its new totals: the increment and the read are one statement. */
    const bump = async (day, scope, k, dn, dusd) => {
        const r = await db.prepare(`INSERT INTO guest_asks (day, scope, key, n, cost_usd) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (day, scope, key) DO UPDATE SET n = guest_asks.n + excluded.n, cost_usd = guest_asks.cost_usd + excluded.cost_usd
            RETURNING n, cost_usd`).get(day, scope, k, dn, dusd);
        return { n: Number(r && r.n) || 0, usd: Number(r && r.cost_usd) || 0 };
    };

    async function answer({ question, context, site, guestKey }) {
        const r = await fetchImpl(`${aiBase}/api/v1/runs?wait=40000`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceToken()}` },
            body: JSON.stringify({
                workflow: 'network.guest_answer',
                input: { question, ...(context ? { context } : {}), ...(site ? { site } : {}) },
                attribution: { service: 'network', type: 'guest', id: guestKey },
            }),
            signal: AbortSignal.timeout(45_000),
        });
        const j = await r.json().catch(() => null);
        const run = j && j.run;
        const prov = run && run.provenance && typeof run.provenance === 'object' ? run.provenance : {};
        const usd = (run && Number(run.cost_usd ?? (run.usage && run.usage.cost_usd) ?? prov.cost_usd)) || 0;
        // The floor refuses before a model is called (a 403 problem) or an answer that broke it (a failed run).
        const code = String((j && j.code) || (run && run.error && run.error.code) || '');
        if (code === 'policy.floor_refused') return { outcome: 'refused', usd: usd > 0 ? usd : 0 };
        const text = run && run.output && typeof run.output.text === 'string' ? run.output.text.trim() : '';
        const done = r.ok && run && (run.status === 'succeeded' || run.status === 'cached');
        if (done && !text) return { outcome: 'empty', usd: 0 };
        if (!done) {
            const err = new Error((j && (j.detail || j.error)) || 'The answer could not be written.');
            err.status = 502;
            throw err;
        }
        const receipt = run.receipt && typeof run.receipt.why === 'string' ? { chose: clean(run.receipt.chose || '', 120) || null, why: clean(run.receipt.why, 300) } : null;
        return { outcome: 'answer', text: clean(text, 4000), model: prov.model || null, usd: usd > 0 ? usd : 0, receipt };
    }

    const router = express.Router();
    router.get('/challenge', (req, res) => { res.set('Cache-Control', 'no-store').json(challenge()); });
    router.post('/', express.json({ limit: '16kb' }), async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const b = req.body || {};
        const question = clean(b.text, 1000);
        if (question.length < 2) return res.status(422).json({ error: 'Ask a question', code: 'guest.ask_invalid' });
        const why = checkProof(b.proof);
        if (why) return res.status(403).json({ error: 'The quick check did not go through: try again', code: 'guest.check_failed', reason: why });
        const day = today(now());
        const guestKey = GUEST_RE.test(String(b.guest || '')) ? hashOf('guest', b.guest) : hashOf('ip-guest', req.ip || '');
        const ipKey = hashOf('ip', req.ip || '');
        // Counted first, checked after: a question past a limit is taken back at once.
        const [all, mine, here] = await Promise.all([bump(day, 'all', '*', 1, 0), bump(day, 'guest', guestKey, 1, 0), bump(day, 'ip', ipKey, 1, 0)]);
        const unbump = () => Promise.all([bump(day, 'all', '*', -1, 0), bump(day, 'guest', guestKey, -1, 0), bump(day, 'ip', ipKey, -1, 0)]).catch(() => {});
        const leftAfter = (taken) => Math.max(0, Math.min(PER_GUEST - mine.n, PER_ADDRESS - here.n) + (taken ? 0 : 1));
        if (all.n > dailyAsks || all.usd >= dailyUsd) {
            await unbump();
            return res.status(503).json({ error: 'Guest questions are resting for today. Sign in (free) to keep asking.', code: 'guest.ai_paused', counted: false });
        }
        if (mine.n > PER_GUEST || here.n > PER_ADDRESS) {
            await unbump();
            return res.status(429).json({ error: `That was today's ${PER_GUEST} guest questions. Sign in (free) to ask up to 100 a day.`, code: 'guest.limit', counted: false, left: 0 });
        }
        let a;
        try {
            a = await answer({ question, context: clean(b.context, 2000), site: SITE_RE.test(String(b.site || '')) ? String(b.site) : '', guestKey });
        } catch (err) {
            a = { outcome: 'failed', usd: 0, why: err.message };
        }
        if (a.usd > 0) await bump(day, 'all', '*', 0, a.usd).catch(() => {});
        if (a.outcome === 'answer') {
            return res.json({ answer: a.text, model: a.model, left: leftAfter(true), counted: true, ...(a.receipt ? { receipt: a.receipt } : {}) });
        }
        if (a.outcome === 'refused') {
            return res.status(422).json({ error: 'Vibe will not answer that.', code: 'guest.answer_refused', counted: true, left: leftAfter(true) });
        }
        // Nothing was answered: the question does not count.
        await unbump();
        if (a.outcome === 'empty') {
            return res.status(502).json({ error: 'Vibe had no answer to that. Try asking another way.', code: 'guest.answer_empty', counted: false, left: leftAfter(false) });
        }
        if (log && log.warn) log.warn('[GuestAsk] no answer:', a.why);
        res.status(502).json({ error: 'Vibe could not answer right now. Try again in a moment.', code: 'guest.answer_failed', counted: false, left: leftAfter(false) });
    });

    return { router, challenge, checkProof, _hashOf: hashOf };
}

module.exports = { createGuestAsk, MAX_NUMBER, PER_GUEST, PER_ADDRESS };
