'use strict';

/**
 * Listings, reports and saved searches in OpenVibe.Rent's PostgreSQL database (migrations/0002_rent.sql). Every
 * function takes the store (server/db.js createStore) first; the clock is the store's own, so a test can move time
 * and watch a listing expire.
 *
 * Search is one shape for /listings, GET /api/v1/listings, a saved search and its "new since you last looked"
 * count: a filter set (server/listings/listings.js normalizeFilters) compiled to one WHERE clause, so the three can
 * never mean different things. Only active listings are ever listed; a hidden, expired or removed one stays
 * reachable by its owner and by staff, and by nobody else.
 */

const listings = require('./listings');

const DAY_MS = 86_400_000;

/**
 * A write changed this listing: OpenVibe.Search syncs it shortly (server/search-index.js) and the AI screen reads it
 * again if its words changed (server/listings/screen.js); either may be absent in a test.
 *
 * Inside a transaction (a posting, service.js create) the listing is queued only once it commits, never before: a
 * flush that ran in between would read from another connection, find no row, tombstone it or call it gone, and drop
 * it, so a posting that answered success would reach neither Search nor the screen until a sweep. A transaction that
 * rolls back queues nothing (openvibe-sdk/db afterCommit drops its hooks).
 */
const queueTouched = (s, id) => { if (s.search) s.search.touch(id); if (s.screen) s.screen.touch(id); };
const touched = (s, id) => {
    if (s.db.inTransaction && s.db.inTransaction()) s.db.afterCommit(() => queueTouched(s, id));
    else queueTouched(s, id);
};

/** The WHERE clause for a filter set. `exclude` leaves one dimension out — how the kind and country facets count. */
function buildWhere(f, { exclude = [], sinceISO = null, nowISO = null } = {}) {
    const parts = ["state = 'active'"];
    const values = [];
    const p = (v) => { values.push(v); return `$${values.length}`; };
    // The sweep runs on a timer: a listing whose 30 days are up is not shown even while its row still says active.
    if (nowISO) parts.push(`expires_at > ${p(nowISO)}`);
    if (f.q && !exclude.includes('q')) {
        const ph = p(f.q.toLowerCase());
        parts.push(`(strpos(lower(title), ${ph}) > 0 OR strpos(lower(description), ${ph}) > 0 OR strpos(lower(city), ${ph}) > 0 OR strpos(lower(coalesce(region, '')), ${ph}) > 0 OR strpos(lower(coalesce(neighbourhood, '')), ${ph}) > 0)`);
    }
    if (f.kind && !exclude.includes('kind')) parts.push(`kind = ${p(f.kind)}`);
    if (f.city && !exclude.includes('city')) parts.push(`lower(city) = lower(${p(f.city)})`);
    if (f.country && !exclude.includes('country')) parts.push(`country = ${p(f.country)}`);
    if (f.period && !exclude.includes('period')) parts.push(`period = ${p(f.period)}`);
    if (f.min != null && !exclude.includes('price')) parts.push(`price >= ${p(f.min)}`);
    if (f.max != null && !exclude.includes('price')) parts.push(`price <= ${p(f.max)}`);
    if (sinceISO) parts.push(`created_at > ${p(sinceISO)}`);
    return { sql: parts.join(' AND '), values };
}

async function insert(s, row) {
    await s.db.query(
        `INSERT INTO rent_listings (id, owner, kind, title, description, price, currency, period, city, region, country,
                neighbourhood, bedrooms, available_from, contact_url, state, report_count, created_at, updated_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'active', 0, $16, $16, $17)`,
        [row.id, row.owner, row.kind, row.title, row.description, row.price, row.currency, row.period, row.city,
            row.region, row.country, row.neighbourhood, row.bedrooms, row.available_from, row.contact_url,
            row.created_at, row.expires_at]);
    touched(s, row.id);
    return get(s, row.id);
}

const get = (s, id) => s.db.maybe('SELECT * FROM rent_listings WHERE id = $1', [id]);

/** Newest first, a page at a time, by cursor: the ULID's own order is the listing's order. */
async function search(s, filters, { limit = listings.PAGE_SIZE, before = null } = {}) {
    const w = buildWhere(filters, { nowISO: s.iso() });
    const values = [...w.values];
    let sql = `SELECT * FROM rent_listings WHERE ${w.sql}`;
    if (before) { values.push(before); sql += ` AND id < $${values.length}`; }
    values.push(limit + 1);
    sql += ` ORDER BY id DESC LIMIT $${values.length}`;
    const rows = await s.db.many(sql, values);
    const page = rows.slice(0, limit);
    return { rows: page, next: rows.length > limit ? page[page.length - 1].id : null };
}

