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
 * are `left` today, the smaller of the guest's and the address's, read when the reply is written (an answer can take
 * 40 s, and others behind the same address may have asked meanwhile). The reply's sentence says it too, for readers
 * that show only the sentence.
 *
 * The settlement (12-22): a question is reserved in one transaction (all three counters, plus a hold on the day's
 * spend of holdUsd) and checked inside it, so two at once cannot both take the last question or the last of the
 * budget, and a write that breaks off leaves nothing half-counted. When OpenVibe.AI has answered, one more
 * transaction settles it once: the hold becomes the run's confirmed cost, and a question that got nothing is given
 * back. When the cost cannot be known (the call timed out, or the run was still going), the hold stays spent; when
 * the settlement itself cannot be written, the reservation stands and the reply says the question counted.
 *
 * The outcomes, told apart:
 *   - an answer: 200, counted;
 *   - refused by OpenVibe.AI's floor (policy.floor_refused): 422 guest.answer_refused, counted, so the floor cannot be
 *     probed for free;
 *   - an empty answer (OpenVibe.AI tried every offer and each answered with nothing: provider.empty attempts behind
 *     its provider.unavailable): 502 guest.answer_empty, not counted;
 *   - OpenVibe.AI out (unreachable, resting, or no provider could answer): 502 guest.ai_unavailable, not counted (502,
 *     not 503: readers take 503 for the day's budget and offer only the sign-in, while this one is worth a retry);
 *   - anything else (a timeout, a run still going, a malformed reply): 502 guest.answer_failed, not counted.
 * A cached answer (OpenVibe.AI's run status `cached`, no provider called, cost 0) is an answer: it counts, and the
 * whole hold is given back to the day's spend.
 *
 * Public page text (plan #329, 12-24; off unless NETWORK_GUEST_AI_PUBLIC_CONTEXT=1): OpenVibe.AI shares a guest's
 * answer with every guest who asks the same thing for an hour, so it must not share one built from page text a
 * browser sent (`context`: anything a page puts in its title). When the guest is on an open site's home page (the
 * page line the shared client sends ends "(https://<the site's host>/)"), Network sends `public_context` instead:
 * text it writes itself from the site list (the site's full name and tagline, public in its manifest), with `site`
 * from the same list, and the browser's words are not sent at all. Any other page keeps `context`. Turn it on only once network.guest_answer
 * takes `public_context` (its input schema refuses fields it does not know: the question would fail and not count).
 */
const crypto = require('crypto');
const express = require('express');
const { siteForHost, fullName } = require('./sites');

const MAX_NUMBER = 100_000;          // the work: on average 50k SHA-256s in the browser
const CHALLENGE_MS = 5 * 60_000;
const PER_GUEST = 3;
const PER_ADDRESS = 10;
const GUEST_RE = /^[A-Za-z0-9_-]{16,64}$/;
const SITE_RE = /^[a-z][a-z0-9-]{0,39}$/;

const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);
const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const today = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * The public page a page line names, or null when it is not known to be public. Only an open site's home page (https,
 * the site's own host, path "/", no query, no port) is. → { text, site }: the site's full name and tagline and its id,
 * from the site list, never a word of what the browser sent. Anything that cannot be read is not public.
 */
function publicPage(context) {
    const m = /\((https:\/\/[^\s()]+)\)\s*$/.exec(String(context || ''));
    if (!m) return null;
    let u;
    try { u = new URL(m[1]); } catch { return null; }
    if (u.protocol !== 'https:' || u.port || u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
    const site = siteForHost(u.hostname);
    if (!site || site.status !== 'open' || u.hostname !== site.host || !SITE_RE.test(String(site.id))) return null;
    return { text: clean(`${fullName(site)}, its home page${site.tagline ? `: ${site.tagline}` : ''} (https://${site.host}/)`, 300), site: site.id };
}

function createGuestAsk({
    db, secret, aiUrl = 'http://127.0.0.1:4700', serviceToken, fetchImpl = globalThis.fetch, now = Date.now, log = console,
    dailyAsks = Number(process.env.NETWORK_GUEST_AI_DAILY_ASKS) || 3000,
    dailyUsd = Number(process.env.NETWORK_GUEST_AI_DAILY_USD) || 5,
    // What one question may cost at most (450 tokens on the cheapest interactive model costs well under this): held
    // on the day's spend from the reservation until OpenVibe.AI says what the answer really cost.
    holdUsd = Number(process.env.NETWORK_GUEST_AI_HOLD_USD) || 0.01,
    // Send a known-public page as public_context (see the head of this file). Off by default.
    publicContext = process.env.NETWORK_GUEST_AI_PUBLIC_CONTEXT === '1',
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

    /** Adds to one counter and answers its new totals (the increment and the read are one statement), on `q`: the
     *  transaction's handle. */
    const bump = async (q, day, scope, k, dn, dusd) => {
        const r = await q.prepare(`INSERT INTO guest_asks (day, scope, key, n, cost_usd) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (day, scope, key) DO UPDATE SET n = guest_asks.n + excluded.n, cost_usd = guest_asks.cost_usd + excluded.cost_usd
            RETURNING n, cost_usd`).get(day, scope, k, dn, dusd);
        return { n: Number(r && r.n) || 0, usd: Number(r && r.cost_usd) || 0 };
    };
    const leftOf = (mine, here) => Math.max(0, Math.min(PER_GUEST - mine, PER_ADDRESS - here));
    /** How many are left now, without counting anything; null when it cannot be read. */
    const leftNow = async (day, guestKey, ipKey) => {
        try {
            const read = (scope, k) => db.prepare('SELECT n FROM guest_asks WHERE day = ? AND scope = ? AND key = ?').get(day, scope, k);
            const mine = await read('guest', guestKey), here = await read('ip', ipKey);
            return leftOf(Number(mine && mine.n) || 0, Number(here && here.n) || 0);
        } catch { return null; }
    };

    /**
     * Reserves one question and a hold on the day's spend, all three counters in one transaction, in one order (all,
     * guest, address) so two reservations never wait on each other the other way round. Past a limit the transaction
     * rolls back: nothing was counted. → { hold } or { refused: 'paused' | 'limit' }
     */
    async function reserve(day, guestKey, ipKey) {
        const REFUSED = Symbol('refused');
        try {
            return await db.tx(async (t) => {
                const all = await bump(t, day, 'all', '*', 1, holdUsd);
                const mine = await bump(t, day, 'guest', guestKey, 1, 0);
                const here = await bump(t, day, 'ip', ipKey, 1, 0);
                if (all.n > dailyAsks || all.usd > dailyUsd) throw Object.assign(new Error('paused'), { [REFUSED]: 'paused' });
                if (mine.n > PER_GUEST || here.n > PER_ADDRESS) throw Object.assign(new Error('limit'), { [REFUSED]: 'limit' });
                return { hold: { day, guestKey, ipKey, usd: holdUsd, settled: null } };
            });
        } catch (err) {
            if (err && err[REFUSED]) return { refused: err[REFUSED] };
            throw err;
        }
    }

    /**
     * Settles a reservation, once (a second call answers the first's result): the hold becomes the confirmed cost
     * (`usd`; null when it is not known, and then the hold stays spent), and a question that got nothing (`counted`
     * false) is given back, in one transaction on the reservation's own day. → { left } or null when it could not be
     * written (then the reservation stands as it was: the question counted, the hold spent).
     */
    function settle(hold, { counted, usd }) {
        if (!hold.settled) {
            hold.settled = db.tx(async (t) => {
                const dn = counted ? 0 : -1;
                const dusd = usd == null ? 0 : Math.max(0, usd) - hold.usd;
                await bump(t, hold.day, 'all', '*', dn, dusd);
                const mine = await bump(t, hold.day, 'guest', hold.guestKey, dn, 0);
                const here = await bump(t, hold.day, 'ip', hold.ipKey, dn, 0);
                return { left: leftOf(mine.n, here.n) };
            }).catch((err) => {
                if (log && log.warn) log.warn('[GuestAsk] the settlement could not be written; the reservation stands:', err && err.message);
                return null;
            });
        }
        return hold.settled;
    }

    const OUTAGE = new Set(['ai.resting', 'provider.unavailable', 'ai.unavailable', 'run.interrupted']);
    const EMPTY_ATTEMPT = (a) => a && (a.error_class === 'empty' || /answered with nothing/i.test(String(a.error || '')));
    /**
     * What OpenVibe.AI's reply means. → { outcome: 'answer' | 'refused' | 'empty' | 'unavailable' | 'failed', usd, ... }
     * usd is the confirmed cost of a finished run (what OpenVibe.AI reports), 0 when no run was made, and null when a
     * run may still be spending (it was still going when the wait ended).
     */
    function outcomeOf(r, j) {
        const run = j && j.run && typeof j.run === 'object' ? j.run : null;
        const prov = run && run.provenance && typeof run.provenance === 'object' ? run.provenance : {};
        const reported = run ? Number(run.cost_usd ?? (run.usage && run.usage.cost_usd) ?? prov.cost_usd) : 0;
        const finished = run && ['succeeded', 'cached', 'failed', 'cancelled'].includes(run.status);
        const usd = !run ? 0 : finished ? (reported > 0 ? reported : 0) : null;
        const code = String((run && run.error && run.error.code) || (j && j.code) || '');
        const why = String((run && run.error && run.error.detail) || (j && (j.detail || j.error)) || `HTTP ${r.status}`).slice(0, 200);
        // The floor refuses before a model is called (a 403 problem) or an answer that broke it (a failed run).
        if (code === 'policy.floor_refused') return { outcome: 'refused', usd };
        if (run && (run.status === 'succeeded' || run.status === 'cached') && r.ok) {
            const text = run.output && typeof run.output.text === 'string' ? run.output.text.trim() : '';
            if (!text) return { outcome: 'empty', usd };
            const receipt = run.receipt && typeof run.receipt.why === 'string' ? { chose: clean(run.receipt.chose || '', 120) || null, why: clean(run.receipt.why, 300) } : null;
            return { outcome: 'answer', text: clean(text, 4000), model: prov.model || null, usd, receipt };
        }
        // An empty answer is a failed attempt at OpenVibe.AI (provider.empty), and the next offer is tried: when every
        // attempt was empty, the run fails as provider.unavailable, and it is still an empty answer, not an outage.
        const attempts = (run && run.explain && Array.isArray(run.explain.attempts) ? run.explain.attempts : []).filter((a) => a && a.status !== 'skipped');
        if (code === 'provider.empty' || (code === 'provider.unavailable' && attempts.length && attempts.every(EMPTY_ATTEMPT))) return { outcome: 'empty', usd, why };
        if (run && !finished) return { outcome: 'failed', usd, why: `the run was still ${run.status || 'going'}` };
        if (OUTAGE.has(code) || (!run && [502, 503, 504].includes(r.status))) {
            const retry = Number(j && j.retry_after_seconds);
            return { outcome: 'unavailable', usd, why, ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: Math.ceil(retry) } : {}) };
        }
        return { outcome: 'failed', usd, why };
    }

    async function answer({ question, context, publicText, site, guestKey }) {
        // A known-public page goes as public_context, its site from the site list; any other as the browser sent it.
        let r;
        try {
            r = await fetchImpl(`${aiBase}/api/v1/runs?wait=40000`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serviceToken()}` },
                body: JSON.stringify({
                    workflow: 'network.guest_answer',
                    input: { question, ...(publicText ? { public_context: publicText } : context ? { context } : {}), ...(site ? { site } : {}) },
                    attribution: { service: 'network', type: 'guest', id: guestKey },
                }),
                signal: AbortSignal.timeout(45_000),
            });
        } catch (err) {
            // Refused at the door, nothing ran: OpenVibe.AI is out and nothing was spent. Any other break (a timeout, a
            // connection lost on the way) may have left a run going upstream: its cost is not known.
            const cause = err && err.cause && err.cause.code;
            if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].includes(cause)) return { outcome: 'unavailable', usd: 0, why: String(cause) };
            if (err && err.name === 'TimeoutError') return { outcome: 'failed', usd: null, why: 'timed out' };
            return { outcome: 'unavailable', usd: null, why: String(err && err.message || err).slice(0, 200) };
        }
        const j = await r.json().catch(() => null);
        return outcomeOf(r, j);
    }

    const say = (counted, left) => (left == null ? (counted ? ' That counted.' : ' That did not count.')
        : ` That ${counted ? 'counted' : 'did not count'}: ${left === 0 ? 'no' : left} guest question${left === 1 ? '' : 's'} left today.`);
    const receipt = (counted, left) => ({ counted, ...(left == null ? {} : { left }) });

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
        let held;
        try {
            held = await reserve(day, guestKey, ipKey);
        } catch (err) {
            // The reservation broke off and rolled back: nothing was counted.
            if (log && log.warn) log.warn('[GuestAsk] the reservation could not be written:', err && err.message);
            const left = await leftNow(day, guestKey, ipKey);
            return res.status(502).json({ error: `Vibe could not answer right now. Try again in a moment.${say(false, left)}`, code: 'guest.answer_failed', ...receipt(false, left) });
        }
        if (held.refused === 'paused') {
            const left = await leftNow(day, guestKey, ipKey);
            return res.status(503).json({ error: 'Guest questions are resting for today. That did not count. Sign in (free) to keep asking.', code: 'guest.ai_paused', ...receipt(false, left) });
        }
        if (held.refused === 'limit') {
            return res.status(429).json({ error: `That was today's ${PER_GUEST} guest questions. Sign in (free) to ask up to 100 a day.`, code: 'guest.limit', counted: false, left: 0 });
        }
        let a;
        try {
            const context = clean(b.context, 2000);
            const page = publicContext ? publicPage(context) : null;
            const site = page ? page.site : SITE_RE.test(String(b.site || '')) ? String(b.site) : '';
            a = await answer({ question, context, publicText: page ? page.text : '', site, guestKey });
        } catch (err) {
            a = { outcome: 'failed', usd: null, why: err && err.message };
        }
        // An answer and a refusal count; nothing else does.
        const counts = a.outcome === 'answer' || a.outcome === 'refused';
        const settled = await settle(held.hold, { counted: counts, usd: a.usd });
        const counted = settled ? counts : true;
        const left = settled ? settled.left : await leftNow(day, guestKey, ipKey);
        if (a.outcome === 'answer') {
            return res.json({ answer: a.text, model: a.model, ...receipt(counted, left), ...(a.receipt ? { receipt: a.receipt } : {}) });
        }
        if (a.outcome === 'refused') {
            return res.status(422).json({ error: `Vibe will not answer that.${say(counted, left)}`, code: 'guest.answer_refused', ...receipt(counted, left) });
        }
        if (a.outcome === 'empty') {
            return res.status(502).json({ error: `Vibe had no answer to that. Try asking another way.${say(counted, left)}`, code: 'guest.answer_empty', ...receipt(counted, left) });
        }
        if (log && log.warn) log.warn(`[GuestAsk] no answer (${a.outcome}):`, a.why);
        if (a.outcome === 'unavailable') {
            if (a.retryAfter) res.set('Retry-After', String(a.retryAfter));
            return res.status(502).json({ error: `Vibe is not reachable right now. Try again in a moment.${say(counted, left)}`, code: 'guest.ai_unavailable', ...receipt(counted, left), ...(a.retryAfter ? { retry_after: a.retryAfter } : {}) });
        }
        res.status(502).json({ error: `Vibe could not answer right now. Try again in a moment.${say(counted, left)}`, code: 'guest.answer_failed', ...receipt(counted, left) });
    });

    return { router, challenge, checkProof, _hashOf: hashOf };
}

module.exports = { createGuestAsk, publicPage, MAX_NUMBER, PER_GUEST, PER_ADDRESS };
