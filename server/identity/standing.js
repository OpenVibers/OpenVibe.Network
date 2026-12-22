'use strict';
/**
 * A person's standing (12-11; the owner: "a modular shared feature unified across sites … where you can detect someone
 * and give them higher limits … if they're a more active user … they have more OpenCoins, or they have Vibes, or they go
 * live on openvibe.live … and also other abuse prevention"). One level per person, computed here from what the network
 * knows, carried in their session token (claim `stn`), so every site scales its limits the same way (openvibe-sdk/standing)
 * without asking anyone.
 *
 *   0 Limited  ×0.5   a ban or a sanction in the last 90 days
 *   1 New      ×1     an account under 3 days old, or an email not verified
 *   2 Member   ×2     verified, 3 days or more
 *   3 Regular  ×4     a member for 30 days, a streamer, has gone live, a passkey on a week-old account, Vibes or
 *                     1,000+ OpenCoins held
 *   4 Trusted  ×8     OpenVibe staff, 20+ go-lives, or Vibes worth 10 at par held
 *
 * OpenCoins are Network's own ledger. Vibes are Billing's, and Billing shows a person's credits only to their own token
 * (ADR-003): they count from the last time the person's token read them (this page, the wallet), for a week.
 *
 *   createStanding({ db, holdings, now, ttlMs })
 *     levelFor(user)        the level now, without waiting: the cached one, else the one the account's own fields give
 *                           (and a fresh look is started); for the token
 *     view(user)            → { level, name, factor, reasons[], why[], next } (computed now), for GET /api/v1/me/standing
 *   inForce(claims, user)   → { level, name, factor } the level a session token carries, read as every site reads it
 *                           (openvibe-sdk/standing): what is enforced, which a fresh look may not be yet
 *   meStandingRoute({ db, standing })   the GET /api/v1/me/standing handler: view(user) plus in_force for the session
 *   LEVELS, WHY             the names and factors; the words for each reason code
 *
 * Reasons never carry an amount held or a role: `why` is a list of codes ({ code, n? }, n only for counts of days,
 * go-lives and sanctions), `reasons` the same in words.
 *
 * The hard limits stay outside it: a site's disk guard, concurrency, and every limit on people who are not signed in.
 */
const DAY = 86400000;
const LEVELS = Object.freeze([
    Object.freeze({ level: 0, name: 'Limited', factor: 0.5 }),
    Object.freeze({ level: 1, name: 'New', factor: 1 }),
    Object.freeze({ level: 2, name: 'Member', factor: 2 }),
    Object.freeze({ level: 3, name: 'Regular', factor: 4 }),
    Object.freeze({ level: 4, name: 'Trusted', factor: 8 }),
]);
const SANCTIONS = ['global_ban', 'site_ban', 'stream_ban', 'stream_ban_anon', 'ip_ban_all', 'timeout', 'mute', 'channel_ban'];
// The words for each reason code. No balance, no role: holding Vibes or OpenCoins is said without the amount, and a
// level OpenVibe gave an account (staff, streamers) without naming the role.
const WHY = Object.freeze({
    not_signed_in: () => 'not signed in',
    banned: () => 'the account is banned',
    set_by_openvibe: () => 'raised by OpenVibe for this account',
    unverified: () => 'the email is not verified',
    young: () => 'the account is under three days old',
    member: () => 'a verified member',
    member_days: (n) => `a member for ${n} days`,
    sanctions: (n) => `${n} sanction${n === 1 ? '' : 's'} in the last 90 days`,
    went_live: (n) => `went live ${n === 1 ? 'once' : `${n} times`}`,
    passkey: () => 'signs in with a passkey',
    vibes: () => 'holds Vibes',
    opencoins: () => 'holds OpenCoins',
});
/** { level, why } → { level, why, reasons } with the words. */
function said(level, why) {
    return { level, why, reasons: why.map((w) => WHY[w.code](w.n)) };
}
const NEXT = {
    0: 'A sanction in the last 90 days limits an account; it lifts by itself 90 days after the last one.',
    1: 'Verify your email; three days after you join you are a Member.',
    2: 'Go live once, add a passkey, hold some Vibes or 1,000 OpenCoins, or stay 30 days to become a Regular.',
    3: 'Go live 20 times or hold 10 Vibes to become Trusted.',
    4: null,
};

