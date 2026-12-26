'use strict';
/**
 * The menu's AI plans (plan AD.37 "Shared ov-usage in every menu", AD.39 item 9): what is left of the person's coding
 * agents' plan windows (Claude Code's week, Codex's five hours …) and when each resets, read from OpenVibe.Codes
 * (GET /api/v1/me/spare) with the person's own token. Every site's connect-src allows openvibe.network and none allows
 * openvibe.codes, so the menu asks here, the same way it gets Vibes beside OpenCoins (server/coins/routes.js).
 *
 *   GET /api/me/usage → { agents: [{ agent, name, windows: [{ name, left_pct, resets_at }],
 *                                    credits: [{ name, balance, currency, expires_at }] }], more }
 *
 * Only agents with a window whose use is known or a credit that expires soon, at most six with three windows and two
 * credits each. A credit (plan card 59: a promotional API credit, a trial, a bonus, from Codes' own `credit_expiry`
 * list) is not a window: what is left of it is lost at `expires_at` and nothing comes back, so it never carries a
 * reset and never sits among the windows. Only one with a known balance above zero that expires within the next
 * 14 days is passed on, soonest first; one already past its expiry is left out on every answer, also from the minute
 * it is kept. An item among the windows that reads as a credit (a dated expiry with a credit kind or no reset;
 * server/usage/credit.js) is dropped. The agents with plan windows are the six the menu showed before credits came; one
 * with only credits takes a place left over.
 * Codes not answering within two seconds, or answering anything but a list, is an empty list: the menu leaves the box
 * out, it never shows an error.
 * Each person's answer is kept for a minute, so opening menus on several sites asks Codes once.
 */
const express = require('express');
const config = require('../config');
const { isCredit } = require('./credit');

const TIMEOUT_MS = 2000;
const KEEP_MS = 60_000;
const KEEP_MAX = 5000;
const MORE = 'https://openvibe.codes/settings/spare';
const SOON_MS = 14 * 86400_000;
const AGENTS_MAX = 6;
const CREDITS_KEPT = 10;

/** A balance that was read: a number, or a number as text (no null, empty, true or Infinity). */
const known = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v));
/** A balance to the cent, or null when it is unknown or does not fit (a huge one would turn into Infinity). */
const cents = (v) => { if (!known(v)) return null; const n = Math.round(Number(v) * 100) / 100; return Number.isFinite(n) ? n : null; };

/** When the credit expires, as an ISO time, or null for no readable time. */
function expiryOf(at) {
    const ms = typeof at === 'string' ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** The credits still worth seeing at `at`: not yet expired and expiring within `within`, soonest first. */
function soon(credits, at, within = SOON_MS) {
    return credits.filter((c) => { const ms = Date.parse(c.expires_at) - at; return ms > 0 && ms <= within; })
        .sort((x, y) => Date.parse(x.expires_at) - Date.parse(y.expires_at));
}

/**
 * The agents to show at `at`, from what was read (and kept for a minute): each one's credits that have not expired
 * meanwhile, two at most. The agents with plan windows are the same six the menu showed before credits came (a Shared
 * build that draws only windows must not lose one to an agent with a credit); one with only credits takes a place
 * left over, in Codes' order.
 */
function live(agents, at) {
    const all = agents.map((a) => ({ ...a, credits: soon(a.credits, at).slice(0, 2) }));
    const planned = new Set(all.filter((a) => a.windows.length).slice(0, AGENTS_MAX));
    let room = AGENTS_MAX - planned.size;
    return all.filter((a) => planned.has(a) || (!a.windows.length && a.credits.length && room-- > 0));
}

/**
 * Codes' answer, read once: every agent's known windows and its credits with a known balance above zero, soonest
 * first. Enough is kept for `live` to choose from all minute (credits that could come within the 14 days by then);
 * no key or account passes.
 */
function read(body, at = Date.now()) {
    const agents = Array.isArray(body && body.agents) ? body.agents : [];
    const all = agents.filter((a) => a && typeof a === 'object').map((a) => ({
        agent: String(a.agent || '').slice(0, 60),
        name: String(a.name || a.agent || '').slice(0, 60),
        windows: (Array.isArray(a.windows) ? a.windows : [])
            .filter((w) => w && Number.isFinite(Number(w.used_pct)) && w.used_pct !== null && !isCredit(w))
            .slice(0, 3)
            .map((w) => ({ name: String(w.name || '').slice(0, 40), left_pct: Math.max(0, Math.min(100, 100 - Math.round(Number(w.used_pct)))), resets_at: typeof w.resets_at === 'string' ? w.resets_at.slice(0, 40) : null })),
        credits: soon((Array.isArray(a.credit_expiry) ? a.credit_expiry : [])
            .filter((c) => c && typeof c === 'object' && expiryOf(c.expires_at) && cents(c.balance) > 0)
            .map((c) => ({
                name: String(c.name || 'credit').slice(0, 40),
                balance: cents(c.balance),
                currency: typeof c.currency === 'string' && /^[A-Za-z]{3,8}$/.test(c.currency) ? c.currency.toUpperCase() : null,
                expires_at: expiryOf(c.expires_at),
            })), at, SOON_MS + KEEP_MS).slice(0, CREDITS_KEPT),
    })).filter((a) => a.name);
    const planned = all.filter((a) => a.windows.length).slice(0, AGENTS_MAX);
    const credited = all.filter((a) => !a.windows.length && a.credits.length).slice(0, AGENTS_MAX);
    return all.filter((a) => planned.includes(a) || credited.includes(a));
}

/** What the menu gets from Codes' answer at `at`. */
function shape(body, at = Date.now()) {
    return live(read(body, at), at);
}

module.exports = function createUsageRoutes(requireAuth, opts = {}) {
    const router = express.Router();
    const codesUrl = String(opts.codesUrl || (config.services && config.services.codes && config.services.codes.internalUrl) || '').replace(/\/+$/, '');
    const fetchImpl = opts.fetchImpl || fetch;
    const now = opts.now || (() => Date.now());
    const kept = new Map();   // user id → { at, agents }

    async function agentsOf(req) {
        const auth = req.headers.authorization;
        if (!codesUrl || !auth || !/^Bearer /i.test(auth)) return [];
        const key = String(req.user.id);
        const hit = kept.get(key);
        if (hit && now() - hit.at < KEEP_MS) return live(hit.agents, now());
        let agents = [];
        try {
            const r = await fetchImpl(`${codesUrl}/api/v1/me/spare`, { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
            if (r.ok) agents = read(await r.json(), now());
        } catch { agents = []; }
        if (kept.size >= KEEP_MAX) kept.delete(kept.keys().next().value);
        kept.set(key, { at: now(), agents });
        return live(agents, now());
    }

    router.get('/', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        res.json({ agents: await agentsOf(req), more: MORE });
    });
    return router;
};
module.exports.shape = shape;
