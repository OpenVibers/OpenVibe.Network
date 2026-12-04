'use strict';

// ═══════════════════════════════════════════════════════════════
// openvibe.network — OpenCoins Wallet API (user-facing)
// Mounted at /api/coins. Auth: Bearer user JWT (requireAuth).
// Mutations (credit/debit/transfer) are server-to-server only —
// see /internal/coins/* in server/internal/routes.js.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const wallet = require('./wallet');
const coinChanges = require('./changes');
const money = require('../money/reasons');
const config = require('../config');

const VIBES_TIMEOUT_MS = 2000;

module.exports = function createCoinsRoutes(db, requireAuth, opts = {}) {
    const router = express.Router();
    const billingUrl = String(opts.billingUrl || (config.services && config.services.billing && config.services.billing.internalUrl) || '').replace(/\/+$/, '');

    /**
     * The person's Vibes (OpenVibe.Billing's spendable balance), asked with their own token, and the scale they read at
     * (12-04, one currency: 2 at par, so 400 reads 4.00); { vibes: null } when Billing can't say.
     */
    async function vibesOf(req) {
        const auth = req.headers.authorization;
        if (!billingUrl || !auth || !/^Bearer /i.test(auth)) return { vibes: null };
        try {
            const r = await fetch(`${billingUrl}/api/me/vibes`, { headers: { Authorization: auth }, signal: AbortSignal.timeout(VIBES_TIMEOUT_MS) });
            if (!r.ok) return { vibes: null };
            const j = await r.json();
            const v = Number(j.credit);
            if (!Number.isFinite(v)) return { vibes: null };
            return { vibes: v, ...([0, 2].includes(Number(j.scale)) ? { vibes_scale: Number(j.scale) } : {}) };
        } catch { return { vibes: null }; }
    }

    // ── GET /api/coins/me[?with=vibes] ───────────────────────
    // → { balance }, or with=vibes { balance, vibes }: the navbar's two balances in one request on every site, since
    // every site's connect-src allows openvibe.network and none allowed billing.openvibe.network (2026-10-28: Vibes
    // never showed beside OpenCoins). vibes is null when Billing can't answer within two seconds.
    router.get('/me', requireAuth, async (req, res) => {
        const balance = await wallet.getBalance(db, req.user.id);
        if (req.query.with !== 'vibes') return res.json({ balance });
        res.set('Cache-Control', 'private, no-store');
        res.json({ balance, ...await vibesOf(req) });
    });

    // ── GET /api/coins/me/changes?currency=opencoins&since=<id>&limit=100 ──
    // Ask 273: what changed in the person's OpenCoins since they last looked — the bar's gain or
    // loss with its reason: moves oldest first with delta, part (earned/spent/received/sent) and
    // plain-words reason; parts and net over the whole window; cursor/next_since for paging. An
    // omitted since falls back to the person's stored read state. Their token, their rows only:
    // there is no user parameter, so another person's balance is unreachable.
    router.get('/me/changes', requireAuth, async (req, res) => {
        try {
            res.set('Cache-Control', 'private, no-store');
            res.json(await coinChanges.changes(db, req.user.id, {
                currency: req.query.currency || 'opencoins', since: req.query.since, limit: req.query.limit,
            }));
        } catch (e) {
            res.status(e.status || 500).json({ error: e.code || 'coins.unavailable', message: e.message });
        }
    });

    // ── PUT /api/coins/me/read { currency, cursor } ──
    // Store "I looked" (monotonic: looking backwards is refused).
    router.put('/me/read', requireAuth, express.json({ limit: '16kb' }), async (req, res) => {
        try {
            res.set('Cache-Control', 'private, no-store');
            res.json(await coinChanges.markRead(db, req.user.id, { currency: (req.body || {}).currency || 'opencoins', cursor: (req.body || {}).cursor }));
        } catch (e) {
            res.status(e.status || 500).json({ error: e.code || 'coins.unavailable', message: e.message });
        }
    });

    // ── GET /api/coins/me/history?limit=50&offset=0 ──────────
    // → { transactions: [{ id, app_id, delta, reason, reason_text, reason_subject, reason_site, created_at }] }
    // `reason` stays for support; no page prints it. `reason_text` is the phrase without the amount
    // ("for the quest Publish a video"), `reason_subject` is { name, url } for the thing it was for.
    router.get('/me/history', requireAuth, async (req, res) => {
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const transactions = await db.prepare(`
            SELECT id, app_id, delta, reason, created_at
            FROM coin_transactions
            WHERE user_id = ?
            ORDER BY id DESC
            LIMIT ? OFFSET ?
        `).all(req.user.id, limit, offset);
        const quests = transactions.some((t) => /^quest:/.test(String(t.reason || ''))) ? await money.questNames() : new Map();
        res.json({
            transactions: transactions.map((t) => {
                const d = money.describe(t.reason, { site: t.app_id || 'network', resolve: { quest: (id) => quests.get(id) } });
                return { ...t, reason_text: d.text, reason_subject: d.subject, reason_site: d.site };
            }),
        });
    });

    return router;
};