// Vibes the person's own token last read: subject → { value (at par), shown, at }.
const vibesSeen = new Map();
/** The wallet and the standing route call this with Billing's /api/me/vibes answer. */
function noteVibes(subject, v) {
    if (!subject || !v || !Number.isFinite(Number(v.credit))) return;
    const credit = Number(v.credit);
    const perPar = Number(v.bits_per_usd) > 0 ? Number(v.bits_per_usd) : 100;
    const shown = Number(v.scale) === 2 ? credit / 100 : credit;
    vibesSeen.set(String(subject), { value: credit / perPar, shown, at: Date.now() });
    if (vibesSeen.size > 50000) vibesSeen.delete(vibesSeen.keys().next().value);
}
/** The person's Vibes with their own token (Billing's person route), noted for their standing. */
async function readVibes(subject, authorization, { fetchImpl = fetch, billingUrl = null } = {}) {
    const config = require('../config');
    const base = String(billingUrl || (config.services && config.services.billing && config.services.billing.internalUrl) || '').replace(/\/+$/, '');
    if (!base || !authorization || !subject) return;
    try {
        const r = await fetchImpl(`${base}/api/me/vibes`, { headers: { authorization }, signal: AbortSignal.timeout(2500) });
        if (r.ok) noteVibes(subject, await r.json());
    } catch { /* Billing away: the last reading stands */ }
}

function createStanding({ db, holdings = null, now = () => Date.now(), ttlMs = 30 * 60 * 1000, log = console } = {}) {
    const cache = new Map();   // subject → { level, reasons, at }
    const pending = new Set();
    const WEEK = 7 * DAY;
    // What the person holds: OpenCoins from Network's ledger, Vibes from their last own-token reading.
    const held = holdings || (async (user) => {
        let opencoins = 0;
        try {
            const w = await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(user.id);
            opencoins = Number(w && w.balance) || 0;
        } catch { /* no wallet here */ }
        const v = vibesSeen.get(String(user.subject_id));
        const fresh = v && Date.now() - v.at < WEEK;
        return { opencoins, vibesValue: fresh ? v.value : 0, vibesShown: fresh ? v.shown : 0 };
    });

    /** What the account's own fields say, with no query. */
    function base(user) {
        if (!user) return said(1, [{ code: 'not_signed_in' }]);
        if (Number(user.is_banned)) return said(0, [{ code: 'banned' }]);
        if (String(user.role) === 'admin') return said(4, [{ code: 'set_by_openvibe' }]);
        const age = now() - Date.parse(user.created_at || 0);
        if (!Number(user.email_verified)) return said(1, [{ code: 'unverified' }]);
        if (!(age >= 3 * DAY)) return said(1, [{ code: 'young' }]);
        const why = [{ code: 'member' }];
        let level = 2;
        if (age >= 30 * DAY) { level = 3; why.push({ code: 'member_days', n: Math.floor(age / DAY) }); }
        if (String(user.role) === 'streamer') { level = Math.max(level, 3); why.push({ code: 'set_by_openvibe' }); }
        return said(level, why);
    }

    async function compute(user) {
        const b = base(user);
        if (b.level === 0 || b.level === 4 || !user || !user.subject_id) return b;
        let { level } = b;
        const why = [...b.why];
        const since = new Date(now() - 90 * DAY).toISOString();
        try {
            const s = await db.prepare(`SELECT COUNT(*) AS n FROM moderation_audit WHERE target_subject = ? AND occurred_at > ?
                AND action IN (${SANCTIONS.map(() => '?').join(',')})`).get(user.subject_id, since, ...SANCTIONS);
            if (Number(s && s.n) > 0) return said(0, [{ code: 'sanctions', n: Number(s.n) }]);
        } catch { /* no moderation log here: nothing against them */ }
        if (level < 2) return said(level, why);
        try {
            // Each broadcast leaves a recording in the feed (and a stream item while on air): the larger count is the go-lives.
            const lives = await db.prepare(`SELECT SUM(CASE WHEN source_type = 'recording' THEN 1 ELSE 0 END) AS rec,
                SUM(CASE WHEN source_type = 'stream' THEN 1 ELSE 0 END) AS st
                FROM feed_items WHERE source_service = 'live' AND source_type IN ('recording', 'stream') AND actor_subject = ?`).get(user.subject_id);
            const n = Math.max(Number(lives && lives.rec) || 0, Number(lives && lives.st) || 0);
            if (n >= 20) { level = Math.max(level, 4); why.push({ code: 'went_live', n }); }
            else if (n >= 1) { level = Math.max(level, 3); why.push({ code: 'went_live', n }); }
        } catch { /* no feed here */ }
        try {
            const pk = await db.prepare('SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?').get(user.id);
            if (Number(pk && pk.n) > 0 && now() - Date.parse(user.created_at || 0) >= 7 * DAY) { level = Math.max(level, 3); why.push({ code: 'passkey' }); }
        } catch { /* no passkeys here */ }
        if (level < 4) {
            try {
                // What is held raises the level; the amount is never said.
                const h = await held(user);   // { opencoins, vibesValue }
                if (h && Number(h.vibesValue) >= 10) { level = 4; why.push({ code: 'vibes' }); }
                else if (h && Number(h.vibesValue) > 0) { level = Math.max(level, 3); why.push({ code: 'vibes' }); }
                if (h && Number(h.opencoins) >= 1000) { level = Math.max(level, 3); why.push({ code: 'opencoins' }); }
            } catch { /* the rest stands */ }
        }
        return said(level, why);
    }

    async function refresh(user) {
        const s = await compute(user);
        if (user && user.subject_id) {
            cache.set(user.subject_id, { ...s, at: now() });
            if (cache.size > 50000) cache.delete(cache.keys().next().value);
        }
        return s;
    }

    function levelFor(user) {
        if (!user) return 1;
        const c = user.subject_id ? cache.get(user.subject_id) : null;
        const b = base(user);
        if (b.level === 0 || b.level === 4) return b.level;   // a ban and staff need no look
        if (c && now() - c.at < ttlMs) return c.level;
        if (user.subject_id && !pending.has(user.subject_id)) {
            pending.add(user.subject_id);
            refresh(user).catch((err) => { if (log && log.warn) log.warn(`[standing] ${err.message}`); }).finally(() => pending.delete(user.subject_id));
        }
        return c ? c.level : b.level;
    }

    async function view(user) {
        const s = await refresh(user);
        const L = LEVELS[s.level];
        return { level: s.level, name: L.name, factor: L.factor, reasons: s.reasons, why: s.why, next: NEXT[s.level] };
    }

    return { levelFor, view, refresh, base };
}