/**
 * The public feed's newest live listings (openvibe-shared/feed-source, server/feed-source.js): active, not past
 * expires_at, newest first by id like search(), and only the public columns — never owner, contact_url, reports or
 * any internal field. The caller bounds limit to 1..100.
 */
const listFeed = (s, limit = 50) => {
    const asked = Number.parseInt(limit, 10);
    const n = Number.isFinite(asked) ? Math.min(100, Math.max(1, asked)) : 50;
    return s.db.many(
        `SELECT id, kind, title, description, price, currency, period, city, region, country, created_at, updated_at
           FROM rent_listings
          WHERE state = 'active' AND expires_at > $1
          ORDER BY id DESC LIMIT $2`,
        [s.iso(), n]);
};

const countMatching = async (s, filters, { sinceISO = null } = {}) => {
    const w = buildWhere(filters, { sinceISO, nowISO: s.iso() });
    return Number(await s.db.value(`SELECT count(*) FROM rent_listings WHERE ${w.sql}`, w.values));
};

/** How many listings each kind and each country has, under the filters that are not that dimension. */
async function facets(s, filters) {
    const group = async (column) => {
        const w = buildWhere(filters, { exclude: [column === 'kind' ? 'kind' : 'country'], nowISO: s.iso() });
        const rows = await s.db.many(`SELECT ${column} AS value, count(*) AS n FROM rent_listings WHERE ${w.sql} GROUP BY ${column} ORDER BY n DESC, value ASC`, w.values);
        return rows.map((r) => ({ value: r.value, count: Number(r.n) }));
    };
    return { kind: await group('kind'), country: await group('country') };
}

/** Patch the columns a person may change (only the ones named); updated_at always moves. */
async function update(s, id, patch) {
    const cols = Object.keys(patch);
    const sets = cols.map((c, i) => `${c} = $${i + 3}`);
    await s.db.query(`UPDATE rent_listings SET ${sets.join(', ')}, updated_at = $2 WHERE id = $1`, [id, s.iso(), ...cols.map((c) => patch[c])]);
    touched(s, id);
    return get(s, id);
}

/** Every active listing whose 30 days are up becomes expired — the sweep a timer runs in production. */
async function expireListings(s) {
    const now = s.iso();
    const n = Number(await s.db.exec("UPDATE rent_listings SET state = 'expired', updated_at = $1 WHERE state = 'active' AND expires_at <= $1", [now]));
    if (n && s.search) s.search.afterExpiry();
    return n;
}

/** The owner may renew: 30 days from now (not a top-up that could run far past it), and an expired listing returns. */
async function renew(s, id) {
    const now = s.now();
    const expires = new Date(now + listings.EXPIRY_DAYS * DAY_MS).toISOString();
    await s.db.query("UPDATE rent_listings SET expires_at = $2, updated_at = $3, state = CASE WHEN state = 'expired' THEN 'active' ELSE state END WHERE id = $1", [id, expires, s.iso()]);
    touched(s, id);
    return get(s, id);
}

/** Staff action: restore (active), hide or remove. */
async function setState(s, id, state) {
    await s.db.query('UPDATE rent_listings SET state = $2, updated_at = $3 WHERE id = $1', [id, state, s.iso()]);
    touched(s, id);
    return get(s, id);
}

async function remove(s, id) {
    const n = await s.db.exec('DELETE FROM rent_listings WHERE id = $1', [id]);
    touched(s, id);
    return n;
}

const countActiveByOwner = (s, owner) => s.db.value("SELECT count(*) FROM rent_listings WHERE owner = $1 AND state = 'active'", [owner]).then(Number);

/** Listings this person posted today (UTC) — the 5-a-day cap. */
const countCreatedToday = (s, owner) => s.db.value('SELECT count(*) FROM rent_listings WHERE owner = $1 AND created_at >= $2', [owner, new Date(s.now()).toISOString().slice(0, 10)])
    .then(Number);

const listByOwner = (s, owner, { limit = 100 } = {}) => s.db.many('SELECT * FROM rent_listings WHERE owner = $1 ORDER BY id DESC LIMIT $2', [owner, limit]);

