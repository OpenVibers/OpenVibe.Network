'use strict';
/**
 * Names that are dealt (item 124, 12-31). A new person is dealt three names of two words (openvibe-shared/names: one
 * from the site they came from, one from the moment, one from anywhere) and taps the one that is them. Network deals
 * with its own random seed, checks every name against the username rules and the registry, and holds the three for
 * the visit for ten minutes (name_holds, migration 0197), so the one tapped is always free. A held name is refused to
 * every other visit (usernames.problemWith); the registry's key still decides at the insert.
 *
 * Limits, so nobody can empty the words or hold them: 12 deals a visit, 30 names held at once from one address. A new
 * deal lets the visit's earlier names go. Old rows are removed by each deal and by the username upkeep (sweep).
 *
 * A signed-in person (the account page on openvibe.my, the cards after a first sign-in) asks with the account's Bearer
 * token, and their names are held for the account (accountOf: a keyed hash of its id), not for a cookie: openvibe.my
 * never sends Network's cookie. Only an account with an open made-up-name offer (made-up.js) is dealt, and staff.
 *
 * The switch `names_dealt` (admin settings): off (the default: today's way, nothing is dealt), staff (only signed-in
 * staff may deal, to try it; new people get today's way), on.
 */
const crypto = require('crypto');
const contracts = require('openvibe-contracts');
const { manifestOrigins } = require('../first-party-origins');
const { staffClaims } = require('../auth/staff-claims');

const HOLD_MS = 10 * 60000;
const VISIT_MS = 60 * 60000;
const DEALS_PER_VISIT = 12;
const HELD_PER_ADDRESS = 30;
const COOKIE = 'ov_names';
const MODES = new Set(['off', 'staff', 'on']);
const CLOCK_SQL = 'floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint';

let lib;
/** openvibe-shared/names, or null while the installed Shared has none (then the switch reads off). */
function library() {
    if (lib === undefined) { try { lib = require('openvibe-shared/names'); } catch { lib = null; } }
    return lib;
}

class LimitError extends Error {
    constructor() { super('Too many names were dealt. Type a name, or try again later.'); this.status = 429; this.code = 'names.limit'; }
}

async function mode(db) {
    if (!library()) return 'off';
    const value = String((await db.getSetting('names_dealt')) ?? 'off').trim().toLowerCase();
    return MODES.has(value) ? value : 'off';
}
/** Whether names may be dealt for this person: everyone when on, signed-in staff when staff. */
async function allowed(db, user = null) {
    const m = await mode(db);
    if (m === 'on') return true;
    return m === 'staff' && !!user && (staffClaims(user).staff_caps || []).length > 0;
}

const visitHash = (value) => crypto.createHash('sha256').update('names-visit\n' + value).digest('hex');
/** The visit this request belongs to (its cookie, hashed), or null when it has none and `res` is not given to make one. */
function visitOf(req, res = null) {
    const value = req.cookies?.[COOKIE];
    if (typeof value === 'string' && /^[A-Za-z0-9_-]{32}$/.test(value)) return visitHash(value);
    if (!res) return null;
    const made = crypto.randomBytes(24).toString('base64url');
    res.cookie(COOKIE, made, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: VISIT_MS });
    return visitHash(made);
}
const keys = new Map();
function keyOf(req, label) {
    if (!keys.has(label)) {
        const seed = req?.app?.locals?.privateKey;
        keys.set(label, crypto.createHmac('sha256', typeof seed === 'string' && seed ? seed : crypto.randomBytes(32)).update(label).digest());
    }
    return keys.get(label);
}
/** The address as a keyed hash: it is kept only as long as the holds that count against it. */
function addressOf(req) {
    return crypto.createHmac('sha256', keyOf(req, 'names-address@1')).update(String(req.ip || '')).digest('hex');
}
/** The holder of an account's names: its id as a keyed hash, so no row here names the account. */
function accountOf(req, userId) {
    return crypto.createHmac('sha256', keyOf(req, 'names-account@1')).update(String(userId)).digest('hex');
}
/** Whose names these are: a signed-in account's (req.user), else this visit's (its cookie, made when `res` is given). */
function holderOf(req, res = null) {
    const u = req.user;
    return u && u.id != null && !u.is_anon ? accountOf(req, u.id) : visitOf(req, res);
}

/** The site of one of our own addresses (https, a manifest's domain), or null; sites about private things are none. */
function siteOf(value) {
    let u;
    try { u = new URL(String(value || '')); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || !manifestOrigins().has(u.origin)) return null;
    const host = u.hostname.toLowerCase();
    const found = ((contracts.services && contracts.services.manifests) || []).find((m) => (m.domains || []).some((d) => String(d).toLowerCase() === host));
    const names = library();
    return found && names && names.SITE[found.id] && !names.PRIVATE.includes(found.id) ? found.id : null;
}