// The one the token signer reads (server/auth/routes.js), set when the app starts; levels from the account alone before.
let shared = null;
function setShared(s) { shared = s; }
function levelForToken(user) {
    if (shared) return shared.levelFor(user);
    return createStanding({ db: null }).base(user).level;
}

/**
 * The level a session token carries (`stn`), read exactly as every site reads it (openvibe-sdk/standing): a token
 * without it is New. This is the level in force; a fresh look (view) reaches a session only when it is next signed
 * (a sign-in or requireAuth's renewal). null when there are no claims to read.
 */
function inForce(claims, user) {
    if (!claims || typeof claims !== 'object' || !user) return null;
    const l = require('openvibe-sdk/standing').levelOf({ user: { id: user.id }, tokenClaims: claims });
    if (l == null || !LEVELS[l]) return null;
    return { level: l, name: LEVELS[l].name, factor: LEVELS[l].factor };
}

/**
 * GET /api/v1/me/standing (after requireAuth): the person's own fresh standing, and in_force, the level the session
 * this request ends with carries. When requireAuth renewed the session, req.token is the new token, so in_force is
 * what the page's session holds from now on.
 */
function meStandingRoute({ db, standing, readVibesImpl = readVibes }) {
    const jwt = require('jsonwebtoken');
    return async function meStanding(req, res) {
        if (!req.user || req.user.is_anon) return res.status(403).json({ error: 'Sign in to see your standing', code: 'auth.required' });
        try {
            const user = await db.prepare('SELECT id, subject_id, role, is_banned, email_verified, created_at FROM users WHERE id = ?').get(req.user.id);
            // Their Vibes with their own token (Billing shows a person's credits to nobody else).
            const auth = String(req.headers.authorization || '');
            if (/^Bearer\s+\S/i.test(auth)) await readVibesImpl(user.subject_id, auth);
            const view = await standing.view(user);
            let claims = null;
            try { claims = req.token ? jwt.decode(req.token) : null; } catch { claims = null; }
            res.set('Cache-Control', 'private, no-store').json({ ...view, in_force: inForce(claims || req.tokenClaims, user) });
        } catch { res.status(503).json({ error: 'Standing is unavailable right now', code: 'standing.unavailable' }); }
    };
}

module.exports = { createStanding, setShared, levelForToken, noteVibes, readVibes, inForce, meStandingRoute, LEVELS, WHY };
