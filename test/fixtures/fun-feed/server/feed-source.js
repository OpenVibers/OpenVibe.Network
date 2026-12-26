'use strict';

/**
 * OpenVibe.Fun's public feed source for the one shared feed (openvibe-shared/feed-source; plan section 10c, feed
 * coverage v2).
 *
 * GET /api/v1/feed/public serves only what anyone can already read without signing in: public quests in a public
 * status (accepted, live, completed, verified — the same rule as store.listQuests) and public group plans still
 * voting or decided (store.listPlans). Unlisted/link rows, hidden/only-me/people-only rows, suggestions, rejected
 * quests and cancelled plans never leave here; nor do votes, reports, tokens, owners or locations. The list is
 * bounded to 1..100, newest first by publication/creation time, cleaned and on https://openvibe.fun only.
 *
 * Withdrawals: Network's site-feeds removes rows outside its generic missing-window check only on an explicit
 * signal (last item of a type, the oldest item, an empty feed, 304 refreshes). Every item actually served is
 * recorded in the internal `fun_feed_publications` table (kind + row id only, never content). A later response
 * includes `withdrawn: [{ type: 'quest'|'plan', id }]` for each previously-served row that is no longer public,
 * unlisted, restricted by its share audience, hidden or cancelled. Withdrawal always wins: a row named in
 * `withdrawn` is removed from `items`/`restored` before the response is serialized or hashed into the ETag.
 *
 * Republishing: rows marked withdrawn are tracked in the internal `withdrawn` flag. When a withdrawn row becomes
 * public again and is inside the current page it returns in `items` with its original `at`; when it is below the
 * page limit it is listed in `restored: [item]` with its original `at`, so Network can restore it at its original
 * feed position without widening the page or re-listing unrelated history. Still-public history outside the page
 * limit is never withdrawn and is never needed in `restored`.
 *
 * Consumer acknowledgement: a reader that sends `X-Feed-Ack: 1` supports acknowledgement of ambiguous disconnects.
 * Its 200 response carries an `ack` token and new publications are held in `fun_feed_pending_publications` instead
 * of `fun_feed_publications`; POST /api/v1/feed/public/ack?ack=<token> promotes them after the reader has applied
 * the response. A disconnect after the producer wrote the body (or a body the reader never applied) therefore
 * leaves no receipt and can never produce a later withdrawal for an item nobody received. Readers without the
 * header keep the immediate receipt behavior for compatibility.
 */
const crypto = require('crypto');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { PUBLIC_QUEST_STATUSES, SLUG_RE } = require('./store');

const ORIGIN = 'https://openvibe.fun';
const PUBLIC_PLAN_STATUSES = Object.freeze(['voting', 'decided']);
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const CONTROL = /[\u0000-\u001f\u007f]+/g;

const QUEST_SQL = `SELECT id, slug, title, brief, category, status, city, accepted_at, created_at, updated_at
    FROM fun_quests
    WHERE visibility = 'public' AND status = ANY($1::text[])
    ORDER BY COALESCE(accepted_at, created_at) DESC, id DESC
    LIMIT $2`;
const PLAN_SQL = `SELECT id, slug, title, summary, city, status, starts_at, created_at, updated_at
    FROM fun_plans
    WHERE visibility = 'public' AND status = ANY($1::text[])
    ORDER BY created_at DESC, id DESC
    LIMIT $2`;