async function sweep(db) {
    await db.prepare(`DELETE FROM name_holds WHERE held_until <= ${CLOCK_SQL}`).run();
    await db.prepare(`DELETE FROM name_deal_visits WHERE until <= ${CLOCK_SQL}`).run();
}

/**
 * Three free names for a visit, held for it. → { names: [{ name, words, from }], held_until }. Throws LimitError past
 * the limits. `site` is a manifest id (siteOf) or null; `at`/`offset` pick the moment in the person's own time.
 */
async function deal(db, { visit, address, site = null, at = Date.now(), offset = 0, hold = true }) {
    const names = library();
    if (!names || (hold && (!visit || !address))) throw new Error('names.deal: no library, visit or address');
    const usernames = require('./usernames');
    return db.tx(async () => {
        await sweep(db);
        // The staff preview (hold: false): names checked like any deal, but nothing is counted or held, so none is used.
        if (!hold) return { names: await free(names, usernames, db, { site, at, offset }), held_until: null };
        const now = Number((await db.prepare(`SELECT ${CLOCK_SQL} AS now`).get()).now);
        const counted = await db.prepare(`INSERT INTO name_deal_visits (visit_hash, deals, until) VALUES (?, 1, ?)
            ON CONFLICT (visit_hash) DO UPDATE SET deals = name_deal_visits.deals + 1 RETURNING deals`).get(visit, now + VISIT_MS);
        if (Number(counted.deals) > DEALS_PER_VISIT) throw new LimitError();
        await db.prepare('DELETE FROM name_holds WHERE visit_hash = ?').run(visit);
        const held = await db.prepare('SELECT count(*) AS n FROM name_holds WHERE address_hash = ?').get(address);
        if (Number(held.n) + 3 > HELD_PER_ADDRESS) throw new LimitError();
        const until = now + HOLD_MS, refused = new Set(), out = [];
        for (let round = 0; round < 6 && out.length < 3; round++) {
            const seed = crypto.randomBytes(16).toString('hex');
            for (const card of names.deal({ site, at, offset, seed, taken: refused })) {
                if (out.length >= 3) break;
                const key = card.name.toLowerCase();
                if (out.some((c) => c.words.some((w) => card.words.includes(w)))) continue;
                refused.add(key);
                if (await usernames.problemWith(db, card.name, null, undefined, { visit })) continue;
                // An expired hold of another visit gives way; a live one keeps its name.
                const took = await db.prepare(`INSERT INTO name_holds (name_key, visit_hash, address_hash, held_until) VALUES (?, ?, ?, ?)
                    ON CONFLICT (name_key) DO UPDATE SET visit_hash = excluded.visit_hash, address_hash = excluded.address_hash,
                    held_until = excluded.held_until WHERE name_holds.held_until <= ?`).run(key, visit, address, until, now);
                if (took.changes === 1) out.push({ name: card.name, words: card.words, from: card.from, family: card.family || null });
            }
        }
        return { names: out, held_until: new Date(until).toISOString() };
    });
}
async function free(names, usernames, db, { site, at, offset }) {
    const out = [], refused = new Set();
    for (let round = 0; round < 6 && out.length < 3; round++) {
        for (const card of names.deal({ site, at, offset, seed: crypto.randomBytes(16).toString('hex'), taken: refused })) {
            refused.add(card.name.toLowerCase());
            if (out.length < 3 && !out.some((c) => c.words.some((w) => card.words.includes(w))) &&
                !await usernames.problemWith(db, card.name)) out.push({ name: card.name, words: card.words, from: card.from, family: card.family || null });
        }
    }
    return out;
}

/**
 * The cards after a first sign-in: the three names dealt to the new account and the name its sign-in gave (shown only
 * to this person, "Or use the name from Google"). Kept in this process's memory for the visit, ten minutes at most:
 * never a row, an event, a log line or an answer to any other session, and gone once a name is chosen.
 */
const firsts = new Map();
const FIRSTS_MOST = 5000;
function rememberFirst(visit, userId, cards, suggested = null) {
    const now = Date.now();
    for (const [k, v] of firsts) if (v.until <= now) firsts.delete(k);
    while (firsts.size >= FIRSTS_MOST) firsts.delete(firsts.keys().next().value);
    firsts.set(visit, { userId: String(userId), cards, suggested, until: now + HOLD_MS });
}
function firstOf(visit, userId) {
    const f = visit ? firsts.get(visit) : null;
    if (f && f.until <= Date.now()) firsts.delete(visit);
    return f && f.until > Date.now() && f.userId === String(userId) ? f : null;
}
/** A name was chosen (a rename): the holder's other names are let go and this visit's first cards are forgotten. */
async function release(db, { holder = null, visit = null } = {}) {
    if (visit) firsts.delete(visit);
    if (holder) await db.prepare('DELETE FROM name_holds WHERE visit_hash = ?').run(holder);
}
/** A new account's first names move from the visit that was dealt them to the account, which is signed in from now on. */
async function adopt(db, visit, holder) {
    if (!visit || !holder) return;
    await db.prepare(`UPDATE name_holds SET visit_hash = ? WHERE visit_hash = ? AND held_until > ${CLOCK_SQL}`).run(holder, visit);
}

