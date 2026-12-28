'use strict';
/**
 * How many people: the one reading every place that shows it uses (12-27, the owner: the menu's "Today on OpenVibe" said
 * 2 people, which were the day's new accounts, while the footer said 165 people today).
 *
 *   createPeopleCounts({ db, seen, now }).read(at) → {
 *     at, day,
 *     here_now: { n, members, guests, sites } | null   signed-in people and guests seen in the last 30 minutes
 *                                               (frame/seen.js), test, banned and deleted accounts left out; sites:
 *                                               [[site id or '', how many]]
 *     today: { n, signed_in, guests, peak, peak_at } | null   the UTC day's distinct people so far, its signed-in
 *                                               share and the most at once (feed_peaks, today's heartbeats, the
 *                                               memory's and the stored anons: the largest of each, so an update of
 *                                               Network never lowers it)
 *   }
 *   daily(sinceDay)  → Map day → people, the finished days (feed_peaks)
 *   snapshotOf(reading) → the presence snapshot (frame/seen.js) its here now counted, for the footer's names
 *   WORDS            what each number is called, wherever it is shown
 *
 * One reading per clock minute: every caller in the same minute gets the same numbers, and no caller keeps one past
 * its minute (secondsLeft). A part whose source failed is null, never a zero; a failed reading is not kept.
 */
const { guestsOn } = require('./visitors');

const MINUTE = 60_000;
const WORDS = Object.freeze({ here_now: 'here now', today: 'people today', signed_in: 'signed in today', peak: 'most at once today' });
const whole = (v) => (Number.isSafeInteger(Number(v)) && Number(v) >= 0 ? Number(v) : 0);
const dayOf = (at) => new Date(at).toISOString().slice(0, 10);

/** Seconds until the minute of `at` ends (at least 1): how long an answer carrying these numbers may be kept. */
function secondsLeft(at) {
    return Math.max(1, Math.ceil((MINUTE - (at % MINUTE)) / 1000));
}

function createPeopleCounts({ db, seen = require('./seen'), now = Date.now } = {}) {
    let memo = null;   // { minute, promise }
    let top = { day: '', n: 0, at: null };   // the most at once any reading of the day saw: feed_peaks is written every 2 minutes only
    // reading → the presence snapshot its here now counted. Kept beside the reading (never in it, so never in an answer):
    // the footer names people and splits the guests from this same snapshot, so it never shows more faces or guests than
    // the number beside them (snapshotOf).
    const snapshots = new WeakMap();

    async function hereNow(at, keep = () => {}) {
        const snap = seen.snapshot(at);
        keep(snap);
        const subjects = [...snap.members.keys()];
        // A test, banned or deleted account seen in the window is counted out (an id Network has no row for still counts).
        const out = subjects.length ? await db.prepare(`SELECT subject_id FROM users WHERE subject_id = ANY(?)
            AND (COALESCE(is_test, 0) = 1 OR COALESCE(is_banned, 0) = 1 OR COALESCE(deleted_at, '') <> '')`).all(subjects) : [];
        const gone = new Set(out.map((r) => r.subject_id));
        // And where they are: how many on each site (signed-in people and guests, '' for no known site).
        const by = new Map();
        let members = 0;
        for (const [id, e] of snap.members) {
            if (gone.has(id)) continue;
            members++;
            const k = e && e.site ? String(e.site) : '';
            by.set(k, (by.get(k) || 0) + 1);
        }
        for (const [k, n] of (snap.guestSites || new Map())) by.set(k || '', (by.get(k || '') || 0) + whole(n));
        const guests = whole(snap.guests);
        return { n: members + guests, members, guests, sites: [...by.entries()] };
    }

    async function today(at, here) {
        const day = dayOf(at);
        const mem = typeof seen.today === 'function' ? seen.today(at) : null;
        const inMemory = mem && mem.day === day ? mem : { members: 0, guests: 0 };
        const stored = await db.prepare('SELECT peak, peak_at, members_day, guests_day FROM feed_peaks WHERE day = ?').get(day);
        // Signed in: everyone whose heartbeat came today (each one the memory sees writes one), without test, banned or
        // deleted accounts. The memory's own list cannot tell those apart, so only its guests count here.
        const beat = await db.prepare(`SELECT COUNT(*)::int AS n FROM person_presence p JOIN users u ON u.subject_id = p.subject_id
            WHERE p.last_heartbeat_at >= ? AND COALESCE(u.is_test, 0) = 0 AND COALESCE(u.is_banned, 0) = 0 AND COALESCE(u.deleted_at, '') = ''`).get(`${day}T00:00:00.000Z`);
        const signedIn = Math.max(whole(beat && beat.n), whole(stored && stored.members_day));
        const guests = Math.max(whole(inMemory.guests), await guestsOn(db, day), whole(stored && stored.guests_day));
        const storedPeak = whole(stored && stored.peak);
        const nowPeak = here ? here.n : 0;
        const seenPeak = day === top.day ? top.n : nowPeak;
        const peak = Math.max(storedPeak, seenPeak);
        const peakAt = peak > storedPeak ? (day === top.day ? top.at : new Date(at).toISOString()) : (stored && stored.peak_at ? new Date(stored.peak_at).toISOString() : null);
        return { n: signedIn + guests, signed_in: signedIn, guests, peak, peak_at: peak > 0 ? peakAt : null };
    }

    /** Keep the most at once a reading saw the moment it is seen, so a daily query that fails after it does not lose it. A
     *  reading of a day already over (one that came back late) changes nothing. */
    function observe(at, here) {
        const day = dayOf(at);
        if (day > top.day) top = { day, n: 0, at: null };
        if (here && day === top.day && here.n > top.n) top = { day, n: here.n, at: new Date(at).toISOString() };
    }

    async function measure(at) {
        let snap = null;
        const here = await hereNow(at, (s) => { snap = s; }).catch((err) => { console.warn('[People counts] here now:', err.message); return null; });
        observe(at, here);
        const day = await today(at, here).catch((err) => { console.warn('[People counts] today:', err.message); return null; });
        const reading = { at: new Date(at).toISOString(), day: dayOf(at), here_now: here, today: day };
        if (here && snap) snapshots.set(reading, snap);
        return reading;
    }

    /** The presence snapshot a reading's here now was counted from (null when its here now failed). */
    function snapshotOf(reading) {
        return (reading && typeof reading === 'object' && snapshots.get(reading)) || null;
    }

    /** This minute's reading: the first caller of a minute measures, every other caller of that minute shares it. */
    function read(at = now()) {
        const minute = Math.floor(at / MINUTE);
        // A caller that took its time and asks for a minute already over gets the newer reading, and never puts its own in the
        // newer one's place. (A clock set back by more than a few minutes starts again.)
        if (memo && memo.minute >= minute && memo.minute - minute <= 5) return memo.promise;
        const entry = { minute, promise: null };
        entry.promise = measure(at).then((v) => {
            // A part that failed is not kept for the minute: the next caller measures again.
            if ((!v.here_now || !v.today) && memo === entry) memo = null;
            return v;
        });
        memo = entry;
        return entry.promise;
    }

    async function daily(since) {
        const rows = await db.prepare("SELECT to_char(day, 'YYYY-MM-DD') AS day, members_day, guests_day FROM feed_peaks WHERE day >= ?").all(since);
        return new Map(rows.map((r) => [r.day, whole(r.members_day) + whole(r.guests_day)]));
    }

    return { read, daily, snapshotOf };
}

