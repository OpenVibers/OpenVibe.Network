'use strict';

/**
 * openvibe.network/wallet — the one place a person sees and moves everything they hold (MONEY.md, D12).
 *
 * The page never talks to Billing itself: every site's CSP allows openvibe.network and not
 * billing.openvibe.network, and the person's token must not be exposed to a third origin. So Network forwards the
 * person's own Authorization header to Billing's person routes, exactly as /api/coins/me does for the navbar:
 *
 *   GET  /api/wallet                     Balance + Vibes + OpenCoins + projects + activity, one answer
 *   GET  /api/wallet/rates               Billing's public pack prices and whether payments are open (no person data), cached a minute
 *   POST /api/wallet/transfers           personal Balance → a project's Balance
 *   POST /api/wallet/vibes/from-balance  personal Balance → Vibes, at the pack value rate
 *   POST /api/wallet/topups              Add money: start a provider checkout
 *   GET  /api/wallet/charge/:id          the Vibes Pay sheet's charge (app, item, amount, the person's Vibes)
 *   POST /api/wallet/charge/:id/pay      pay it (once, atomic in Billing)
 *   POST /api/wallet/charge/:id/cancel   cancel it
 *
 * Activity is one list over both currencies. Billing's person API has no history route, so the journal is read from
 * Billing's service API (billing.balance.read) with Network's own service token, scoped by the person's subject id:
 * only that person's rows, never another's. Money stays integer end to end: nano-USD as decimal strings and Vibes as
 * whole numbers, formatted by the browser.
 */

const express = require('express');
const wallet = require('../coins/wallet');
const coinChanges = require('../coins/changes');
const channelPoints = require('../coins/channel-points');
const money = require('../money/reasons');
const config = require('../config');

const TIMEOUT_MS = 3500;
const RATES_TTL_MS = 60_000;
const CHARGE_RE = /^vch_[0-9A-HJKMNP-TV-Z]{26}$/;
// A retried write must carry the same key: the ledger moves money once for it (Billing's rule).
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
// The transactions read is a service-token capability (OpenVibe.Contracts billing.balance.read).
const BALANCE_READ = ['billing.balance.read'];
const SERVICE_AUDIENCE = 'openvibe.billing';

/** Billing's base URL, no trailing slash. */
function billingBase(opts) {
    return String(opts.billingUrl || (config.services && config.services.billing && config.services.billing.internalUrl) || '').replace(/\/+$/, '');
}

function cacheHeaders(res) {
    res.set('Cache-Control', 'private, no-store');
    return res;
}

function text(v, max = 400) {
    return String(v == null ? '' : v).slice(0, max);
}

async function readJson(r) {
    try { return await r.json(); } catch { return null; }
}

/** One request to Billing. The person's own bearer token unless `token` says otherwise. */
async function ask(url, { authorization, method = 'GET', body, timeoutMs = TIMEOUT_MS, assertion } = {}) {
    const headers = { accept: 'application/json' };
    if (authorization) headers.authorization = authorization;
    if (body !== undefined) headers['content-type'] = 'application/json';
    // The person's own subject assertion (ADR-003, the 2026-11-06 amendment; plan H1): Billing checks it
    // against the person the read is for. Only a service-token read needs it; the person's own token is
    // the proof already.
    if (assertion) headers['x-ov-subject-assertion'] = String(assertion);
    const r = await fetch(url, {
        method, headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: r.status, body: await readJson(r) };
}

function personToken(req) {
    const h = String(req.headers.authorization || '');
    return /^Bearer\s+/i.test(h) ? h : '';
}

/** The API is same-origin and reads a person's own money, so a write must carry the page's bearer token: a cookie
 *  session alone could be driven by a cross-site form. */
function bearerOnly(req, res, next) {
    if (!personToken(req)) return res.status(401).json({ error: 'token.missing', detail: 'sign in to move money' });
    return next();
}

function problem(res, status, code, detail) {
    return res.status(status).json({ error: code, detail });
}

/** The charge inside Billing's answer (a wrapper { charge } or the charge itself). */
function chargeIn(body) {
    return body && body.charge && typeof body.charge === 'object' ? body.charge : (body && typeof body === 'object' ? body : null);
}

/**
 * A pay sheet needs the app's name; Billing names it from Network's registry, but if its answer carries only the
 * app id, Network fills the name from the project it owns. An answer with a name is never overwritten.
 */
async function enrichCharge(db, body) {
    const c = chargeIn(body);
    if (!c) return body;
    const app = c.app;
    const appId = typeof app === 'string' ? app : (app && typeof app === 'object' ? app.id : c.app_id);
    if (!/^app_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(appId || ''))) return body;
    const row = await db.prepare('SELECT name FROM dev_apps WHERE id = ?').get(String(appId));
    if (!row || !row.name) return body;
    if (!c.app || typeof c.app !== 'object') c.app = { id: String(appId) };
    if (!c.app.name) c.app.name = row.name;
    if (!c.app_name) c.app_name = row.name;
    return body;
}

/** Forward Billing's answer (status, JSON, code) without inventing a second error language. */
function relay(res, out, detail) {
    cacheHeaders(res);
    if (out && out.body && typeof out.body === 'object') return res.status(out.status).json(out.body);
    return problem(res, 502, 'billing.unavailable', detail);
}