// ── Reports ────────────────────────────────────────────────────────────────────────────────────────────────────

const reportBy = (s, listingId, reporter) => s.db.maybe('SELECT * FROM rent_reports WHERE listing_id = $1 AND reporter = $2', [listingId, reporter]);
const reportsFor = (s, listingId) => s.db.many('SELECT * FROM rent_reports WHERE listing_id = $1 ORDER BY created_at, id', [listingId]);

/**
 * Record a report. One per reporter per listing (the unique index is the truth, not a read-then-write). The third
 * distinct report hides the listing until staff look — counted once, when the threshold is crossed, so a listing a
 * member of staff has restored is not hidden again by the same reports.
 */
async function addReport(s, listingId, { id, reporter, reason, note, createdAt }) {
    const out = await s.tx(async () => {
        const row = await s.db.maybe('SELECT * FROM rent_listings WHERE id = $1', [listingId]);
        if (!row) return { error: 'listing.not_found' };
        if (row.state === 'removed') return { error: 'listing.removed' };
        if (await reportBy(s, listingId, reporter)) return { error: 'report.duplicate' };
        let report = null;
        try {
            report = await s.db.maybe('INSERT INTO rent_reports (id, listing_id, reporter, reason, note, created_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
                [id, listingId, reporter, reason, note, createdAt]);
        } catch (err) {
            if (err && err.code === '23505') return { error: 'report.duplicate' };
            throw err;
        }
        const count = Number(await s.db.value('SELECT count(*) FROM rent_reports WHERE listing_id = $1', [listingId]));
        const hide = row.state === 'active' && Number(row.report_count) < listings.HIDE_AT_REPORTS && count >= listings.HIDE_AT_REPORTS;
        const after = await s.db.maybe(
            `UPDATE rent_listings SET report_count = $2, updated_at = $3, state = CASE WHEN $4 THEN 'hidden' ELSE state END WHERE id = $1 RETURNING *`,
            [listingId, count, s.iso(), hide]);
        return { row: after, report, hidden: hide };
    });
    if (out && out.hidden) touched(s, listingId);
    return out;
}

/**
 * The queue staff read: the listings somebody reported, newest posting first, cursor-paged like search. `state`
 * filters to the ones hidden by reports (the default), the ones still active or the ones staff removed.
 */
async function staffQueue(s, { state = 'hidden', limit = 50, before = null } = {}) {
    const values = [];
    const parts = ["report_count > 0"];
    if (state === 'hidden') parts.push("state = 'hidden'");
    if (state === 'active') parts.push("state = 'active'");
    if (state === 'removed') parts.push("state = 'removed'");
    let sql = `SELECT * FROM rent_listings WHERE ${parts.join(' AND ')}`;
    if (before) { values.push(before); sql += ` AND id < $${values.length}`; }
    values.push(limit + 1);
    sql += ` ORDER BY id DESC LIMIT $${values.length}`;
    const rows = await s.db.many(sql, values);
    const page = rows.slice(0, limit);
    return { rows: page, next: rows.length > limit ? page[page.length - 1].id : null };
}

const staffCounts = async (s) => ({
    hidden: Number(await s.db.value("SELECT count(*) FROM rent_listings WHERE report_count > 0 AND state = 'hidden'")),
    active: Number(await s.db.value("SELECT count(*) FROM rent_listings WHERE report_count > 0 AND state = 'active'")),
    removed: Number(await s.db.value("SELECT count(*) FROM rent_listings WHERE report_count > 0 AND state = 'removed'")),
});

// ── The AI screen (server/listings/screen.js): the latest check of each listing, for staff ──

const getCheck = (s, listingId) => s.db.maybe('SELECT * FROM rent_listing_checks WHERE listing_id = $1', [listingId]);

/** The latest check of each of several listings, by id (a list page reads them in one query). */
async function checksFor(s, listingIds) {
    const ids = [...new Set((listingIds || []).filter(Boolean).map(String))];
    if (!ids.length) return new Map();
    const rows = await s.db.many('SELECT * FROM rent_listing_checks WHERE listing_id = ANY($1)', [ids]);
    return new Map(rows.map((row) => [row.listing_id, row]));
}