// Recheck first-seen page candidates alongside existing receipts, but only the latter can be withdrawn.
// Lock eligible, unreceipted rows until the response decision/receipt commit; a visibility change that wins
// the row lock is seen here, and a later one happens after the publication snapshot.
const FINAL_ELIGIBILITY_SQL = `WITH candidates AS (
    SELECT c.kind, c.source_id FROM unnest($3::text[], $4::text[]) AS c(kind, source_id)
    WHERE NOT EXISTS (SELECT 1 FROM fun_feed_publications p WHERE p.kind = c.kind AND p.source_id = c.source_id)
), new_quests AS (
    SELECT q.id FROM candidates c JOIN fun_quests q ON c.kind = 'quest' AND q.id = c.source_id
    WHERE q.visibility = 'public' AND q.status = ANY($1::text[])
    ORDER BY q.id FOR SHARE OF q
), new_plans AS (
    SELECT pl.id FROM candidates c JOIN fun_plans pl ON c.kind = 'plan' AND pl.id = c.source_id
    WHERE pl.visibility = 'public' AND pl.status = ANY($2::text[])
    ORDER BY pl.id FOR SHARE OF pl
), dead AS (
    SELECT p.kind, p.source_id
    FROM fun_feed_publications p
    LEFT JOIN fun_quests q ON p.kind = 'quest' AND q.id = p.source_id
        AND q.visibility = 'public' AND q.status = ANY($1::text[])
    LEFT JOIN fun_plans pl ON p.kind = 'plan' AND pl.id = p.source_id
        AND pl.visibility = 'public' AND pl.status = ANY($2::text[])
    WHERE (p.kind = 'quest' AND q.id IS NULL) OR (p.kind = 'plan' AND pl.id IS NULL)
), marked AS (
    UPDATE fun_feed_publications p
    SET withdrawn = true
    FROM dead d
    WHERE p.kind = d.kind AND p.source_id = d.source_id AND p.withdrawn = false
)
SELECT kind, source_id, true AS published FROM dead
UNION ALL
SELECT c.kind, c.source_id, false AS published FROM candidates c
LEFT JOIN new_quests q ON c.kind = 'quest' AND q.id = c.source_id
LEFT JOIN new_plans pl ON c.kind = 'plan' AND pl.id = c.source_id
WHERE (c.kind = 'quest' AND q.id IS NULL) OR (c.kind = 'plan' AND pl.id IS NULL)`;
const RESTORED_QUEST_SQL = `SELECT q.id, q.slug, q.title, q.brief, q.category, q.status, q.city, q.accepted_at, q.created_at, q.updated_at
    FROM fun_feed_publications p
    JOIN fun_quests q ON q.id = p.source_id
    WHERE p.kind = 'quest' AND p.withdrawn = true
      AND q.visibility = 'public' AND q.status = ANY($1::text[])
    ORDER BY COALESCE(q.accepted_at, q.created_at) DESC, q.id DESC`;
const RESTORED_PLAN_SQL = `SELECT pl.id, pl.slug, pl.title, pl.summary, pl.city, pl.status, pl.starts_at, pl.created_at, pl.updated_at
    FROM fun_feed_publications p
    JOIN fun_plans pl ON pl.id = p.source_id
    WHERE p.kind = 'plan' AND p.withdrawn = true
      AND pl.visibility = 'public' AND pl.status = ANY($1::text[])
    ORDER BY pl.created_at DESC, pl.id DESC`;

