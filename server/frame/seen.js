'use strict';
/**
 * Who was on the network in the last thirty minutes, held in memory and nowhere else.
 *
 * Two signals fill it, both of them calls that already exist:
 *
 *   - a signed-in person's presence heartbeat (server/presence/index.js, POST /api/v1/me/presence/heartbeat):
 *     the subject and the site the tab runs on (the request's Origin). The row already says whether the
 *     person lets others see them online; this store keeps only "seen", never a status.
 *   - a page view's anonymous beacon (POST /api/frame/hit, openvibe-shared navbar.js): a guest is one
 *     distinct visitor, counted by a keyed hash of the address and the browser's user agent. The key is
 *     random and changes at UTC midnight, the hash lives only in this process's memory and for thirty
 *     minutes, and neither the address nor the hash is ever written to a database, a log or a response:
 *     the read returns counts and known, privacy-eligible chat numbers. A signed-in beacon (`?in=1`)
 *     is not a guest and forgets any guest entry the same browser left earlier in the window.
 *
 * Bots and monitors are left out by the same user-agent rule the page-view count already uses. Sizes are
 * capped so a flood cannot grow the process: the oldest entries go first.
 */
const crypto = require('crypto');

const WINDOW_MS = 30 * 60 * 1000;
const MAX_MEMBERS = 20_000;
const MAX_GUESTS = 50_000;
const ANON_LOOKUP_MS = 30_000;
const BOT = /bot|crawl|spider|slurp|headless|preview|monitor|curl|wget|python|node|go-http/i;

let day = '';
let dayKey = null;
const members = new Map();   // subject id → { at: ms, site: site id | null }
const guests = new Map();    // keyed hash → current guest observation; never an address
let guestOrder = 0;
// The UTC day's distinct people (the Report card's "people today", 11-14): signed-in ids and today's guest hashes,
// both gone at midnight with the day's key. Past the cap a newcomer still counts, it just is not remembered.
const MAX_DAY = 200000;
const dayMembers = new Set();
const dayGuests = new Set();
let dayOver = { members: 0, guests: 0 };

/** A new key at UTC midnight: yesterday's hashes cannot be recomputed from today's, so the guest entries
 *  they named go with it (the count starts again rather than mixing two days under one read). The day only moves
 *  forward: a caller that still carries a time from before midnight (a read that waited on the database) must not
 *  take the store back to yesterday and erase today's guests. */
function rotate(now) {
    const d = new Date(now).toISOString().slice(0, 10);
    if (d > day) {
        day = d;
        dayKey = crypto.randomBytes(32);
        guests.clear();
        dayMembers.clear();
        dayGuests.clear();
        dayOver = { members: 0, guests: 0 };
    }
}

function isBot(ua) {
    return BOT.test(String(ua || ''));
}

/** The keyed hash of an address and a user agent. Never stored outside this module's maps. */
function guestKey(ip, ua, now = Date.now()) {
    rotate(now);
    return crypto.createHmac('sha256', dayKey).update(`${String(ip || '')}\n${String(ua || '')}`).digest('base64url');
}

/** Drop everything older than the window, then the oldest entries while over a cap. Both maps are kept in the order
 *  of the last sighting (each sighting deletes and re-sets its key), so the first key is always the oldest: trimming
 *  is one delete per newcomer, never a copy and sort of the whole map. */
function prune(now = Date.now()) {
    const cut = now - WINDOW_MS;
    for (const [k, e] of members) if (e.at < cut) members.delete(k);
    for (const [k, e] of guests) if (e.at < cut) guests.delete(k);
    trim();
}

function trim() {
    while (members.size > MAX_MEMBERS) members.delete(members.keys().next().value);
    while (guests.size > MAX_GUESTS) guests.delete(guests.keys().next().value);
}