/** Record a listing's latest screen. A verdict on new words is unreviewed again, whatever staff said before. */
async function putCheck(s, { listingId, contentHash, action, signals = [], spans = [], rationale = '', runId = null }) {
    await s.db.query(
        `INSERT INTO rent_listing_checks (listing_id, content_hash, action, signals, spans, rationale, run_id, checked_at, reviewed_at, reviewed_by)
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8, NULL, NULL)
         ON CONFLICT (listing_id) DO UPDATE SET content_hash = EXCLUDED.content_hash, action = EXCLUDED.action, signals = EXCLUDED.signals,
             spans = EXCLUDED.spans, rationale = EXCLUDED.rationale, run_id = EXCLUDED.run_id, checked_at = EXCLUDED.checked_at,
             reviewed_at = NULL, reviewed_by = NULL`,
        [listingId, contentHash, action, JSON.stringify(signals), JSON.stringify(spans), rationale || null, runId, s.iso()]);
}

/** The words did not change (a renewal, a report): the check stands; only its time moves, so the sweep skips it. */
const recheckUnchanged = (s, listingId) => s.db.exec('UPDATE rent_listing_checks SET checked_at = $2 WHERE listing_id = $1', [listingId, s.iso()]);

/** Active listings the screen has not read since they last changed (a failed run, AI unreachable), oldest first. */
const unscreenedActive = async (s, limit) => (await s.db.many(
    `SELECT l.id FROM rent_listings l LEFT JOIN rent_listing_checks c ON c.listing_id = l.id
     WHERE l.state = 'active' AND (c.listing_id IS NULL OR c.checked_at < l.updated_at) ORDER BY l.id LIMIT $1`, [limit])).map((r) => r.id);

/** The flagged queue: listings the screen put up for review that no member of staff has looked at, newest check first. */
const flaggedQueue = (s, { limit = 50 } = {}) => s.db.many(
    `SELECT l.*, c.signals AS check_signals, c.spans AS check_spans, c.rationale AS check_rationale, c.checked_at AS check_checked_at
     FROM rent_listing_checks c JOIN rent_listings l ON l.id = c.listing_id
     WHERE c.action = 'review' AND c.reviewed_at IS NULL AND l.state <> 'removed' ORDER BY c.checked_at DESC, l.id DESC LIMIT $1`, [limit]);

const countFlagged = async (s) => Number(await s.db.value(
    "SELECT count(*) FROM rent_listing_checks c JOIN rent_listings l ON l.id = c.listing_id WHERE c.action = 'review' AND c.reviewed_at IS NULL AND l.state <> 'removed'"));

/** A member of staff looked at a flagged listing and left it up. */
const markCheckReviewed = (s, listingId, by) => s.db.exec(
    "UPDATE rent_listing_checks SET reviewed_at = $2, reviewed_by = $3 WHERE listing_id = $1 AND action = 'review' AND reviewed_at IS NULL", [listingId, s.iso(), by]);

// ── Saved searches ─────────────────────────────────────────────────────────────────────────────────────────────

async function saveSearch(s, { id, subject, filters, key, createdAt }) {
    await s.db.query(
        `INSERT INTO rent_saved_searches (id, subject, filters, filters_key, created_at, last_seen_at) VALUES ($1, $2, $3::jsonb, $4, $5, $5)
         ON CONFLICT (subject, filters_key) DO NOTHING`,
        [id, subject, JSON.stringify(filters), key, createdAt]);
    return s.db.maybe('SELECT * FROM rent_saved_searches WHERE subject = $1 AND filters_key = $2', [subject, key]);
}

const listSaved = (s, subject) => s.db.many('SELECT * FROM rent_saved_searches WHERE subject = $1 ORDER BY id DESC', [subject]);
const getSaved = (s, id) => s.db.maybe('SELECT * FROM rent_saved_searches WHERE id = $1', [id]);
const deleteSaved = (s, id, subject) => s.db.exec('DELETE FROM rent_saved_searches WHERE id = $1 AND subject = $2', [id, subject]);
const markSavedSeen = (s, id, at) => s.db.exec('UPDATE rent_saved_searches SET last_seen_at = $2 WHERE id = $1', [id, at]);

module.exports = {
    insert, get, search, listFeed, countMatching, facets, update, expireListings, renew, setState, remove,
    countActiveByOwner, countCreatedToday, listByOwner,
    reportsFor, addReport, staffQueue, staffCounts,
    getCheck, putCheck, recheckUnchanged, unscreenedActive, flaggedQueue, countFlagged, markCheckReviewed, checksFor,
    saveSearch, listSaved, getSaved, deleteSaved, markSavedSeen,
    DAY_MS,
};