// The feed's two Report cards say these numbers in their titles and side numbers: the collector writes them with these
// words and the feed's read puts this minute's numbers in them (feed/api.js), so the card and the footer never differ.
const fmt = (n) => Number(n).toLocaleString('en-US');
const people = (n) => (Number(n) === 1 ? 'person' : 'people');
function peakTitle(peak) {
    return `Most at once today: ${fmt(peak)} ${people(peak)} online together`;
}
/** sites: how many sites people are on (0 when one or none); bots: the last ten minutes' bots, or null when unknown. */
function whereTitle({ online, bots = null, sites = 0 }) {
    return bots != null
        ? `Online now: ${fmt(online + bots)} online · ${fmt(online)} ${people(online)} · ${fmt(bots)} ${bots === 1 ? 'bot' : 'bots'}`
        : `Online now: ${fmt(online)} ${people(online)} on ${sites > 1 ? `${sites} sites` : 'OpenVibe'}`;
}
/** Where the people here now are, as the where card's side numbers (the six busiest named sites) and how many sites. */
function whereOf(here) {
    const SITES = require('./sites').SITES;
    const by = here && Array.isArray(here.sites) ? here.sites : [];
    const named = by.filter(([k]) => k).map(([k, n]) => [k === 'tools' ? 'Tools' : ((SITES.find((x) => x.id === k) || {}).name || ''), n])
        .filter(([name]) => name).sort((x, y) => y[1] - x[1]).slice(0, 6);
    return { facts: named.map(([name, n]) => ({ label: `on ${name}`, n })), sites: by.length > 1 ? by.filter(([k]) => k).length : 0 };
}
/** The day's people as the peak card's side numbers (none when the day is unknown or empty). */
function todayFacts(today) {
    if (!today) return [];
    return [today.n > 0 ? { label: WORDS.today, n: today.n } : null, today.signed_in > 0 ? { label: WORDS.signed_in, n: today.signed_in } : null].filter(Boolean);
}

module.exports = { createPeopleCounts, secondsLeft, WORDS, MINUTE, peakTitle, whereTitle, whereOf, todayFacts };