/** Strip tags/scripts, control characters and extra whitespace, then bound the text. */
function stripMarkup(value) {
    return String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ');
}
function clean(value, max = 500) {
    return stripMarkup(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();
}

/** Brief/summary plus the small public metadata tail, keeping the tail inside the shared 500-character limit. */
function joinText(lead, details, max = 500) {
    const meta = details.map((v) => clean(v, 160)).filter(Boolean).join(' · ');
    if (!meta) return clean(lead, max);
    const head = clean(lead, Math.max(0, max - meta.length - 3));
    return clean(head ? `${head} · ${meta}` : meta, max);
}

function isoAt(value) {
    const t = value instanceof Date ? value.getTime() : Date.parse(String(value == null ? '' : value));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function slugOk(row) {
    return row && typeof row.slug === 'string' && row.slug.length <= 80 && SLUG_RE.test(row.slug);
}

function clampLimit(value) {
    const asked = Number.parseInt(String(value == null ? '50' : value), 10);
    return Number.isFinite(asked) ? Math.min(100, Math.max(1, asked)) : 50;
}

const itemKey = ({ type, id }) => `${type}:${id}`;

function sortItems(items) {
    items.sort((a, b) => (Date.parse(b.at) - Date.parse(a.at)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) || a.type.localeCompare(b.type));
    return items;
}

function questItem(row, base) {
    if (!slugOk(row)) return null;
    const id = String(row.id == null ? '' : row.id);
    if (!ID_RE.test(id)) return null;
    const title = clean(row.title, 120);
    if (!title) return null;
    const at = isoAt(row.accepted_at || row.created_at || row.updated_at);
    if (!at) return null;
    const text = joinText(row.brief, [row.city, row.category, row.status]);
    const item = {
        id, type: 'quest', kind: 'quest', title,
        url: `${base}/q/${encodeURIComponent(row.slug)}`, at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

function planItem(row, base) {
    if (!slugOk(row)) return null;
    const id = String(row.id == null ? '' : row.id);
    if (!ID_RE.test(id)) return null;
    const title = clean(row.title, 120);
    if (!title) return null;
    const at = isoAt(row.created_at || row.updated_at);
    if (!at) return null;
    const starts = isoAt(row.starts_at);
    if (!starts) return null;
    const text = joinText(row.summary, [row.city, row.status, `Starts ${starts}`]);
    const item = {
        id, type: 'plan', kind: 'event', title,
        url: `${base}/plans/${encodeURIComponent(row.slug)}`, at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

function createFunFeed({ db, origin = ORIGIN } = {}) {
    if (!db || typeof db.many !== 'function') throw new TypeError('createFunFeed: db.many is required');
    const base = String(origin || ORIGIN).replace(/\/+$/, '');

    async function list({ limit } = {}) {
        const n = clampLimit(limit);
        const [quests, plans] = await Promise.all([
            db.many(QUEST_SQL, [PUBLIC_QUEST_STATUSES, n]),
            db.many(PLAN_SQL, [PUBLIC_PLAN_STATUSES, n]),
        ]);
        const items = [];
        for (const row of Array.isArray(quests) ? quests : []) {
            const item = questItem(row, base);
            if (item) items.push(item);
        }
        for (const row of Array.isArray(plans) ? plans : []) {
            const item = planItem(row, base);
            if (item) items.push(item);
        }
        return sortItems(items).slice(0, n);
    }

    // The HTTP handler decides freshness using the final, normalized representation inside this transaction.
    // Merely reading the page (or returning a response with no body) is not a publication.
    async function serve({ limit } = {}, finish = (snapshot) => snapshot) {
        if (typeof db.tx !== 'function' || typeof db.query !== 'function') {
            throw new TypeError('createFunFeed.serve: db.tx and db.query are required');
        }
        return await db.tx(async () => {
            const page = await list({ limit });
            // The withdrawn flag is never cleared by another GET: a wider reader (e.g. limit=100) must not consume
            // a restoration that Network's 50-item poll has not seen. Inside the page a restored row returns in
            // items; outside the page it keeps arriving in restored at its original timestamp for every reader.
            const [rq, rp] = await Promise.all([
                db.many(RESTORED_QUEST_SQL, [PUBLIC_QUEST_STATUSES]),
                db.many(RESTORED_PLAN_SQL, [PUBLIC_PLAN_STATUSES]),
            ]);
            // The same statement persists every real withdrawal for later restoration. First-seen
            // rejected candidates are only removed from the payload; their IDs and state are never published.
            const rows = await db.many(FINAL_ELIGIBILITY_SQL, [
                PUBLIC_QUEST_STATUSES, PUBLIC_PLAN_STATUSES, page.map((it) => it.type), page.map((it) => it.id),
            ]);
            const blocked = new Set();
            const withdrawn = [];
            for (const row of rows) {
                const id = String(row.source_id);
                const type = row.kind;
                if (!ID_RE.test(id) || (type !== 'quest' && type !== 'plan')) continue;
                blocked.add(itemKey({ type, id }));
                if (row.published) withdrawn.push({ id, type });
            }
            withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
            const items = page.filter((it) => !blocked.has(itemKey(it)));
            const served = new Set(items.map(itemKey));
            const restored = [];
            for (const row of Array.isArray(rq) ? rq : []) {
                const item = questItem(row, base);
                const key = item && itemKey(item);
                if (item && !served.has(key) && !blocked.has(key)) restored.push(item);
            }
            for (const row of Array.isArray(rp) ? rp : []) {
                const item = planItem(row, base);
                const key = item && itemKey(item);
                if (item && !served.has(key) && !blocked.has(key)) restored.push(item);
            }
            const record = async (servedItems) => {
                if (!servedItems.length) return;
                await db.query(
                    `INSERT INTO fun_feed_publications (kind, source_id)
                     SELECT * FROM unnest($1::text[], $2::text[]) ON CONFLICT (kind, source_id) DO NOTHING`,
                    [servedItems.map((it) => it.type), servedItems.map((it) => it.id)],
                );
            };
            // Ack-capable consumer: hold first publications under a delivery token until POST /ack confirms the
            // response was applied. Legacy consumers keep the immediate receipt path above. Deliveries are kept
            // for ACK_RETENTION_DAYS so a delayed acknowledgement still confirms them; older rows are pruned.
            const recordPending = async (servedItems) => {
                if (!servedItems.length) return null;
                const token = crypto.randomBytes(16).toString('hex');
                const res = await db.query(
                    `WITH prune AS (
                        DELETE FROM fun_feed_deliveries WHERE created_at < now() - interval '30 days'
                     ), candidates AS (
                        SELECT s.kind, s.source_id
                        FROM unnest($2::text[], $3::text[]) AS s(kind, source_id)
                        WHERE NOT EXISTS (
                            SELECT 1 FROM fun_feed_publications p WHERE p.kind = s.kind AND p.source_id = s.source_id
                        )
                     ), delivery AS (
                        INSERT INTO fun_feed_deliveries (token)
                        SELECT $1 WHERE EXISTS (SELECT 1 FROM candidates)
                        RETURNING token
                     ), ins AS (
                        INSERT INTO fun_feed_pending_publications (token, kind, source_id)
                        SELECT d.token, c.kind, c.source_id FROM delivery d CROSS JOIN candidates c
                        RETURNING 1
                     )
                     SELECT COUNT(*)::int AS n FROM ins`,
                    [token, servedItems.map((it) => it.type), servedItems.map((it) => it.id)],
                );
                const n = res && res.rows && res.rows[0] ? Number(res.rows[0].n) : 0;
                return n > 0 ? token : null;
            };
            return await finish({ items, withdrawn, restored: sortItems(restored) }, record, recordPending);
        });
    }

    return { list, serve };
}

function feedItems(db, { limit = 50, origin = ORIGIN } = {}) {
    return createFunFeed({ db, origin }).list({ limit });
}

function representation(out, { limit, origin, site, siteName }) {
    const wseen = new Set();
    const withdrawn = [];
    for (const w of Array.isArray(out.withdrawn) ? out.withdrawn : []) {
        if (!w || !ID_RE.test(String(w.id || '')) || !['quest', 'plan'].includes(w.type)) continue;
        const key = `${w.type}:${w.id}`;
        if (wseen.has(key)) continue;
        wseen.add(key);
        withdrawn.push({ id: String(w.id), type: w.type });
    }
    withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
    const seen = new Set();
    const items = [];
    for (const x of Array.isArray(out.items) ? out.items : []) {
        const it = normaliseItem(x, { origin });
        if (!it) continue;
        const key = `${it.type}:${it.id}`;
        // Withdrawal wins over the page before serialization (and before the ETag is computed).
        if (wseen.has(key) || seen.has(key)) continue;
        seen.add(key);
        items.push(it);
        if (items.length >= limit) break;
    }
    sortItems(items);
    const restored = [];
    const rseen = new Set();
    for (const x of Array.isArray(out.restored) ? out.restored : []) {
        const it = normaliseItem(x, { origin });
        if (!it) continue;
        const key = `${it.type}:${it.id}`;
        if (wseen.has(key) || seen.has(key) || rseen.has(key)) continue;
        rseen.add(key);
        restored.push(it);
    }
    sortItems(restored);
    return { body: JSON.stringify({ site, site_name: clean(siteName, 40) || site, items, withdrawn, restored }), items };
}

/** Thrown inside the serve transaction so an attempt that sends no body rolls back every change it made. */
class Unsent extends Error {
    constructor(result) {
        super('feed response not sent');
        this.result = result;
    }
}

/**
 * HTTP handler for GET/HEAD /api/v1/feed/public: explicit withdrawals/restorations and ETag/304.
 *
 * Receipts (new publications and withdrawn flags) are committed only by a GET that is about to send its 200 body.
 * HEAD, every 304, and an attempt whose connection is already closed (Network's five-second poll timing out while
 * the final eligibility read waits for an edit's row lock) roll the whole transaction back, so they neither claim
 * items nobody received nor mark withdrawals nobody received; receipts committed by earlier delivered responses are
 * never touched. A close after the commit while the body is in flight cannot be known here: a reader that sends
 * `X-Feed-Ack: 1` gets an `ack` token on the 200 response and its new publications are only promoted to receipts
 * by POST /api/v1/feed/public/ack after it has applied the response.
 */
function createFunFeedHandler({ db, origin = ORIGIN, site = 'fun', siteName = 'Fun', now = () => Date.now(), log = console } = {}) {
    const feed = createFunFeed({ db, origin });
    return async function funFeedHandler(req, res) {
        let closed = false;
        if (res && typeof res.once === 'function') res.once('close', () => { closed = true; });
        const gone = () => closed || res.destroyed === true || Boolean(req.socket && req.socket.destroyed);
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        const ackMode = String((req.get && req.get('x-feed-ack')) || '').trim() === '1';
        let out;
        try {
            out = await feed.serve({ limit }, async (snapshot, record, recordPending) => {
                const { body, items } = representation(snapshot, { limit, origin, site, siteName });
                const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
                res.set({ ETag: tag });
                // Determine every bodyless response before recording. Keep explicit validator
                // matching on revalidation requests as before, and account for Express's automatic 304.
                const inm = String(req.get('if-none-match') || '').trim();
                const matched = inm === '*' || inm.split(',').some((part) => part.trim().replace(/^W\//, '') === tag);
                const notModified = matched || req.fresh;
                const result = { body, notModified };
                if (req.method !== 'GET' || notModified || gone()) throw new Unsent(result);
                if (ackMode) {
                    const token = await recordPending(items);
                    if (gone()) throw new Unsent(result);
                    if (token) result.ack = token;
                } else {
                    await record(items);
                    if (gone()) throw new Unsent(result);
                }
                return result;
            });
        } catch (err) {
            if (err instanceof Unsent) {
                out = err.result;
            } else {
                if (log && log.warn) log.warn(`[feed-source] ${site}: ${err && err.message}`);
                res.removeHeader('ETag');
                res.set('Cache-Control', 'no-store');
                return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
            }
        }
        if (gone()) return undefined;
        res.set({ 'Cache-Control': 'public, max-age=60' });
        if (out.notModified) return res.status(304).end();
        return res.status(200).send(`${out.body.slice(0, -1)}${out.ack ? `,"ack":"${out.ack}"` : ''},"generated_at":"${new Date(now()).toISOString()}"}`);
    };
}

const ACK_TOKEN_RE = /^[0-9a-f]{32}$/;
const FEED_ACK_PATH = `${FEED_PATH}/ack`;

/**
 * POST /api/v1/feed/public/ack?ack=<token>: the consumer confirms it received and applied the 200 response that
 * carried this token. New publications held for that delivery become real receipts atomically. A token is retained
 * for 7 days: an acknowledgement after that is 410 feed.ack.expired, an unknown token is 404 feed.ack.unknown, and
 * only a token that was genuinely acknowledged earlier is an idempotent 200. Invalid tokens are 400; database
 * failures are 503 feed.unavailable (the consumer retries). Neither expired nor unknown evidence is ever reported
 * as confirmed.
 */
function createFunFeedAckHandler({ db, site = 'fun', log = console } = {}) {
    if (!db || typeof db.tx !== 'function' || typeof db.query !== 'function') throw new TypeError('createFunFeedAckHandler: db.tx and db.query are required');
    return async function funFeedAckHandler(req, res) {
        res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        const token = String((req.query && req.query.ack) || '').trim();
        if (!ACK_TOKEN_RE.test(token)) {
            return res.status(400).send(JSON.stringify({ error: 'A valid feed acknowledgement token is required', code: 'feed.ack.invalid' }));
        }
        try {
            const result = await db.tx(async () => {
                const rows = await db.many(
                    `SELECT acknowledged_at, (created_at < now() - interval '7 days') AS expired
                     FROM fun_feed_deliveries WHERE token = $1 FOR UPDATE`,
                    [token],
                );
                const delivery = rows && rows[0];
                if (!delivery) {
                    return { status: 404, body: { ok: false, code: 'feed.ack.unknown', error: 'Unknown feed acknowledgement token' } };
                }
                if (delivery.acknowledged_at != null) {
                    return { status: 200, body: { ok: true, acknowledged: 0 } };
                }
                const expired = delivery.expired === true || delivery.expired === 't' || delivery.expired === 1;
                if (expired) {
                    return { status: 410, body: { ok: false, code: 'feed.ack.expired', error: 'This feed acknowledgement token has expired; read the feed again' } };
                }
                const inserted = await db.query(
                    `INSERT INTO fun_feed_publications (kind, source_id)
                     SELECT kind, source_id FROM fun_feed_pending_publications WHERE token = $1
                     ON CONFLICT (kind, source_id) DO NOTHING`,
                    [token],
                );
                await db.query('DELETE FROM fun_feed_pending_publications WHERE token = $1', [token]);
                await db.query('UPDATE fun_feed_deliveries SET acknowledged_at = now() WHERE token = $1', [token]);
                const acknowledged = inserted && inserted.rowCount != null ? Number(inserted.rowCount) : 0;
                return { status: 200, body: { ok: true, acknowledged } };
            });
            return res.status(result.status).send(JSON.stringify(result.body));
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${site} ack: ${err && err.message}`);
            return res.status(503).send(JSON.stringify({ error: 'The acknowledgement is not available right now', code: 'feed.unavailable' }));
        }
    };
}

module.exports = { createFunFeed, createFunFeedHandler, createFunFeedAckHandler, feedItems, ORIGIN, PUBLIC_PLAN_STATUSES, FEED_PATH, FEED_ACK_PATH };