/**
 * Inside the account's transaction: the name becomes this visit's (its own hold, an expired one or a free one) and the
 * visit's other names are let go. → false when a live hold of another visit has it. The row lock orders this against a
 * deal of the same name; the registry's key still decides the account.
 */
async function take(db, visit, name, address) {
    const key = String(name).toLowerCase(), own = visit || visitHash(crypto.randomUUID());
    const r = await db.prepare(`INSERT INTO name_holds (name_key, visit_hash, address_hash, held_until) VALUES (?, ?, ?, ${CLOCK_SQL} + ?::bigint)
        ON CONFLICT (name_key) DO UPDATE SET visit_hash = excluded.visit_hash, address_hash = excluded.address_hash, held_until = excluded.held_until
        WHERE name_holds.visit_hash = excluded.visit_hash OR name_holds.held_until <= ${CLOCK_SQL}`).run(key, own, address, HOLD_MS);
    if (r.changes !== 1) return false;
    await db.prepare('DELETE FROM name_holds WHERE visit_hash = ? AND name_key <> ?').run(own, key);
    return true;
}

/** Whether `name` is one of the live names dealt to this visit (before take() makes it the account's). */
async function heldFor(db, visit, name) {
    if (!visit) return false;
    return !!await db.prepare(`SELECT 1 FROM name_holds WHERE name_key = ? AND visit_hash = ? AND held_until > ${CLOCK_SQL}`)
        .get(String(name).toLowerCase(), visit);
}

/**
 * POST /api/auth/names/deal { return?, offset? } → { names, held_until }: three names held for this visit, or with a
 * Bearer token for the account (its open made-up-name offer, or staff). Off: 404, as if it did not exist. Staff: a staff
 * session only. `return` is the address the sign-in goes back to (its site's words).
 */
function router(requireAuth) {
    const r = require('express').Router();
    r.post('/deal', async (req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        const db = req.app.locals.db;
        try {
            const m = await mode(db);
            if (m === 'staff' || (m === 'on' && /^Bearer /.test(String(req.headers.authorization || '')))) return requireAuth(req, res, next);
            if (m !== 'on') return res.status(404).json({ status: 404, code: 'names.off', error: 'Not found.' });
            next();
        } catch (e) { next(e); }
    }, async (req, res) => {
        const db = req.app.locals.db;
        if (!req.is('application/json')) return res.status(415).json({ status: 415, code: 'names.json', error: 'JSON required.' });
        if (!await allowed(db, req.user || null)) return res.status(404).json({ status: 404, code: 'names.off', error: 'Not found.' });
        // Nobody who chose a name is dealt others: a signed-in person only while the one change is open.
        if (req.user && !(staffClaims(req.user).staff_caps || []).length && !await require('./made-up').open(db, req.user.id)) {
            return res.status(404).json({ status: 404, code: 'names.none', error: 'Not found.' });
        }
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const offset = Number.isInteger(body.offset) && Math.abs(body.offset) <= 14 * 60 ? body.offset : 0;
        try {
            res.json(await deal(db, { visit: holderOf(req, res), address: addressOf(req), site: siteOf(body.return), offset }));
        } catch (e) {
            if (e instanceof LimitError) return res.status(429).json({ status: 429, code: e.code, error: e.message });
            console.warn('[Names] deal failed:', e.code || e.name);
            res.status(503).json({ status: 503, code: 'names.unavailable', error: 'Names could not be dealt. Type one instead.' });
        }
    });
    // GET /first: the cards of the account this visit has just made (rememberFirst), for its own session only.
    r.get('/first', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const db = req.app.locals.db, f = firstOf(visitOf(req), req.user.id);
        if (!f || !await allowed(db, req.user)) return res.status(404).json({ status: 404, code: 'names.none', error: 'Not found.' });
        res.json({ cards: f.cards, suggested: f.suggested, subject_id: req.user.subject_id, identity_version: req.user.identity_version,
            held_until: new Date(f.until).toISOString() });
    });
    // GET /preview: the same screen for staff (switch staff or on), with real dealt names that are held for nobody.
    r.get('/preview', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const db = req.app.locals.db;
        if (await mode(db) === 'off' || !(staffClaims(req.user).staff_caps || []).length) return res.status(404).json({ status: 404, code: 'names.off', error: 'Not found.' });
        res.json({ cards: (await deal(db, { hold: false, site: siteOf(req.query.return) })).names, suggested: { name: req.user.username, from: 'Google' } });
    });
    return r;
}

module.exports = { router, COOKIE, HOLD_MS, DEALS_PER_VISIT, HELD_PER_ADDRESS, LimitError, library, mode, allowed, visitOf, addressOf, accountOf, holderOf, siteOf, sweep, deal, take,
    heldFor, rememberFirst, firstOf, release, adopt };