/**
 * Whether Billing takes money now (its `payments` in /api/v1/rates, ops/payments-open.js): open only when Billing says
 * `open: true`. Closed, its own title and message travel as they are, for the wallet to show in place of the buy form;
 * an answer without the field (or a Billing from before it) reads as closed with no words.
 */
function paymentsOf(p) {
    if (p && typeof p === 'object' && p.open === true) return { open: true };
    const title = p && typeof p === 'object' && typeof p.title === 'string' ? text(p.title.trim(), 160) : '';
    const message = p && typeof p === 'object' && typeof p.message === 'string' ? text(p.message.trim(), 400) : '';
    return title && message ? { open: false, title, message } : { open: false };
}

// A promotion that ends this close to a join may end before Billing charges it (Network waits TIMEOUT_MS, Billing
// may finish later): a join resting on it is not sent.
const PROMOTION_GUARD_MS = 60_000;
const plainDollars = (cents) => `$${(Number(cents) / 100).toFixed(2).replace(/\.00$/, '')}`;

/** The plan as Billing offers it now, only the fields the sheet shows. */
function publicOffer(p) {
    return { plan: p.plan, price_cents: Number(p.price_cents), vibes: Number(p.vibes) };
}

/**
 * Why a membership join must not be sent at the approved price, or null if it may: the plan is not offered, its price
 * or the Vibes it takes are above what the person approved, or a promotion it rests on ends within PROMOTION_GUARD_MS.
 */
function priceRefusal(offer, maxCents, maxVibes, nowMs) {
    if (!offer) return 'This plan is not offered just now. Nothing was charged.';
    const cents = Number(offer.price_cents);
    const vibes = Math.round(Number(offer.vibes) * 100);
    if (!Number.isFinite(cents) || !Number.isFinite(vibes)) return 'The price of this plan could not be checked. Nothing was charged.';
    if (cents > maxCents || vibes > Math.round(maxVibes * 100)) {
        return `The price of this plan is now ${plainDollars(cents)} a month (${(vibes / 100).toFixed(2).replace(/\.00$/, '')} Vibes). Nothing was charged.`;
    }
    const promo = offer.promotion;
    const full = offer.full_price_cents == null ? cents : Number(offer.full_price_cents);
    if (promo && full > maxCents) {
        const ends = Date.parse(String(promo.ends_at || ''));
        if (!Number.isFinite(ends) || ends - nowMs < PROMOTION_GUARD_MS) {
            return `The offer on this plan ends now; after it the price is ${plainDollars(full)} a month. Nothing was charged.`;
        }
    }
    return null;
}

// The limits a membership join carries, which Billing must enforce inside the transaction that debits it (refusing a
// join whose price or Vibes are above them). Billing says it does with `join_limits` in its GET /api/me/membership.
const JOIN_LIMITS = ['max_price_cents', 'max_vibes'];
const JOIN_CLOSED = 'Joining a membership from the wallet is paused until Billing holds each join to the price you approved. Nothing was charged.';

/** Whether Billing's membership read says its join enforces every limit in JOIN_LIMITS. Anything else is "no". */
function enforcesJoinLimits(body) {
    const said = body && Array.isArray(body.join_limits) ? body.join_limits : [];
    return JOIN_LIMITS.every((l) => said.includes(l));
}

function needsSignIn(res, out) {
    return out && (out.status === 401 || out.status === 403);
}

// ── Activity: one row per currency movement on the person's own accounts ─────────────────────────

