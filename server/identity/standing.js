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
 *     refresh(user, { prior })   a fresh look, kept for the token; prior: the claims of the person's verified session
 *     view(user, { prior }) → { level, name, factor, reasons[], why[], steps, next, holdings? } (computed now), for
 *                           GET /api/v1/me/standing: steps is the way to the next level from POLICY for this account
 *                           (guide), next the same in words; holdings: 'unavailable' when what is held could not be read
 *   inForce(claims, user)   → { level, name, factor } the level a session token carries, read as every site reads it
 *                           (openvibe-sdk/standing): what is enforced, which a fresh look may not be yet
 *   meStandingRoute({ db, standing })   the GET /api/v1/me/standing handler: view(user) plus in_force for the session
 *   readyForToken(user, claims)   awaited before a session is renewed: a fresh look, so the renewed token carries the
 *                           evidence read now (a sanction included), not the account's own fields alone (review of #1591)
 *   LEVELS, WHY             the names and factors; the words for each reason code
 *
 * Reasons never carry an amount held or a role: `why` is a list of codes ({ code, n? }, n only for counts of days,
 * go-lives and sanctions), `reasons` the same in words. `steps` never carries one either: only days to wait, go-lives
 * and the thresholds of POLICY (Vibes in the units the person's own wallet shows). What could not be read is never
 * counted as none held: the level is not lowered for it. Nor is a query that failed (the moderation log, go-lives,
 * passkeys) read as none: that look is incomplete, what stood before stands as far as the failure could explain it
 * (stand), and the view is unavailable.
 *
 * What is held is kept per source (review of #1591): each of OpenCoins and Vibes is read now, else its last reading
 * stands for a week, else it is unknown. A confirmed zero of one source lowers the level even while the other cannot be
 * read; a source that cannot be read keeps its own last value, not the whole last level. Only when a source has no
 * reading at all (a restart forgets them) may the level the person's verified session carries stand in for it, as far
 * as that source could explain it, for a week from when it was last read (`stn_at`), only when that was before this
 * process began, and never against a definite demotion (a ban, a sanction, an unverified email, a changed role).
 *
 * The hard limits stay outside it: a site's disk guard, concurrency, and every limit on people who are not signed in.
 */
const DAY = 86400000;
const WEEK = 7 * DAY;
const LEVELS = Object.freeze([
    Object.freeze({ level: 0, name: 'Limited', factor: 0.5 }),
    Object.freeze({ level: 1, name: 'New', factor: 1 }),
    Object.freeze({ level: 2, name: 'Member', factor: 2 }),
    Object.freeze({ level: 3, name: 'Regular', factor: 4 }),
    Object.freeze({ level: 4, name: 'Trusted', factor: 8 }),
]);
// The policy: what each level asks. Both the level and the guidance toward the next one are read from here, so what
// the card promises is what the level counts (review of #1591: the guidance said "add a passkey" to accounts under a
// week old, and "10 Vibes" in shown units where the level counts value at par).
const POLICY = Object.freeze({
    sanctionDays: 90,           // a sanction limits for this long after the last one
    memberDays: 3,              // a verified account this old is a Member
    passkeyDays: 7,             // a passkey counts on an account this old
    regularDays: 30,            // a verified account this old is a Regular
    regularGoLives: 1,
    trustedGoLives: 20,
    regularOpenCoins: 1000,     // OpenCoins held (Network's ledger, in the units the wallet shows)
    trustedVibesAtPar: 10,      // Vibes held, by value at par (credit / bits_per_usd), not by the units shown
});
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
    kept: () => 'kept from your last check, while what you hold cannot be checked',
});
const days = (n) => (n === 1 ? '1 day' : `${n} days`);
// The words for each step toward the next level (`steps`, codes { code, n? }; public/js/my/standing.js says them in its
// own words). n is a count of days still to wait, of go-lives, a threshold from POLICY, or a Vibes threshold in the
// units the person's own wallet shows; never an amount held, never a role.
const STEP = Object.freeze({
    ban_lifted: () => 'a ban limits the account until OpenVibe lifts it',
    sanctions_lift: (n) => (n ? `a sanction limits the account for 90 days; this one lifts by itself in ${days(n)}` : 'a sanction limits the account for 90 days; it lifts by itself 90 days after the last one'),
    verify_email: () => 'verify your email',
    member_wait: (n) => `wait ${n === 1 ? '1 more day' : `${n} more days`}, until the account is three days old`,
    go_live: (n) => (n === 1 ? 'go live once' : `go live ${n} times in all`),
    go_live_more: (n) => (n === 1 ? 'go live once more' : `go live ${n} more times`),
    passkey_add: () => 'add a passkey',
    passkey_add_wait: (n) => `add a passkey (it counts once the account is a week old, in ${days(n)})`,
    passkey_wait: (n) => `wait ${days(n)} for your passkey to count, once the account is a week old`,
    vibes_any: () => 'hold any Vibes',
    opencoins: (n) => `hold ${n.toLocaleString('en-US')} OpenCoins`,
    regular_wait: (n) => `stay ${n === 1 ? '1 more day' : `${n} more days`}, until the account is 30 days old`,
    vibes_worth: (n) => (n ? `hold ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })} Vibes` : 'hold enough Vibes (how many is not available right now)'),
});
/** { level, why } → { level, why, reasons } with the words. */
function said(level, why) {
    return { level, why, reasons: why.map((w) => WHY[w.code](w.n)) };
}
/** Whole days still to wait until an account `age` ms old is `d` days old (at least 1). */
function daysLeft(age, d) {
    return Math.max(1, Math.ceil((d * DAY - age) / DAY));
}
/**
 * The Vibes the policy asks for, in the units the person's wallet shows: value at par × bits per par unit, shown
 * as bits (scale 0) or bits / 100 (scale 2). null without a reading of their rate.
 */
