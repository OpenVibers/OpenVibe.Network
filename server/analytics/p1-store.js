'use strict';
const { METHODS } = require('node:http');

const DAY = 86400000;
const RETENTION_DAYS = 30;
const MAX_EVENTS = 100;
const MAX_BODY = 256 * 1024;
const FUTURE_MS = 5 * 60000;
const FIELDS = 'id time site route method status duration_ms bytes kind client_class device_class referrer_host utm country visitor session account anonymous'.split(' ');
const KINDS = new Set('page api asset websocket feed beacon'.split(' '));
const CLIENTS = new Set('browser link android cli api_key agent bot unknown'.split(' '));
const DEVICES = new Set('desktop mobile tablet other unknown'.split(' '));
const METHODS_ALLOWED = new Set([...METHODS, 'OTHER']);
const UTM_KEYS = new Set(['source', 'medium', 'campaign', 'term', 'content']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const ROUTE = /^\/[A-Za-z0-9_:/.*{}@+-]{0,199}$/;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const utcMidnight = (ms) => Math.floor(ms / DAY) * DAY;
const integer = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nullable = (v, predicate) => v === null || predicate(v);
const matches = (re) => (v) => typeof v === 'string' && re.test(v);
const hostOf = matches(HOST);
const dateResult = (v) => v instanceof Date ? dayOf(v.getTime()) : String(v).slice(0, 10);

function validateBatch(body, sites, now = Date.now()) {
    if (!object(body) || Object.keys(body).length !== 1 || !Array.isArray(body.events) || !integer(body.events.length, 1, MAX_EVENTS)) return null;
    const from = utcMidnight(now) - (RETENTION_DAYS - 1) * DAY;
    const to = now + FUTURE_MS;
    for (const e of body.events) {
        if (!object(e) || Object.keys(e).length !== FIELDS.length || !FIELDS.every((k) => Object.hasOwn(e, k))) return null;
        if (!matches(UUID)(e.id) || !matches(ISO)(e.time) || !hostOf(e.site) || !nullable(e.route, matches(ROUTE))
            || !METHODS_ALLOWED.has(e.method) || !integer(e.status, 100, 599) || !integer(e.duration_ms, 0, 604800000)
            || !nullable(e.bytes, (n) => integer(n, 0, Number.MAX_SAFE_INTEGER)) || !KINDS.has(e.kind)
            || !CLIENTS.has(e.client_class) || !DEVICES.has(e.device_class) || !nullable(e.referrer_host, hostOf)
            || !object(e.utm) || !nullable(e.country, (v) => v !== 'XX' && matches(/^[A-Z]{2}$/)(v))
            || !nullable(e.visitor, matches(/^[a-f0-9]{64}$/)) || !nullable(e.session, matches(UUID))
            || !nullable(e.account, matches(SUBJECT)) || typeof e.anonymous !== 'boolean') return null;
        if (e.anonymous && (e.visitor || e.session || e.account || e.referrer_host || Object.keys(e.utm).length)) return null;
        if (Object.entries(e.utm).some(([k, v]) => !UTM_KEYS.has(k) || !matches(/^[a-zA-Z0-9][a-zA-Z0-9_+-]{0,99}$/)(v))) return null;
        const time = Date.parse(e.time);
        if (!Number.isFinite(time) || time < from || time > to || new Date(time).toISOString() !== e.time) return null;
        if (!sites.has(e.site)) return false;
    }
    return body.events;
}

// One statement claims IDs, appends raw rows, advances distinct sets, and increments counts. Any
// failed write rolls back the receipt, too. ORDER BY gives competing batches the same lock order.
const INSERT = `
WITH input AS (
    SELECT *, ("time" AT TIME ZONE 'UTC')::date AS day
    FROM jsonb_to_recordset(?::jsonb) AS e(id uuid, "time" timestamptz, site text, route text, method text, status smallint,
        duration_ms integer, bytes bigint, kind text, client_class text, device_class text,
        referrer_host text, utm jsonb, country text, visitor text, session uuid, account text, anonymous boolean)
),
receipt AS (
    INSERT INTO analytics_p1_receipts (source, id, expires)
    SELECT ?, id, day + ${RETENTION_DAYS} FROM input ORDER BY id
    ON CONFLICT (source, id) DO NOTHING RETURNING id, source
),
raw AS (
    INSERT INTO analytics_p1_events
    (day, source, id, "time", site, route, method, status, duration_ms, bytes, kind, client_class,
     device_class, referrer_host, utm, country, visitor, session, account, anonymous)
    SELECT day, receipt.source, i.id, "time", site, route, method, status, duration_ms, bytes, kind,
           client_class, device_class, referrer_host, utm, country, visitor, session, account, anonymous
    FROM receipt JOIN input i ON i.id = receipt.id ORDER BY day, i.id
    RETURNING day, "time", site, method, status, kind, client_class, visitor, anonymous
),
bins AS (
    SELECT day, site, h.hour, client_class = 'bot' AS bot, visitor, anonymous,
           kind = 'page' AND method = 'GET' AND (status BETWEEN 200 AND 299 OR status = 304) AS page
    FROM raw CROSS JOIN LATERAL (VALUES (-1::smallint), (EXTRACT(HOUR FROM "time" AT TIME ZONE 'UTC')::smallint)) AS h(hour)
),
seen AS (
    INSERT INTO analytics_p1_visitors (day, site, hour, bot, visitor)
    SELECT DISTINCT day, site, hour, bot, visitor
    FROM bins WHERE page AND NOT anonymous AND visitor IS NOT NULL ORDER BY day, site, hour, bot, visitor
    ON CONFLICT (day, site, hour, bot, visitor) DO NOTHING
    RETURNING day, site, hour, bot
),
visits AS (SELECT day, site, hour, bot, count(*) AS n FROM seen GROUP BY day, site, hour, bot),
traffic AS (
    SELECT day, site, hour, bot, count(*) AS requests, count(*) FILTER (WHERE anonymous) AS anonymous_requests,
           count(*) FILTER (WHERE page) AS page_views FROM bins GROUP BY day, site, hour, bot
),
advanced AS (
    INSERT INTO analytics_p1_rollups (day, site, hour, bot, requests, anonymous_requests, page_views, visitors)
    SELECT v.day, v.site, v.hour, v.bot, v.requests, v.anonymous_requests, v.page_views, coalesce(s.n, 0)
    FROM traffic v LEFT JOIN visits s USING (day, site, hour, bot) ORDER BY v.day, v.site, v.hour, v.bot
    ON CONFLICT (day, site, hour, bot) DO UPDATE SET
      requests = analytics_p1_rollups.requests + excluded.requests,
      anonymous_requests = analytics_p1_rollups.anonymous_requests + excluded.anonymous_requests,
      page_views = analytics_p1_rollups.page_views + excluded.page_views,
      visitors = analytics_p1_rollups.visitors + excluded.visitors
)
SELECT count(*) AS accepted FROM raw`;

async function ingest(db, source, events) {
    return db.tx(async (tx) => {
        const subjects = [...new Set(events.map((e) => e.account).filter(Boolean))];
        const active = new Set(subjects.length ? await tx.prepare(
            `SELECT subject_id FROM users WHERE subject_id IN (${subjects.map(() => '?').join(',')})
             AND deleted_at IS NULL AND merged_into IS NULL AND coalesce(is_anon, 0) = 0 ORDER BY id FOR SHARE`).pluck().all(...subjects) : []);
        // Lock order matches account erasure. A late or retried event cannot recreate an erased person's history.
        // A receipt that already exists is a duplicate even when its person was erased: the retry counts once.
        const unique = new Map();
        for (const e of events) if (!unique.has(e.id)) unique.set(e.id, e);
        const ids = [...unique.keys()];
        const known = new Set(ids.length ? await tx.prepare(
            `SELECT id FROM analytics_p1_receipts WHERE source = ? AND id IN (${ids.map(() => '?').join(',')})`
        ).pluck().all(source, ...ids) : []);
        const fresh = new Map();
        let dropped = 0;
        for (const e of unique.values()) {
            if (known.has(e.id)) continue;
            if (e.account && !active.has(e.account)) { dropped++; continue; }
            fresh.set(e.id, e);
        }
        const accepted = fresh.size ? Number((await tx.prepare(INSERT).get(JSON.stringify([...fresh.values()]), source)).accepted) : 0;
        return { accepted, duplicates: events.length - accepted - dropped, dropped };
    });
}

const PARENTS = ['analytics_p1_events', 'analytics_p1_visitors'];
// Owner-only, not driven by a request. No default partition that could accumulate unpruned rows.
// Dates/identifiers are produced here from UTC, never from an event or query parameter.
async function rotate(owner, now = Date.now(), { create = true } = {}) {
    const today = utcMidnight(now);
    const cutoff = dayOf(today - (RETENTION_DAYS - 1) * DAY);
    for (const parent of PARENTS) {
        await owner.tx(async (tx) => {
            const names = async () => (await tx.prepare(`
                SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
                WHERE c.relnamespace = to_regnamespace(current_schema()) AND i.inhparent = to_regclass(?)
                ORDER BY c.relname`).all(parent)).map((r) => r.relname);
            const prefix = parent + '_d';
            const wanted = new Map();
            const expired = (name) => name.startsWith(prefix) && /^\d{8}$/.test(name.slice(prefix.length))
                && name.slice(prefix.length) < cutoff.replaceAll('-', '');
            if (create) for (let day = today - (RETENTION_DAYS - 1) * DAY; day <= today + DAY; day += DAY) {
                const low = dayOf(day);
                wanted.set(prefix + low.replaceAll('-', ''), [low, dayOf(day + DAY)]);
            }
            const first = await names();
            const current = new Set(first);
            if (!first.some(expired) && [...wanted.keys()].every((n) => current.has(n))) return;
            // Serialize changes across replicas, but don't take a blocking DDL lock on an ordinary no-op sweep.
            await tx.exec(`LOCK TABLE ONLY ${parent} IN ACCESS EXCLUSIVE MODE`);
            const seen = new Set(await names());
            for (const [name, [low, high]] of wanted) {
                if (!seen.has(name)) await tx.exec(`CREATE TABLE ${name} PARTITION OF ${parent} FOR VALUES FROM ('${low}') TO ('${high}')`);
            }
            for (const name of seen) if (expired(name)) await tx.exec(`DROP TABLE ${name}`);
        });
    }
    // Keep individual maintenance transactions bounded, and never lock receipts while doing partition DDL.
    await owner.prepare(`
        DELETE FROM analytics_p1_receipts AS r USING (
            SELECT source, id FROM analytics_p1_receipts WHERE expires <= ?::date
            ORDER BY expires, source, id LIMIT 10000
        ) AS expired WHERE (r.source, r.id) = (expired.source, expired.id)`).run(dayOf(today));
}

const hide = (v) => Number(v) >= 5 ? Number(v) : null;
function period(day, hour, now) {
    const start = Date.parse(day + 'T00:00:00.000Z') + Math.max(0, hour) * 3600000;
    const length = hour === -1 ? DAY : 3600000;
    return { start: new Date(start).toISOString(), complete: start + length <= now,
        elapsed_seconds: Math.max(0, Math.min(length, now - start)) / 1000, period_seconds: length / 1000 };
}
async function summary(db, sites, { days = 7, grain = 'day', now = Date.now() } = {}) {
    const today = utcMidnight(now);
    const start = dayOf(today - (days - 1) * DAY);
    const hourly = grain === 'hour';
    const hours = hourly ? new Date(now).getUTCHours() : -1;
    const rows = await db.prepare(`
        SELECT day, site, hour, bot, requests, anonymous_requests, page_views, visitors FROM analytics_p1_rollups
        WHERE day BETWEEN ?::date AND ?::date AND site = ANY(?::text[])
          AND ${hourly ? '(hour BETWEEN 0 AND 23 AND (day < ?::date OR hour <= ?))' : 'hour = -1'}
        ORDER BY day, site, hour, bot
    `).all(start, dayOf(today), [...sites], ...(hourly ? [dayOf(today), hours] : []));
    const keyed = new Map(rows.map((r) => [`${dateResult(r.day)}:${r.site}:${r.hour}:${r.bot}`, r]));
    const buckets = [];
    for (let t = today - (days - 1) * DAY; t <= today; t += DAY) {
        const day = dayOf(t);
        for (let h = hourly ? 0 : -1; h <= (hourly ? t === today ? hours : 23 : -1); h++) {
            const values = [];
            for (const site of sites) {
                const counts = (bot) => {
                    const row = keyed.get(`${day}:${site}:${h}:${bot}`);
                    const identifiedComplement = Number(row?.requests) - Number(row?.anonymous_requests);
                    return { requests: hide(row?.requests), page_views: hide(row?.page_views), visitors: hide(row?.visitors),
                        anonymous_requests: identifiedComplement > 0 && identifiedComplement < 5 ? null : hide(row?.anonymous_requests) };
                };
                values.push({ site, non_bot: counts(false), bot: counts(true) });
            }
            buckets.push({ ...period(day, h, now), sites: values });
        }
    }
    return { as_of: new Date(now).toISOString(), granularity: grain, timezone: 'UTC', suppress_below: 5, buckets };
}

// Subjects are the person's own and every account folded into it, directly or nested: the same set erasure deletes.
async function exportFor(db, subjects, limit) {
    if (!subjects.length) return { rows: [], truncated: false };
    const rows = await db.prepare(`
        SELECT "time", site, route, method, status, duration_ms, bytes, kind, client_class, device_class,
               referrer_host, utm, country
        FROM analytics_p1_events WHERE account = ANY(?::text[])
        ORDER BY "time" DESC, day DESC, source, id LIMIT ?
    `).all(subjects, limit + 1);
    return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

module.exports = { DAY, RETENTION_DAYS, MAX_EVENTS, MAX_BODY, hostOf, validateBatch, ingest, rotate, summary, exportFor };