/** A signed-in person was seen on `site` (a Frame site id, or null when the Origin is not one of ours). */
function seenMember(subject, site = null, now = Date.now()) {
    const id = String(subject || '');
    if (!id || !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return false;
    rotate(now);
    members.delete(id);   // re-set at the end: the map stays in the order of the last sighting
    members.set(id, { at: now, site: site ? String(site) : null });
    if (!dayMembers.has(id)) { if (dayMembers.size < MAX_DAY) dayMembers.add(id); else dayOver.members++; }
    trim();
    return true;
}

/** A guest whose anon number was shown and may not be any more (they opted out, or signed in): answers made from an older reading are made again. */
const labelTaken = (entry) => { if (entry && entry.anon !== null) choicesChanged(); };

// A listed guest → the browser's entry it was read from. Beside the list, never in it: nothing that points at a browser leaves here.
const listedFrom = new WeakMap();
/** May this listed guest (an item of snapshot().guestList) still be shown by its anon number? Its own browser decides: another
 *  browser on the same address keeping the number does not speak for the one that opted out. */
function labelStands(item) {
    const from = listedFrom.get(item);
    return !!from && item.anon !== null && guests.get(from.key) === from.entry && from.entry.anon === item.anon;
}

/** Observe the guest at beacon arrival. A read-only lookup may decorate only that still-current presence entry. */
function seenGuest(ip, ua, now = Date.now(), site = null, readAnon = null) {
    if (isBot(ua)) return false;
    const k = guestKey(ip, ua, now);
    const mayLabel = typeof readAnon === 'function';
    let entry = guests.get(k);
    if (!entry || entry.mayLabel !== mayLabel) {
        // An opt-out or sign-in must invalidate any in-flight decoration, even if the same browser returns.
        const was = entry;
        entry = { mayLabel, anon: null, pending: false, nextLookupAt: -Infinity };
        labelTaken(was);
    }
    // The same entry object moves to the end, so the map stays in the order of the last sighting and a lookup in
    // flight still finds its own entry.
    guests.delete(k);
    guests.set(k, entry);
    entry.at = now;
    entry.order = ++guestOrder;
    entry.site = site && /^[a-z0-9][a-z0-9-]{0,39}$/.test(String(site)) ? String(site) : null;
    if (!dayGuests.has(k)) { if (dayGuests.size < MAX_DAY) dayGuests.add(k); else dayOver.guests++; }
    trim();

    if (mayLabel && !entry.pending && now >= entry.nextLookupAt) {
        entry.pending = true;
        entry.nextLookupAt = now + ANON_LOOKUP_MS;
        const apply = (anon) => {
            // A late result cannot recreate a removed guest, restore an opt-out, or overwrite the current site.
            if (guests.get(k) !== entry) return;
            entry.anon = Number.isSafeInteger(anon) && anon > 0 ? anon : null;
            entry.pending = false;
        };
        Promise.resolve().then(readAnon).then(apply, () => apply(null));
    }
    return true;
}

/** The Frame site a request's Origin belongs to (the site's tab), or null. */
function siteOfOrigin(origin) {
    try {
        const host = new URL(String(origin || '')).hostname.toLowerCase();
        const site = require('./sites').siteForHost(host);
        return site ? site.id : null;
    } catch { return null; }
}

/** A signed-in beacon: this browser is not a guest, and any guest entry it left is forgotten. */
function forgetGuest(ip, ua, now = Date.now()) {
    const k = guestKey(ip, ua, now);
    const was = guests.get(k);
    guests.delete(k);
    labelTaken(was);
    dayGuests.delete(k);   // the same browser, signed in: counted once, as a member
}

/** The UTC day's distinct people so far: { day, members, guests } (counts only). `day` is the store's day, which is
 *  later than the asked time's when that time is from a day already over. */
function today(now = Date.now()) {
    rotate(now);
    return { day, members: dayMembers.size + dayOver.members, guests: dayGuests.size + dayOver.guests };
}

/** What the read sees: the members seen (with their last site) and how many distinct guests. */
function snapshot(now = Date.now()) {
    prune(now);
    const out = new Map();
    for (const [subject, e] of members) if (e.at >= now - WINDOW_MS) out.set(subject, { at: e.at, site: e.site });
    // Guests per site: how many distinct guests were last on each (a site with none is not listed).
    const guestSites = new Map();
    for (const e of guests.values()) { const k = e.site || ''; guestSites.set(k, (guestSites.get(k) || 0) + 1); }
    // A shared address can have multiple browsers but only one existing chat number. Keep the most recent
    // site for each named guest; the browser-based totals above are deliberately unchanged.
    const named = new Set();
    const guestList = [];
    for (const [key, e] of [...guests.entries()].sort(([, a], [, b]) => b.at - a.at || b.order - a.order)) {
        if (e.anon !== null) {
            if (named.has(e.anon)) continue;
            named.add(e.anon);
        }
        const item = { anon: e.anon, site: e.site, at: e.at };
        listedFrom.set(item, { key, entry: e });
        guestList.push(item);
        if (guestList.length === 60) break;
    }
    return { members: out, guests: guests.size, guestSites, guestList, at: now };
}

/** Tests and diagnostics: the sizes only, never a hash or an address. */
function state() {
    return { members: members.size, guests: guests.size, day };
}

/** Tests: start from an empty store. */
function reset() {
    members.clear();
    guests.clear();
    dayMembers.clear();
    dayGuests.clear();
    dayOver = { members: 0, guests: 0 };
    day = '';
    dayKey = null;
    guestOrder = 0;
}

// Bumped when someone changes who may see them (the footer opt-in, "Show my status", Invisible): the footer's cached
// list (server/frame/service.js) is not reused across a bump, so a person who stops being listed is not named again.
let choices = 0;
function choicesChanged() { choices++; }
function choicesVersion() { return choices; }

module.exports = { labelStands, choicesChanged, choicesVersion, WINDOW_MS, MAX_MEMBERS, MAX_GUESTS, BOT, isBot, guestKey, seenMember, seenGuest, forgetGuest, siteOfOrigin, snapshot, today, state, reset };