function titleCase(s) {
    return String(s || 'Activity').replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

/** The reason key a journal row means: Billing's type, refined by the metadata that separates its shapes. */
function keyOf(t, m) {
    if (t.type === 'credit' && m.credit === 'settle') return 'credit:settle';
    if (t.type === 'credit' && m.credit === 'topup') return 'credit:topup';
    if (t.type === 'purchase' && m.balance === 'vibes_from_balance') return 'purchase:vibes_from_balance';
    if (t.type === 'purchase' && m.store_purchase) return 'purchase:store';
    if (t.type === 'purchase' && (m.vibes_charge || m.vibes_charge_id || m.charge === 'vibes_pay' || m.app_name)) return 'purchase:app';
    if (t.type === 'purchase') return 'purchase:vibes';
    return String(t.type || '');
}

/** The label and the second line of what a journal transaction was, from its type and metadata.
 *  The words come from billing.money-reason@1, so this fallback reads like Billing's own activity. */
function describe(t) {
    const m = (t && t.metadata) || {};
    // A row carried over from OpenVibe.Live's own ledger at the move to Billing (type import; 12-11: all eight of the
    // owner's Vibes lines read "for something on OpenVibe"). Each keeps its Live record: a purchase or a tip reads as one
    // does today, the move itself says so.
    if (t && t.type === 'import') {
        const live = m.live && typeof m.live === 'object' ? m.live : null;
        const was = live ? String(live.type || '') : '';
        if (was === 'purchase' || was === 'donation') {
            const d = money.describe(was === 'purchase' ? 'purchase:vibes' : 'donation', { site: 'billing' });
            const said = was === 'donation' && live.message ? text(live.message, 80) : '';
            return { label: d.text, detail: said || 'On OpenVibe.Live, before Billing', subject: d.subject, reason_key: d.key };
        }
        if (m.opening_balance != null) return { label: 'for moving your OpenVibe.Live balance to Billing', detail: '', subject: null, reason_key: 'import:opening_balance' };
        return { label: 'for something carried over from OpenVibe.Live', detail: '', subject: null, reason_key: 'import' };
    }
    const key = keyOf(t, m);
    let detail = '';
    if (key === 'credit:settle') detail = m.model ? String(m.model) : 'Metered usage';
    else if (key === 'credit:topup') detail = 'Balance top-up';
    else if (key === 'balance_transfer') detail = m.to_project_id ? String(m.to_project_id) : 'Project Balance';
    else if (key === 'donation') detail = m.message ? text(m.message, 80) : 'Live tip';
    else if (key === 'subscription' || key === 'subscription_share') detail = 'Recurring';
    else if (key === 'refund' || key === 'vibes_refund') detail = 'Returned';
    else if (key === 'vibes_charge') detail = 'Vibes Pay';
    else if (key === 'cashout_paid' || key === 'cashout_request') detail = 'Payable';
    const d = money.describe(key, { site: 'billing' });
    return { label: d.text, detail, subject: d.subject, reason_key: d.key };
}

/** The person's two spendable parts of one journal transaction, in display order: Balance, then Vibes. */
function partsOf(subject, t) {
    const entries = t && Array.isArray(t.entries) ? t.entries : [];
    let vibes = 0;
    let nano = 0n;
    let sawVibes = false;
    let sawNano = false;
    for (const e of entries) {
        const a = e && e.account;
        if (!a || !a.owner) continue;
        if (a.currency === 'vibes-bits' && a.kind === 'user_credit' && String(a.owner) === subject) {
            vibes += Number(e.amount) || 0;
            sawVibes = true;
        } else if (a.currency === 'nano-usd' && a.kind === 'usd_credit'
            && (String(a.owner) === subject || String(a.owner) === `user:${subject}`)) {
            nano += BigInt(String(e.amount == null ? 0 : e.amount));
            sawNano = true;
        }
    }
    const parts = [];
    if (sawNano && nano !== 0n) parts.push({ kind: 'balance', amount: nano.toString() });
    if (sawVibes && vibes !== 0) parts.push({ kind: 'vibes', amount: vibes });
    return parts;
}

/**
 * One row per transaction: a purchase of Vibes with Balance moves both currencies at once, and the page shows it as a
 * single "Got N Vibes with your Balance" row with both amounts, not as two movements. Vibes count only the spendable
 * user_credit, never creator payable; Balance counts only usd_credit, never sandbox.
 */
function mapActivity(subject, transactions) {
    if (!subject || !Array.isArray(transactions)) return [];
    const rows = [];
    for (const t of transactions) {
        if (!t || !t.id) continue;
        const parts = partsOf(subject, t);
        if (!parts.length) continue;
        const d = describe(t);
        rows.push({
            id: String(t.id), at: t.created_at, label: d.label, detail: d.detail,
            subject: d.subject || null, reason_key: d.reason_key || null,
            kinds: parts.map((p) => p.kind), parts,
        });
    }
    // Newest first; the same timestamp keeps journal order (Billing pages newest first already).
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return rows.slice(0, 100);
}

/** A Billing /api/me/activity row, already in the person's shape, as this page's parts. */
function personPart(kind, amount) {
    const k = personKind(kind);
    if (!k || amount == null) return null;
    if (k === 'vibes' && Number.isSafeInteger(Number(amount)) && Number(amount) !== 0) return { kind: 'vibes', amount: Number(amount) };
    if (k === 'balance' && /^-?[0-9]{1,19}$/.test(String(amount)) && BigInt(String(amount)) !== 0n) return { kind: 'balance', amount: String(amount) };
    return null;
}

function partsOfPersonRow(row) {
    if (!row || typeof row !== 'object') return null;
    if (Array.isArray(row.parts)) {
        const parts = row.parts.map((p) => personPart(p && (p.kind || p.currency), p && (p.amount_nano_usd != null ? p.amount_nano_usd : p.amount))).filter(Boolean);
        return parts.length ? parts : null;
    }
    // A route may already answer one object of { balance, vibes } amounts.
    const both = row.amounts && typeof row.amounts === 'object' ? row.amounts : (row.amount && typeof row.amount === 'object' ? row.amount : null);
    if (both) {
        const parts = [personPart('balance', both.balance != null ? both.balance : both.nano_usd), personPart('vibes', both.vibes != null ? both.vibes : both.bits)].filter(Boolean);
        return parts.length ? parts : null;
    }
    // One row may carry its two amounts as named fields.
    if (row.balance_nano_usd != null || row.nano_usd != null || row.vibes != null || row.amount_vibes != null) {
        const parts = [
            personPart('balance', row.balance_nano_usd != null ? row.balance_nano_usd : row.nano_usd),
            personPart('vibes', row.vibes != null && typeof row.vibes !== 'object' ? row.vibes : row.amount_vibes),
        ].filter(Boolean);
        if (parts.length) return parts;
    }
    const kind = personKind(row.kind || row.currency);
    const amount = row.amount_nano_usd != null ? row.amount_nano_usd
        : row.nano_usd != null ? row.nano_usd
            : row.amount_bits != null ? row.amount_bits
                : row.amount;
    const one = personPart(kind, amount);
    return one ? [one] : null;
}

function personKind(v) {
    const s = String(v || '').toLowerCase();
    if (s === 'vibes' || s === 'vibes-bits' || s === 'user_credit') return 'vibes';
    if (s === 'balance' || s === 'usd' || s === 'nano-usd' || s === 'usd-cents' || s === 'usd_credit') return 'balance';
    return null;
}

/**
 * Billing's GET /api/me/activity (the person's own token) in either plausible shape: the journal transactions it
 * already has (entries per account), or one row per movement. Null means "not that shape" so the caller can use the
 * marked fallback below. Grouping is by transaction id, so a from-Balance purchase stays one row.
 */
function mapPersonActivity(subject, body) {
    const list = body && (body.activity || body.transactions || body.items || body.entries);
    if (!Array.isArray(list)) return null;
    if (list.length && list.every((t) => t && Array.isArray(t.entries))) return mapActivity(subject, list);
    const grouped = new Map();
    for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const parts = partsOfPersonRow(item);
        if (!parts) continue;
        const id = String(item.transaction_id || item.txn_id || item.id || `${item.at || item.created_at || ''}:${parts[0].kind}`);
        const at = item.at || item.created_at || item.date || null;
        const label = text(item.label || item.description || item.title || 'Activity', 120);
        const detail = text(item.detail || item.subtitle || '', 120);
        const anchors = item.subject && typeof item.subject === 'object' && item.subject.name
            ? { name: text(item.subject.name, 160), url: item.subject.url ? text(item.subject.url, 500) : null } : null;
        const row = grouped.get(id) || { id, at, label, detail, parts: [], subject: anchors, reason_key: item.reason_key || null };
        if (anchors) row.subject = anchors;
        for (const p of parts) if (!row.parts.some((x) => x.kind === p.kind)) row.parts.push(p);
        grouped.set(id, row);
    }
    const rows = [...grouped.values()].filter((r) => r.parts.length);
    for (const row of rows) {
        row.parts.sort((a, b) => (a.kind === 'balance' ? -1 : 1));
        row.kinds = row.parts.map((p) => p.kind);
    }
    rows.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return rows.slice(0, 100);
}