function vibesShownFor(valueAtPar, unit) {
    if (!unit || !(Number(unit.perPar) > 0)) return null;
    const bits = valueAtPar * Number(unit.perPar);
    const shown = Number(unit.scale) === 2 ? bits / 100 : bits;
    return Number.isFinite(shown) && shown > 0 ? Math.ceil(shown * 100 - 1e-9) / 100 : null;
}
/**
 * The way to the next level for the person, from POLICY and what is known about their account:
 * { to: level | null, mode: 'all' | 'any', steps: [{ code, n? }] }, null at the top. Nothing in it says what they hold
 * or which role they have; a step that needs time says how long.
 */
function guide(level, f) {
    if (level >= 4 || !f) return null;
    if (level === 0) {
        if (f.banned) return { to: null, mode: 'all', steps: [{ code: 'ban_lifted' }] };
        const step = { code: 'sanctions_lift' };
        if (Number.isFinite(f.lastSanction)) step.n = Math.max(1, Math.ceil((f.lastSanction + POLICY.sanctionDays * DAY - f.now) / DAY));
        return { to: null, mode: 'all', steps: [step] };
    }
    const age = Number.isFinite(f.age) ? f.age : 0;
    if (level === 1) {
        if (!f.signedIn) return null;
        const steps = [];
        if (!f.verified) steps.push({ code: 'verify_email' });
        if (age < POLICY.memberDays * DAY) steps.push({ code: 'member_wait', n: daysLeft(age, POLICY.memberDays) });
        if (!steps.length) return null;
        return { to: age >= POLICY.regularDays * DAY ? 3 : 2, mode: 'all', steps };
    }
    if (level === 2) {
        const steps = [{ code: 'go_live', n: POLICY.regularGoLives }];
        if (f.hasPasskey === true) {
            if (age < POLICY.passkeyDays * DAY) steps.push({ code: 'passkey_wait', n: daysLeft(age, POLICY.passkeyDays) });
        } else if (f.hasPasskey === false) {
            steps.push(age < POLICY.passkeyDays * DAY ? { code: 'passkey_add_wait', n: daysLeft(age, POLICY.passkeyDays) } : { code: 'passkey_add' });
        }
        steps.push({ code: 'vibes_any' }, { code: 'opencoins', n: POLICY.regularOpenCoins });
        if (age < POLICY.regularDays * DAY) steps.push({ code: 'regular_wait', n: daysLeft(age, POLICY.regularDays) });
        return { to: 3, mode: 'any', steps };
    }
    const steps = [];
    if (Number.isInteger(f.goLives) && f.goLives > 0 && f.goLives < POLICY.trustedGoLives) steps.push({ code: 'go_live_more', n: POLICY.trustedGoLives - f.goLives });
    else steps.push({ code: 'go_live', n: POLICY.trustedGoLives });
    const shown = vibesShownFor(POLICY.trustedVibesAtPar, f.vibesUnit);
    steps.push(shown ? { code: 'vibes_worth', n: shown } : { code: 'vibes_worth' });
    return { to: 4, mode: 'any', steps };
}
/** The guidance in words, from the steps. */
function guideWords(g) {
    if (!g || !g.steps.length) return null;
    const parts = g.steps.map((s) => STEP[s.code](s.n));
    const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
    if (g.to == null) return `${cap(parts.join('; '))}.`;
    const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} ${g.mode === 'all' ? 'and' : 'or'} ${parts.at(-1)}`;
    const name = LEVELS[g.to].name;
    return `To become ${name === 'Trusted' ? name : `a ${name}`}: ${joined}.`;
}

// Vibes the person's own token last read: subject → { value (at par), shown, perPar, scale, at }.
const vibesSeen = new Map();
/** The wallet and the standing route call this with Billing's /api/me/vibes answer; true when it was a reading. */
function noteVibes(subject, v) {
    if (!subject || !v || v.credit == null || v.credit === '' || !Number.isFinite(Number(v.credit))) return false;
    const credit = Number(v.credit);
    const perPar = Number(v.bits_per_usd) > 0 ? Number(v.bits_per_usd) : 100;
    const scale = Number(v.scale) === 2 ? 2 : 0;
    const shown = scale === 2 ? credit / 100 : credit;
    vibesSeen.delete(String(subject));
    vibesSeen.set(String(subject), { value: credit / perPar, shown, perPar, scale, at: Date.now() });
    if (vibesSeen.size > 50000) vibesSeen.delete(vibesSeen.keys().next().value);
    return true;
}
/** The person's Vibes with their own token (Billing's person route), noted for their standing: true when read. */
async function readVibes(subject, authorization, { fetchImpl = fetch, billingUrl = null } = {}) {
    const config = require('../config');
    const base = String(billingUrl || (config.services && config.services.billing && config.services.billing.internalUrl) || '').replace(/\/+$/, '');
    if (!base || !authorization || !subject) return false;
    try {
        const r = await fetchImpl(`${base}/api/me/vibes`, { headers: { authorization }, signal: AbortSignal.timeout(2500) });
        if (r.ok) return noteVibes(subject, await r.json());
    } catch { /* Billing away: the last reading stands, or none is known */ }
    return false;
}

function createStanding({ db, holdings = null, now = () => Date.now(), ttlMs = 30 * 60 * 1000, log = console } = {}) {
    const cache = new Map();   // subject → { level, why, reasons, at, holdings?, confirmed: { level, why, at } | null }
    const pending = new Set();
    // When this process began: what was read before it is what a restart forgot (the Vibes readings, the looks). A
    // level read since is in this process's own memory, so a source with no reading here did not give it.
    const startedAt = now();
    // What the person holds: OpenCoins from Network's ledger, Vibes from their last own-token reading. Each is a number
    // only when it is known: null when it could not be read (a ledger error, no reading of their Vibes this week), so
    // an unknown is never counted as none (review of #1591). vibesUnit: their wallet's rate and scale, for the guidance.
    const held = holdings || (async (user) => {
        let opencoins = null;
        try {
            const w = await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(user.id);
            opencoins = w ? Number(w.balance) : 0;   // no wallet: none held
            if (!Number.isFinite(opencoins)) opencoins = null;
        } catch { opencoins = null; }
        const v = vibesSeen.get(String(user.subject_id));
        const fresh = v && Date.now() - v.at < WEEK;
        return { opencoins, vibesValue: fresh ? v.value : null, vibesShown: fresh ? v.shown : null, vibesAt: fresh ? v.at : null,
            vibesUnit: v ? { perPar: v.perPar, scale: v.scale } : null };
    });

    /** What the account's own fields say, with no query. */
    function base(user) {
        if (!user) return said(1, [{ code: 'not_signed_in' }]);
        if (Number(user.is_banned)) return said(0, [{ code: 'banned' }]);
        if (String(user.role) === 'admin') return said(4, [{ code: 'set_by_openvibe' }]);
        const age = now() - Date.parse(user.created_at || 0);
        if (!Number(user.email_verified)) return said(1, [{ code: 'unverified' }]);
        if (!(age >= POLICY.memberDays * DAY)) return said(1, [{ code: 'young' }]);
        const why = [{ code: 'member' }];
        let level = 2;
        if (age >= POLICY.regularDays * DAY) { level = 3; why.push({ code: 'member_days', n: Math.floor(age / DAY) }); }
        if (String(user.role) === 'streamer') { level = Math.max(level, 3); why.push({ code: 'set_by_openvibe' }); }
        return said(level, why);
    }

    /**
     * → { level, why, facts, held?, holdings? }: held (when what is held was looked at) { known, unknown, evidenceAt },
     * the readings per source to keep, the sources with none, and when the level's evidence was read; holdings:
     * 'unavailable' when something held could not be read now.
     */
    async function compute(user, prevKnown) {
        const b = base(user);
        const facts = { now: now(), signedIn: !!user, banned: !!(user && Number(user.is_banned)), verified: !!(user && Number(user.email_verified)),
            age: user ? now() - Date.parse(user.created_at || 0) : null, hasPasskey: null, goLives: null, lastSanction: null, vibesUnit: null };
        if (b.level === 0 || b.level === 4 || !user || !user.subject_id) return { level: b.level, why: b.why, facts };
        let { level } = b;
        const why = [...b.why];
        // A query that failed is not "none": no sanction, no go-live, no passkey would each be a guess (refresh stands
        // on the last complete look instead). cap: the most a source that failed could give; below it the look is open.
        let sanctionsFailed = false;
        let cap = 0;
        const incomplete = () => (sanctionsFailed || level < cap ? { incomplete: { sanctions: sanctionsFailed, cap } } : {});
        const since = new Date(now() - POLICY.sanctionDays * DAY).toISOString();
        try {
            const s = await db.prepare(`SELECT COUNT(*) AS n, MAX(occurred_at) AS last FROM moderation_audit WHERE target_subject = ? AND occurred_at > ?
                AND action IN (${SANCTIONS.map(() => '?').join(',')})`).get(user.subject_id, since, ...SANCTIONS);
            if (Number(s && s.n) > 0) {
                const last = s.last instanceof Date ? s.last.getTime() : Date.parse(String(s.last || ''));
                return { level: 0, why: [{ code: 'sanctions', n: Number(s.n) }], facts: { ...facts, lastSanction: Number.isFinite(last) ? last : null } };
            }
        } catch { sanctionsFailed = true; }
        if (level < 2) return { level, why, facts, ...incomplete() };
        try {
            // Each broadcast leaves a recording in the feed (and a stream item while on air): the larger count is the go-lives.
            const lives = await db.prepare(`SELECT SUM(CASE WHEN source_type = 'recording' THEN 1 ELSE 0 END) AS rec,
                SUM(CASE WHEN source_type = 'stream' THEN 1 ELSE 0 END) AS st
                FROM feed_items WHERE source_service = 'live' AND source_type IN ('recording', 'stream') AND actor_subject = ?`).get(user.subject_id);
            const n = Math.max(Number(lives && lives.rec) || 0, Number(lives && lives.st) || 0);
            facts.goLives = n;
            if (n >= POLICY.trustedGoLives) { level = Math.max(level, 4); why.push({ code: 'went_live', n }); }
            else if (n >= POLICY.regularGoLives) { level = Math.max(level, 3); why.push({ code: 'went_live', n }); }
        } catch { cap = 4; }
        try {
            const pk = await db.prepare('SELECT COUNT(*) AS n FROM user_passkeys WHERE user_id = ?').get(user.id);
            facts.hasPasskey = Number(pk && pk.n) > 0;
            if (facts.hasPasskey && facts.age >= POLICY.passkeyDays * DAY) { level = Math.max(level, 3); why.push({ code: 'passkey' }); }
        } catch { if (facts.age >= POLICY.passkeyDays * DAY) cap = Math.max(cap, 3); }
        if (level >= 4) return { level, why, facts, ...incomplete() };
        // What is held raises the level; the amount is never said. Each source on its own: read now, else its last
        // reading (a week), else unknown. Unknown is not none, and a confirmed zero is.
        const t = now();
        const known = { ...(prevKnown || {}) };
        let h = null;
        try { h = (await held(user)) || {}; } catch { h = null; }
        const reading = (x) => (x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
        const cur = { vibes: h ? reading(h.vibesValue) : null, opencoins: h ? reading(h.opencoins) : null };
        const eff = {};
        const unknown = { vibes: false, opencoins: false };
        let unread = false;
        for (const k of ['vibes', 'opencoins']) {
            if (cur[k] != null) {
                const at = k === 'vibes' && h && Number.isFinite(h.vibesAt) ? Math.min(h.vibesAt, t) : t;
                known[k] = { value: cur[k], at, ...(k === 'vibes' && h.vibesUnit ? { unit: h.vibesUnit } : {}) };
                eff[k] = known[k];
                continue;
            }
            unread = true;
            const last = known[k];
            if (last && last.at <= t && t - last.at < WEEK) eff[k] = last;
            else { delete known[k]; unknown[k] = true; }
        }
        facts.vibesUnit = (h && h.vibesUnit) || (eff.vibes && eff.vibes.unit) || null;
        const fromVibes = (e) => (!e ? 0 : e.value >= POLICY.trustedVibesAtPar ? 4 : e.value > 0 ? 3 : 0);
        const fromCoins = (e) => (e && e.value >= POLICY.regularOpenCoins ? 3 : 0);
        const lv = fromVibes(eff.vibes);
        const lc = fromCoins(eff.opencoins);
        const before = level;
        if (lv) { level = Math.max(level, lv); why.push({ code: 'vibes' }); }
        if (lc) { level = Math.max(level, lc); why.push({ code: 'opencoins' }); }
        // When the level rests on what is held, its evidence is as old as the reading that gives it.
        let evidenceAt = t;
        if (level > before) evidenceAt = Math.max(...[lv === level ? eff.vibes.at : -Infinity, lc === level ? eff.opencoins.at : -Infinity]);
        // At the top by what is read now, what could not be read changes nothing.
        const levelNow = Math.max(before, cur.vibes == null ? 0 : fromVibes({ value: cur.vibes }), cur.opencoins == null ? 0 : fromCoins({ value: cur.opencoins }));
        return { level, why, facts, held: { known, unknown, evidenceAt }, ...(unread && levelNow < 4 ? { holdings: 'unavailable' } : {}), ...incomplete() };
    }

    /**
     * The level a verified session carried, as evidence for a source that has no reading here: { level, at } or null.
     * Only the person's own session (same id) with the same role; at is when its level was last read (stn_at), else
     * when it was signed.
     */
    function priorOf(claims, user) {
        if (!claims || typeof claims !== 'object' || !user) return null;
        if (String(claims.sub != null ? claims.sub : claims.id) !== String(user.id)) return null;
        if (claims.role !== undefined && String(claims.role) !== String(user.role)) return null;
        const level = claims.stn;
        if (!Number.isInteger(level) || !LEVELS[level]) return null;
        const at = Number.isFinite(claims.stn_at) ? claims.stn_at * 1000 : Number.isFinite(claims.iat) ? claims.iat * 1000 : NaN;
        return Number.isFinite(at) ? { level, at } : null;
    }

    /**
     * A fresh look, kept for the token. Each source of what is held keeps its own last reading (compute). A source with
     * no reading at all is never counted as none: the level the person's verified session carried (prior), or one kept
     * from it before, stands as far as that source could raise it (Vibes to Trusted, OpenCoins to Regular), for a week
     * from when it was read, and only when it was read before this process began (what a restart forgot). A definite
     * demotion (compute returning before what is held) is never masked.
     */
    async function refresh(user, { prior = null } = {}) {
        const key = user && user.subject_id;
        const prev = key ? cache.get(key) : null;
        const c = await compute(user, prev && prev.known);
        let { level, why } = c;
        let evidenceAt = c.held ? c.held.evidenceAt : now();
        let kept = null;
        if (c.held && (c.held.unknown.vibes || c.held.unknown.opencoins)) {
            const cap = c.held.unknown.vibes ? 4 : 3;
            const t = now();
            const before = prev && prev.kept && prev.kept.role === String(user.role) ? prev.kept : null;
            for (const k of [before, priorOf(prior, user)]) {
                // Only evidence a restart forgot (read a whole second before this process began: stn_at is in seconds).
                // A level this process read and signed is no stand-in for a source never read here (independent
                // enforcement check of #1591: OpenCoins spent to a confirmed zero, a passkey removed or go-lives
                // withdrawn kept the session's higher level for a week while the Vibes were simply never read).
                if (!k || k.at > startedAt - 1000 || t - k.at >= WEEK) continue;
                const l = Math.min(k.level, cap);
                if (l > level || (kept && l === kept.level && k.at > kept.at)) { kept = { level: l, at: k.at, role: String(user.role) }; level = l; }
            }
            if (kept) { why = [...why, { code: 'kept' }]; evidenceAt = kept.at; }
        }
        if (c.incomplete) return stand(user, prev, prior, { ...c, level, why }, kept);
        const s = { ...said(level, why), steps: guide(level, c.facts), ...(c.holdings ? { holdings: c.holdings } : {}) };
        if (key) {
            cache.delete(key);
            cache.set(key, { ...s, at: now(), evidenceAt, known: c.held ? c.held.known : (prev && prev.known) || null, kept, role: String(user.role) });
            if (cache.size > 50000) cache.delete(cache.keys().next().value);
        }
        return s;
    }

    /**
     * A look whose evidence could not all be read (the moderation log, go-lives or passkeys failed): it is no look, so
     * an error never lifts a sanction nor drops a level (#1591: a renewal during a failed moderation-log read signed a
     * sanctioned account as a Regular). What stood (the last complete look, else the level the person's own verified
     * session carries, within a week of its evidence) is kept only as far as what failed could explain it: with the
     * moderation log unread it never rises above what is read now (a sanction seen stays, an unverified email still
     * lowers it); with go-lives or passkeys unread it stands up to what they could give (Trusted, Regular), never
     * below what is read now. With nothing that stood, what is read now. Kept for the token (and retried at its next
     * signing), then thrown: the page says its standing is unavailable.
     */
    function stand(user, prev, prior, c, kept) {
        const key = user.subject_id;
        const b = base(user);
        const t = now();
        let last = null;
        const prevAt = prev ? (Number.isFinite(prev.evidenceAt) ? prev.evidenceAt : prev.at) : NaN;
        if (prev && prev.role === String(user.role) && prevAt <= t && t - prevAt < WEEK) last = { level: prev.level, why: prev.why, at: prevAt };
        else {
            const p = priorOf(prior, user);
            if (p && p.at <= t && t - p.at < WEEK) last = { level: p.level, why: [...b.why, { code: 'kept' }], at: p.at };
        }
        const hi = Math.max(c.level, c.incomplete.cap);
        const level = !last ? c.level : c.incomplete.sanctions ? Math.min(last.level, hi) : Math.max(c.level, Math.min(last.level, hi));
        const why = last && level === last.level ? last.why : level === c.level ? c.why : [...c.why, { code: 'kept' }];
        cache.delete(key);
        cache.set(key, { ...said(level, why), steps: guide(level, c.facts), at: -Infinity, evidenceAt: last && level === last.level ? last.at : t,
            known: c.held ? c.held.known : (prev && prev.known) || null, kept: kept || (prev && prev.kept) || null, role: String(user.role), incomplete: true });
        if (cache.size > 50000) cache.delete(cache.keys().next().value);
        throw new Error('the standing look could not read all of its evidence');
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

    /** When the evidence for the level levelFor gives was read (ms): the cached look's, else now (the account's fields). */
    function evidenceAtFor(user) {
        const c = user && user.subject_id ? cache.get(user.subject_id) : null;
        const b = base(user);
        if (!c || b.level === 0 || b.level === 4) return now();
        return Number.isFinite(c.evidenceAt) ? c.evidenceAt : c.at;
    }

    async function view(user, { prior = null } = {}) {
        const s = await refresh(user, { prior });
        const L = LEVELS[s.level];
        return { level: s.level, name: L.name, factor: L.factor, reasons: s.reasons, why: s.why, steps: s.steps, next: guideWords(s.steps),
            ...(s.holdings ? { holdings: s.holdings } : {}) };
    }

    return { levelFor, evidenceAtFor, view, refresh, base };
}

// The one the token signer reads (server/auth/routes.js), set when the app starts; levels from the account alone before.
let shared = null;
function setShared(s) { shared = s; }
function levelForToken(user) {
    if (shared) return shared.levelFor(user);
    return createStanding({ db: null }).base(user).level;
}
/** stn_at, when the evidence for the token's stn was read (epoch seconds). */
function evidenceAtForToken(user) {
    const at = shared && user ? shared.evidenceAtFor(user) : Date.now();
    return Math.floor((Number.isFinite(at) ? at : Date.now()) / 1000);
}
/**
 * Awaited before a session is renewed (server/auth/session.js and every renewal): a fresh look with the renewed
 * session's verified claims as prior evidence, so the renewed token carries what is read now, never the account's own
 * fields alone after a restart (review of #1591), and a sanction found now is carried, not masked. Best-effort.
 */
async function readyForToken(user, claims) {
    if (!shared || !user || !user.subject_id) return;
    try { await shared.refresh(user, { prior: claims }); } catch (err) { console.warn(`[standing] ${err.message}`); }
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
 * what the page's session holds from now on, and their Vibes are read with that verified token: never with the raw
 * request header, which after a renewal is the expired token Billing refuses (review of #1591), and also when the
 * session came as the page cookie.
 */
function meStandingRoute({ db, standing, readVibesImpl = readVibes }) {
    const jwt = require('jsonwebtoken');
    return async function meStanding(req, res) {
        if (!req.user || req.user.is_anon) return res.status(403).json({ error: 'Sign in to see your standing', code: 'auth.required' });
        try {
            const user = await db.prepare('SELECT id, subject_id, role, is_banned, email_verified, created_at FROM users WHERE id = ?').get(req.user.id);
            if (!user) throw new Error('no account');
            // Their Vibes with their own verified session token (Billing shows a person's credits to nobody else).
            const token = req.tokenClaims && typeof req.token === 'string' && req.token ? req.token : null;
            if (token && user.subject_id) await readVibesImpl(user.subject_id, `Bearer ${token}`);
            const view = await standing.view(user, { prior: req.tokenClaims || null });
            let claims = null;
            try { claims = req.token ? jwt.decode(req.token) : null; } catch { claims = null; }
            res.set('Cache-Control', 'private, no-store').json({ ...view, in_force: inForce(claims || req.tokenClaims, user) });
        } catch { res.status(503).json({ error: 'Standing is unavailable right now', code: 'standing.unavailable' }); }
    };
}

module.exports = { createStanding, setShared, levelForToken, evidenceAtForToken, readyForToken, noteVibes, readVibes, inForce, meStandingRoute, guide, LEVELS, WHY, STEP, POLICY };