// ── Routes ──────────────────────────────────────────────────────────────────────────────────────

module.exports = function createWalletRoutes(db, requireAuth, opts = {}) {
    const r = express.Router();
    const billingUrl = billingBase(opts);
    const selfToken = typeof opts.selfToken === 'function' ? opts.selfToken : null;
    let ratesCache = { at: 0, body: null };
    // Bumped each time Billing refuses a buy as closed: a rates read that went out before it is not cached (it may
    // say open from before the refusal).
    let refusals = 0;

    const json = express.json({ limit: '16kb' });

    /**
     * Billing's public rates (packs, bits per USD): no person data, safe to cache for a minute. When Billing does not
     * answer, the last prices still show, but payments read as closed (with no words, so the page uses its own plain
     * ones): only a fresh answer from Billing can say they are open.
     */
    function stale() {
        const b = ratesCache.body;
        if (!b) return null;
        return b.payments.open ? { ...b, payments: { open: false }, providers: {} } : b;
    }
    async function rates() {
        if (ratesCache.body && Date.now() - ratesCache.at < RATES_TTL_MS) return ratesCache.body;
        if (!billingUrl) return null;
        const seen = refusals;
        try {
            const out = await ask(`${billingUrl}/api/v1/rates`, { timeoutMs: 2000 });
            if (out.status !== 200 || !out.body || seen !== refusals) return stale();
            const b = out.body;
            ratesCache = {
                at: Date.now(),
                body: {
                    bits_per_usd: Number(b.bits_per_usd) || 100,
                    min_purchase_bits: Number(b.min_purchase_bits) || 100,
                    packages: Array.isArray(b.packages) ? b.packages.filter((p) => p && Number.isInteger(Number(p.bits))).slice(0, 12)
                        .map((p) => ({ bits: Number(p.bits), price_cents: Number(p.price_cents) || 0 })) : [],
                    providers: b.providers && typeof b.providers === 'object' ? b.providers : {},
                    payments: paymentsOf(b.payments),
                },
            };
            return ratesCache.body;
        } catch {
            return stale();
        }
    }

    /**
     * Billing refused a buy as closed (409 billing.payments_closed): that is its word now, whatever the minute's cache
     * says. The cached prices stay as information, closed with the refusal's words, and the next rates read asks Billing
     * again (only a fresh answer from it can say open).
     */
    function closedByRefusal(out) {
        if (!out || out.status !== 409 || !out.body || out.body.code !== 'billing.payments_closed') return;
        refusals += 1;
        const b = ratesCache.body;
        if (!b) return;
        const words = paymentsOf(out.body.details && out.body.details.payments);
        ratesCache = { at: 0, body: { ...b, payments: { ...words, open: false }, providers: {} } };
    }

    /**
     * The person's activity: Billing's GET /api/me/activity with their OWN token first (the same CORS as
     * /api/me/balance). While that route is not in Billing yet (it lands in the d12-billing-balance PR), a clearly
     * marked TEMPORARY FALLBACK reads the journal with Network's service token. The fallback is not seeded as a
     * default grant: without an operator's explicit billing.balance.read grant it reads nothing.
     */
    /**
     * The person's own subject assertion for a service-token read of their money (ADR-003, the 2026-11-06
     * amendment; plan H1). Network asks its own mint route for it: the person's Network token is on the
     * request, and without it nothing is signed (so a read for a person whose token is not here has no
     * assertion and travels the old way).
     */
    async function mintAssertion(req, subject) {
        if (!selfToken) return null;
        const auth = personToken(req);
        if (!auth) return null;
        const token = selfToken('openvibe.network', ['identity.subject.resolve']);
        if (!token) return null;
        const net = String(opts.networkInternalUrl || config.internalUrl || `http://127.0.0.1:${config.port || 4000}`).replace(/\/+$/, '');
        try {
            const res = await fetch(`${net}/internal/subject-assertions`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
                body: JSON.stringify({ user_token: auth.replace(/^Bearer\s+/i, '').trim(), audience: 'openvibe.billing', subject }),
                signal: AbortSignal.timeout(2500),
            });
            if (!res.ok) return null;
            const out = await res.json().catch(() => null);
            return (out && out.assertion) || null;
        } catch {
            return null;
        }
    }

    // The answer's `state` is 'open' when a read answered (its rows, maybe none: a person with no history) and
    // 'unavailable' when neither read did, so the page never says "No activity yet" for a history it could not read.
    // Without a subject there is no Billing history to read: an empty, answered list.
    async function activityOf(req) {
        const subject = req.user && req.user.subject_id;
        if (!subject) return { rows: [], source: 'none', state: 'open' };
        const auth = personToken(req);
        if (auth) {
            try {
                const out = await ask(`${billingUrl}/api/me/activity?limit=80`, { authorization: auth, timeoutMs: 2500 });
                if (out.status === 200) {
                    const rows = mapPersonActivity(subject, out.body);
                    if (rows) return { rows, source: 'person', state: 'open' };
                }
            } catch { /* the fallback below covers a Network error */ }
        }
        // TEMPORARY FALLBACK — Billing has no person-token activity route yet. Remove it when /api/me/activity ships;
        // it is a service read (billing.balance.read) scoped to this signed-in person's subject, and Network does not
        // seed that capability by default.
        const unread = { rows: [], source: 'none', state: 'unavailable' };
        if (!selfToken) return unread;
        const token = selfToken(SERVICE_AUDIENCE, BALANCE_READ);
        if (!token) return unread;
        try {
            // The person's own assertion: Network reads their journal with its service token, so it
            // shows Billing the person's own answer instead of Network's word (ADR-003, plan H1).
            const assertion = await mintAssertion(req, subject);
            const out = await ask(`${billingUrl}/api/v1/transactions?subject=${encodeURIComponent(subject)}&limit=80`, { authorization: `Bearer ${token}`, assertion });
            if (out.status !== 200 || !out.body || !Array.isArray(out.body.transactions)) return unread;
            return { rows: mapActivity(subject, out.body.transactions), source: 'journal', state: 'open' };
        } catch {
            return unread;
        }
    }

    // ── GET /api/wallet ──────────────────────────────────────
    // One answer for the page: two person reads forwarded with the person's token, the journal read with Network's
    // service token, the pack prices, and OpenCoins from Network's own ledger. A service that is down or not open
    // yet nulls its part and says so; the rest still draws.
    r.get('/', requireAuth, async (req, res) => {
        if (!billingUrl) return problem(res, 503, 'billing.unavailable', 'Billing is not configured');
        cacheHeaders(res);
        const auth = personToken(req);
        const [balance, vibes, activityAnswer, priceList] = await Promise.all([
            auth ? ask(`${billingUrl}/api/me/balance`, { authorization: auth }).catch(() => null) : null,
            auth ? ask(`${billingUrl}/api/me/vibes`, { authorization: auth }).catch(() => null) : null,
            activityOf(req),
            rates(),
        ]);

        const out = {
            opencoins: Number(await wallet.getBalance(db, req.user.id)) || 0,
            balance: null,
            vibes: null,
            projects: [],
            activity: activityAnswer.rows,
            activity_source: activityAnswer.source,
            rates: priceList,
            state: { balance: 'unavailable', vibes: 'unavailable', activity: activityAnswer.state },
        };

        if (balance && balance.status === 200 && balance.body && balance.body.personal) {
            out.balance = balance.body;
            out.state.balance = 'open';
            const projects = Array.isArray(balance.body.projects) ? balance.body.projects : [];
            if (projects.length) {
                const ids = projects.map((p) => p && p.owner && p.owner.id).filter((id) => /^prj_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(id || '')));
                const names = new Map();
                if (ids.length) {
                    try {
                        const rows = await db.prepare(`SELECT id, name FROM dev_projects WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
                        for (const row of rows) names.set(row.id, row.name);
                    } catch { /* names are a nicety: the balance still shows */ }
                }
                out.projects = projects
                    .filter((p) => p && p.owner && /^prj_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(p.owner.id || '')))
                    .map((p) => ({
                        id: p.owner.id,
                        name: names.get(p.owner.id) || 'Project',
                        url: `https://openvibe.services/projects/${encodeURIComponent(p.owner.id)}`,
                        balance_nano_usd: String(p.balance_nano_usd || '0'),
                        held_nano_usd: String(p.held_nano_usd || '0'),
                        available_nano_usd: String(p.available_nano_usd || '0'),
                    }));
            }
        } else if (balance && balance.status === 404) {
            out.state.balance = 'closed';
        }

        if (vibes && vibes.status === 200 && vibes.body && Number.isFinite(Number(vibes.body.credit))) {
            // scale (Billing 12-04, D13): 2 at par, when 1.00 Vibes is a dollar and the page shows units / 100.
            out.vibes = { credit: Number(vibes.body.credit), payable: Number(vibes.body.payable) || 0, bits_per_usd: Number(vibes.body.bits_per_usd) || (priceList ? priceList.bits_per_usd : 100),
                scale: Number(vibes.body.scale) === 2 ? 2 : 0 };
            // Their standing counts Vibes their own token has read (server/identity/standing.js).
            require('../identity/standing').noteVibes(req.user && req.user.subject_id, out.vibes);
            out.state.vibes = 'open';
        } else if (vibes && vibes.status === 409) {
            out.state.vibes = 'not_authoritative';
        } else if (vibes && vibes.status === 429) {
            // A read limit, not a closed currency: the page says busy, never "Opening soon" (UI note #280).
            out.state.vibes = 'busy';
        }

        return res.json(out);
    });

    // ── GET /api/wallet/changes ──────────────────────────────
    // Ask 273: one call for what changed in the person's balances since they last looked, per
    // currency: Vibes from Billing (the person's own token, forwarded), OpenCoins from Network's
    // own ledger, and one channel's points from Live (the bar names the channel with ?streamer=).
    // A currency that is down or not open yet nulls its part and says so; the rest still draws.
    function liveOf() {
        const url = String(opts.liveUrl || (config.services && config.services.live && config.services.live.internalUrl) || '').replace(/\/+$/, '');
        if (!url) return null;
        const token = typeof selfToken === 'function' ? selfToken('openvibe.live', ['live.channel_points.read']) : null;
        return { url, token };
    }
    r.get('/changes', requireAuth, async (req, res) => {
        cacheHeaders(res);
        const auth = personToken(req);
        const limit = req.query.limit;
        const [vibes, opencoins, points] = await Promise.all([
            (async () => {
                if (!auth || !billingUrl) return { part: null, state: 'unavailable' };
                try {
                    const qs = new URLSearchParams({ currency: 'vibes', ...(limit != null ? { limit: String(limit) } : {}),
                        ...(req.query.since_vibes != null && req.query.since_vibes !== '' ? { since: String(req.query.since_vibes) } : {}) });
                    const out = await ask(`${billingUrl}/api/me/balances/changes?${qs}`, { authorization: auth });
                    if (out.status === 200 && out.body) return { part: out.body, state: 'open' };
                    if (out.status === 409) return { part: null, state: 'not_authoritative' };
                    return { part: null, state: 'unavailable' };
                } catch { return { part: null, state: 'unavailable' }; }
            })(),
            (async () => {
                try {
                    return { part: await coinChanges.changes(db, req.user.id, { currency: 'opencoins', since: req.query.since_opencoins, limit }), state: 'open' };
                } catch (e) { return { part: null, state: 'unavailable', error: e.code || 'coins.unavailable' }; }
            })(),
            (async () => {
                if (req.query.streamer == null || req.query.streamer === '') return { part: null, state: 'needs_streamer' };
                try {
                    return {
                        part: await channelPoints.changes(db, {
                            live: liveOf(), userId: req.user.id, subject: req.user.subject_id, streamerId: req.query.streamer,
                            since: req.query.since_channel_points, limit,
                        }),
                        state: 'open',
                    };
                } catch (e) {
                    if (e && e.code === 'channel_points.unlinked') return { part: null, state: 'unlinked' };
                    return { part: null, state: 'unavailable', error: (e && e.code) || 'channel_points.unavailable' };
                }
            })(),
        ]);
        return res.json({
            vibes: vibes.part, opencoins: opencoins.part, channel_points: points.part,
            state: { vibes: vibes.state, opencoins: opencoins.state, channel_points: points.state },
        });
    });

    // ── PUT /api/wallet/changes/read { currency, cursor } ────
    // "I looked", per currency: vibes is stored by Billing (the person's token, forwarded),
    // opencoins here. A write needs the page's bearer token, like every money write.
    r.put('/changes/read', requireAuth, bearerOnly, json, async (req, res) => {
        cacheHeaders(res);
        const b = req.body || {};
        const currency = String(b.currency || 'opencoins');
        const cursor = b.cursor;
        if (currency === 'vibes') {
            if (!billingUrl) return problem(res, 502, 'billing.unavailable', 'Billing is not configured');
            try {
                const out = await ask(`${billingUrl}/api/me/balances/read`, { authorization: personToken(req), method: 'PUT', body: { currency, cursor } });
                if (out && out.body && typeof out.body === 'object') return res.status(out.status).json(out.body);
                return problem(res, 502, 'billing.unavailable', 'the read state is unavailable');
            } catch { return problem(res, 502, 'billing.unavailable', 'the read state is unavailable'); }
        }
        if (currency === 'channel-points') {
            try {
                return res.json(await channelPoints.markRead(db, req.user.id, b.streamer, cursor));
            } catch (e) {
                return problem(res, e.status || 500, e.code || 'channel_points.unavailable', e.message);
            }
        }
        if (currency !== 'opencoins') return problem(res, 422, 'wallet.invalid_currency', 'currency is vibes, opencoins or channel-points');
        try {
            return res.json(await coinChanges.markRead(db, req.user.id, { currency, cursor }));
        } catch (e) {
            return problem(res, e.status || 500, e.code || 'coins.unavailable', e.message);
        }
    });

    // ── GET /api/wallet/rates ────────────────────────────────
    r.get('/rates', async (_req, res) => {
        const body = await rates();
        if (!body) return problem(res, 503, 'billing.rates_unavailable', 'prices are unavailable right now');
        res.set('Cache-Control', 'private, max-age=60');
        return res.json(body);
    });

    // ── POST /api/wallet/transfers ───────────────────────────
    r.post('/transfers', bearerOnly, json, async (req, res) => {
        const b = req.body || {};
        const amount = String(b.amount_nano_usd == null ? '' : b.amount_nano_usd);
        if (!/^[1-9][0-9]{0,18}$/.test(amount)) return problem(res, 422, 'wallet.invalid_amount', 'amount_nano_usd is a positive integer of nano-USD');
        if (!/^prj_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(b.to_project_id || ''))) return problem(res, 422, 'wallet.invalid_project', 'to_project_id is a project id');
        const key = String(b.idempotency_key || '').trim();
        if (!KEY_RE.test(key)) return problem(res, 422, 'wallet.invalid_key', 'idempotency_key is 8-128 letters, digits, dot, colon, underscore or dash');
        try {
            const out = await ask(`${billingUrl}/api/me/balance/transfers`, {
                authorization: personToken(req), method: 'POST',
                body: { to_project_id: String(b.to_project_id), amount_nano_usd: amount, idempotency_key: key },
            });
            return relay(res, out, 'the transfer is unavailable');
        } catch { return problem(res, 502, 'billing.unavailable', 'the transfer is unavailable'); }
    });

    // ── POST /api/wallet/vibes/from-balance ──────────────────
    r.post('/vibes/from-balance', bearerOnly, json, async (req, res) => {
        const b = req.body || {};
        const vibes = Number(b.vibes);
        if (!Number.isSafeInteger(vibes) || vibes <= 0) return problem(res, 422, 'wallet.invalid_amount', 'vibes is a positive whole number');
        const key = String(b.idempotency_key || '').trim();
        if (!KEY_RE.test(key)) return problem(res, 422, 'wallet.invalid_key', 'idempotency_key is 8-128 letters, digits, dot, colon, underscore or dash');
        try {
            const out = await ask(`${billingUrl}/api/me/vibes/from-balance`, {
                authorization: personToken(req), method: 'POST',
                body: { vibes, idempotency_key: key },
            });
            closedByRefusal(out);
            return relay(res, out, 'the Vibes purchase is unavailable');
        } catch { return problem(res, 502, 'billing.unavailable', 'the Vibes purchase is unavailable'); }
    });

    // ── Membership (12-08; the owner's 12-07 §10): the person's membership, both plans at their price, join, cancel ──
    // Billing's /api/me/membership with the person's own token; Billing charges the Vibes and holds the membership.
    r.get('/membership', bearerOnly, async (req, res) => {
        try {
            const out = await ask(`${billingUrl}/api/me/membership`, { authorization: personToken(req), timeoutMs: 4000 });
            return relay(res, out, 'the membership is unavailable');
        } catch { return problem(res, 502, 'billing.unavailable', 'the membership is unavailable'); }
    });
    r.post('/membership', bearerOnly, json, async (req, res) => {
        const b = req.body || {};
        const plan = String(b.plan || '');
        if (!['plus', 'pro'].includes(plan)) return problem(res, 422, 'wallet.invalid_plan', 'plan is plus or pro');
        const key = String(b.idempotency_key || '').trim();
        if (!KEY_RE.test(key)) return problem(res, 422, 'wallet.invalid_key', 'idempotency_key is 8-128 letters, digits, dot, colon, underscore or dash');
        // The price the person approved on the sheet (its dollars and the Vibes it takes) is the most this join may
        // debit. A join without it is never sent; Billing holds the join to it (below).
        const maxCents = b.max_price_cents;
        if (!Number.isSafeInteger(maxCents) || maxCents < 0) return problem(res, 422, 'wallet.invalid_amount', 'max_price_cents is the price approved, a whole number of cents');
        const maxVibes = b.max_vibes;
        if (typeof maxVibes !== 'number' || !Number.isFinite(maxVibes) || maxVibes < 0 || !Number.isSafeInteger(Math.round(maxVibes * 100)) || Math.abs(maxVibes * 100 - Math.round(maxVibes * 100)) > 1e-6) {
            return problem(res, 422, 'wallet.invalid_amount', 'max_vibes is the Vibes approved, at most two decimals');
        }
        // Billing debits the price it reads when it charges, and that price can rise after any read Network makes (an
        // operator ends the promotion it rests on, a price-book change takes effect). Only Billing can hold the join to
        // the approved price, in the transaction that debits it. So the join is sent only to a Billing that says, in
        // the read just before, that its join enforces both limits (JOIN_LIMITS); one that does not gets no join at
        // all, and nothing is charged. The read also refuses at once a price already above the approval.
        // Nothing read, nothing sent: a join is never charged on a price nobody checked.
        let offer;
        try {
            const now = await ask(`${billingUrl}/api/me/membership`, { authorization: personToken(req), timeoutMs: 4000 });
            if (now.status < 200 || now.status >= 300) return relay(res, now, 'the membership price could not be checked; nothing was charged');
            if (!enforcesJoinLimits(now.body)) return cacheHeaders(res).status(503).json({ error: 'wallet.membership_join_closed', detail: JOIN_CLOSED });
            offer = ((now.body && Array.isArray(now.body.plans)) ? now.body.plans : []).find((p) => p && p.plan === plan);
        } catch { return problem(res, 502, 'billing.unavailable', 'the membership price could not be checked; nothing was charged'); }
        const refused = priceRefusal(offer, maxCents, maxVibes, Date.now());
        if (refused) return cacheHeaders(res).status(409).json({ error: 'wallet.price_changed', detail: refused, plan: offer ? publicOffer(offer) : null });
        try {
            const out = await ask(`${billingUrl}/api/me/membership`, {
                authorization: personToken(req), method: 'POST',
                body: { plan, idempotency_key: key, max_price_cents: maxCents, max_vibes: maxVibes },
            });
            return relay(res, out, 'the membership could not be started');
        } catch { return problem(res, 502, 'billing.unavailable', 'the membership could not be started'); }
    });
    r.post('/membership/cancel', bearerOnly, json, async (req, res) => {
        try {
            const out = await ask(`${billingUrl}/api/me/membership/cancel`, { authorization: personToken(req), method: 'POST', body: {} });
            return relay(res, out, 'the membership could not be cancelled');
        } catch { return problem(res, 502, 'billing.unavailable', 'the membership could not be cancelled'); }
    });

    // ── POST /api/wallet/topups ──────────────────────────────
    r.post('/topups', bearerOnly, json, async (req, res) => {
        const b = req.body || {};
        const amount = Number(b.amount_cents);
        if (!Number.isSafeInteger(amount) || amount <= 0) return problem(res, 422, 'wallet.invalid_amount', 'amount_cents is a positive whole number');
        if (!/^[a-z0-9-]{2,32}$/.test(String(b.provider || ''))) return problem(res, 422, 'wallet.invalid_provider', 'choose a payment provider');
        try {
            const out = await ask(`${billingUrl}/api/me/credits/topups`, {
                authorization: personToken(req), method: 'POST',
                body: { provider: String(b.provider), amount_cents: amount },
            });
            closedByRefusal(out);
            return relay(res, out, 'the top-up is unavailable');
        } catch { return problem(res, 502, 'billing.unavailable', 'the top-up is unavailable'); }
    });

    // ── Vibes Pay: the pay sheet's charge ────────────────────
    function chargeId(req, res) {
        const id = String(req.params.id || '');
        if (!CHARGE_RE.test(id)) { problem(res, 404, 'wallet.charge_not_found', 'no such payment link'); return null; }
        return id;
    }

    r.get('/charge/:id', requireAuth, async (req, res) => {
        const id = chargeId(req, res);
        if (!id) return;
        try {
            const out = await ask(`${billingUrl}/api/me/vibes/charges/${encodeURIComponent(id)}`, { authorization: personToken(req) });
            if (needsSignIn(res, out)) return relay(res, out, 'sign in again to see this payment');
            if (out.status === 200 && out.body) await enrichCharge(db, out.body).catch(() => { /* the name is a nicety */ });
            return relay(res, out, 'this payment link is unavailable');
        } catch { return problem(res, 502, 'billing.unavailable', 'this payment link is unavailable'); }
    });

    r.post('/charge/:id/pay', bearerOnly, json, async (req, res) => {
        const id = chargeId(req, res);
        if (!id) return;
        const b = req.body || {};
        const key = String(b.idempotency_key || '').trim();
        if (!KEY_RE.test(key)) return problem(res, 422, 'wallet.invalid_key', 'idempotency_key is 8-128 letters, digits, dot, colon, underscore or dash');
        try {
            const out = await ask(`${billingUrl}/api/me/vibes/charges/${encodeURIComponent(id)}/pay`, {
                authorization: personToken(req), method: 'POST',
                body: { idempotency_key: key },
            });
            return relay(res, out, 'the payment could not be completed');
        } catch { return problem(res, 502, 'billing.unavailable', 'the payment could not be completed'); }
    });

    r.post('/charge/:id/cancel', bearerOnly, json, async (req, res) => {
        const id = chargeId(req, res);
        if (!id) return;
        try {
            const out = await ask(`${billingUrl}/api/me/vibes/charges/${encodeURIComponent(id)}/cancel`, {
                authorization: personToken(req), method: 'POST', body: {},
            });
            return relay(res, out, 'the payment could not be cancelled');
        } catch { return problem(res, 502, 'billing.unavailable', 'the payment could not be cancelled'); }
    });

    return r;
};

module.exports.mapActivity = mapActivity;
module.exports.priceRefusal = priceRefusal;
module.exports.describe = describe;
module.exports.enrichCharge = enrichCharge;
module.exports.mapPersonActivity = mapPersonActivity;
