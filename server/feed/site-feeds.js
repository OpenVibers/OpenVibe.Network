'use strict';
/**
 * Every site's own feed (12-11; the owner: the feed "is missing stuff and missing some sites and missing some data …
 * made more modular and useful"). 11 of 61 sites put anything in the feed in a week (Codex, feed-coverage-1211): this
 * file had a hand-written reader for a few. A site now publishes its newest public things with openvibe-shared/
 * feed-source at GET /api/v1/feed/public, and this reads every open site the same way, so a site joins the feed by
 * publishing that list, with no change here.
 *
 *   createSiteFeeds({ db, sites, fetchImpl, now, log }) → { run() → { asked, changed, created, missing } }
 *     sites       [{ id, url, fetchUrl? }]: the open sites (server/frame/sites.js), each read at
 *                 <fetchUrl || url>/api/v1/feed/public; `url` stays the canonical public link base when a
 *                 configured transport (e.g. OV_WORK_URL loopback) is not the public origin
 *     every pass  the sites that are due: a site with a list every pass (its ETag answers 304 while nothing changed), a
 *                 site without one (404) an hour later; six at a time, five seconds each
 *     each item   a row of feed_items: source_service the site, source_type and source_id the item's, the site's name,
 *                 public; a list that names another site, or a row that is not a thing of the site, is not taken
 *     withdrawn   optional [{ type, id }]: explicit withdrawals for rows the site no longer lists (last/oldest item,
 *                 empty feed, unlisted/hidden/cancelled work). A withdrawal is always reversible: any other field
 *                 (e.g. a `permanent` flag) is ignored, so a public feed response can never erase a saved Today
 *                 position; only Today's authenticated feed_status read (sources.js) purges one. Processed in
 *                 bounded batches until every entry is handled before the ETag is accepted; withdrawal wins over
 *                 any same-key item/restored entry.
 *     restored    optional [item]: full items for republished rows that are outside the site's page limit; ingested
 *                 at their original timestamp even though they are not in the current page.
 *     explicit    a response with a `withdrawn` array owns its removals (all served rows are tracked by the source),
 *                 so the old generic per-type time-window removal is skipped and still-public history cannot be cut.
 *     ack         the poll asks for consumer acknowledgement (`X-Feed-Ack: 1`); a source that answers with an `ack`
 *                 token gets POST /api/v1/feed/public/ack only after this response has committed. If the
 *                 acknowledgement fails the ETag is not accepted, so the next poll re-reads and retries the ack.
 *     silence     without `withdrawn`, a row the list stops naming leaves only when the response proves the list was
 *                 not cut for its type AND two reads in a row miss it (SRC-01: a bounded list must not turn silence
 *                 into a deletion, and one bad read must not remove a row). A list can be cut by the page limit
 *                 (LIMIT) and by a site's own cap per type (Design: twelve releases, in its changelog's order, not by
 *                 time), and neither cut is visible, so the proof is: a clean response (no continuation or partial
 *                 mark, a `total` that equals what it served, every item one this reader takes, every `at` a real ISO
 *                 time: not 2026-02-30, not before 2000, not over a year ahead), under the limit, naming fewer of that
 *                 type than the most this reader has seen a clean response name (a cap that held more then is not full
 *                 now, so everything of the type the site still has is listed). A site can lower its cap (Design went from
 *                 43 releases to twelve), so once a clean list names a newcomer of the type and no more of it than the
 *                 clean list before (something was pushed out), that count is the cap now: the type removes nothing
 *                 on that read, and later reads compare against it. A reader that has not seen such a list
 *                 yet (a restart) proves nothing and removes nothing. Then, per type, only rows strictly newer than
 *                 its oldest listed row can leave; rows at that time may sit past a cut and stay. The first miss is a
 *                 receipt in feed_item_misses (store.confirmMissing), written in the read's transaction; while one
 *                 waits, the ETag is not kept, so the second read is a whole new answer, never a 304 of the first. A
 *                 row named in `items` or `restored` on a clean read loses its receipt, and so does the row such an item
 *                 is stored as (a URL twin), whatever the read proves for its type. A listed item keeps the row it is
 *                 stored as (a post whose address is already a row updates that row, store.upsertItem), and so does a
 *                 `restored` item. A read with `withdrawn`, or one that is not clean, removes nothing by silence and clears every
 *                 receipt. Anything less keeps every row.
 */
const store = require('./store');
const topicAlerts = require('../notifications/topic-alerts');
const { alertRecorded } = require('./events');

const PATH = '/api/v1/feed/public';
const LIMIT = 50;
const ACK_TOKEN = /^[0-9a-f]{32}$/;
const MISSING_WAIT_MS = 60 * 60 * 1000;
const WITHDRAW_BATCH = 2000;
const ID = /^[A-Za-z0-9._:~-]{1,160}$/;
const TYPE = /^[a-z][a-z0-9_-]{0,39}$/;
// A response that says it goes on (a cursor, a next page, a cut) is not the whole list.
const CONTINUED = ['next', 'next_cursor', 'cursor', 'more', 'has_more', 'partial', 'truncated'];
// The time a site states, as openvibe-shared/feed-source serves it; a looser date ('Dec 10, 2026') proves no cutoff.
const ISO_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const KINDS = new Set(['post', 'pic', 'clip', 'video', 'live', 'meme', 'deal', 'work', 'game', 'wiki', 'news', 'poll', 'update', 'stream', 'event', 'quest', 'report']);

function onSite(url, base) {
    try {
        const u = new URL(String(url || ''));
        const host = new URL(base).hostname;
        return u.protocol === 'https:' && (u.hostname === host || u.hostname.endsWith(`.${host}`)) ? u.href : null;
    } catch { return null; }
}
// A list that says it is incomplete (`partial: true`, `complete: false`, `truncated: true`, or a part of it that is not
// 'ok') is no evidence that anything it does not name is gone.
function markedPartial(d) {
    if (d.partial === true || d.complete === false || d.truncated === true) return true;
    return !!(d.sources && typeof d.sources === 'object' && Object.values(d.sources).some((v) => v !== 'ok'));
}
// An item's time a list can be believed about: an ISO date of a real calendar day, not before 2000 and not more than a
// year ahead. One that is not (unparsable, 1970, 9999) would leave its own row out of the list's time or stretch that
// time over all history. Date.parse rolls an impossible day over (2026-02-30 is March 2, 2026-04-31 is May 1) and reads
// other shapes loosely ('Feb 30 2026'), so the day is checked against its month and only the ISO shape feed-source
// writes is believed; such an item is still stored, but its read infers no removal (review of #1628).
const EARLIEST_AT = Date.parse('2000-01-01T00:00:00Z');
const AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;
function realDay(s) {
    const m = ISO_DAY.exec(s);
    if (!m) return false;
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return mo >= 1 && mo <= 12 && d >= 1 && d <= new Date(Date.UTC(y, mo, 0)).getUTCDate();
}
function plausibleAt(v, nowMs) {
    const s = String(v == null ? '' : v);
    const t = Date.parse(s);
    return Number.isFinite(t) && realDay(s) && t >= EARLIEST_AT && t <= nowMs + AHEAD_MS;
}
const https = (v) => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' ? u.href : null; } catch { return null; } };

function createSiteFeeds({ db, sites = [], fetchImpl = globalThis.fetch, now = () => Date.now(), log = console, concurrency = 6, notifications = null } = {}) {
    // site id → { etag, missingUntil, counts: Map type → most items one clean list named (or the cap last seen full),
    //             named: Map type → the stored ids the last clean list named }
    const state = new Map();

    function feedRow(site, bases, siteName, it, snapshotAt) {
        let url = null;
        if (it && typeof it.url === 'string') {
            for (const base of bases) {
                const u = onSite(it.url, base);
                if (u) { url = u; break; }
            }
        }
        const at = it && Date.parse(it.at);
        if (!url || !ID.test(String(it.id || '')) || !TYPE.test(String(it.type || '')) || !it.title || !Number.isFinite(at)) return null;
        const actor = it.actor && typeof it.actor === 'object' ? it.actor : {};
        let startsMs = it.starts_at != null ? Date.parse(String(it.starts_at)) : NaN;
        // Today's feed item states its structured start when available; older/plain items only carry the card's
        // "Starts YYYY-MM-DD HH:MM UTC" label, which keeps the stored starts_at in sync on reschedule too.
        if (!Number.isFinite(startsMs) && site.id === 'today' && String(it.type) === 'event') {
            const label = /^Starts (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC\b/.exec(String(it.text || ''));
            if (label) startsMs = Date.parse(`${label[1]}T${label[2]}:00Z`);
        }
        return {
            source_service: site.id, source_type: String(it.type), source_id: String(it.id),
            kind: KINDS.has(it.kind) ? it.kind : 'update', title: String(it.title).slice(0, 300), text: it.text ? String(it.text).slice(0, 300) : null,
            url, site: site.id, site_name: siteName,
            actor_subject: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(actor.subject || '')) ? actor.subject : null,
            actor_name: actor.name ? String(actor.name).slice(0, 80) : null,
            origin: actor.subject || actor.name ? 'user' : 'system', visibility: 'public',
            picture_url: https(it.picture), counts: it.counts && typeof it.counts === 'object' ? it.counts : {},
            starts_at: Number.isFinite(startsMs) ? new Date(startsMs).toISOString() : null,
            occurred_at: new Date(at).toISOString(),
            // For topic alerts (R1220-0931-3): topics, tags or a single topic slug; not a feed_items column, never stored.
            topics: topicAlerts.topicsOf(it),
            // The address many items share (a channel page per stream, a room per hour): keyed by source, exactly as the
            // events pull marks the same item, so one stream is one alert whichever collector saw it (review round 3).
            url_shared: topicAlerts.sharedUrl(site.id, String(it.type)),
            // The list is the site as it was when it was made (`generated_at`), not when this read got it: a copy cached for
            // a minute is a snapshot from before a clear or a move an event has already applied, and must not undo it
            // (store.upsertItem judges each field by its own clock). A list that does not say when it was made is now.
            ...(snapshotAt ? { content_at: snapshotAt } : {}),
        };
    }

    async function readSite(site) {
        const st = state.get(site.id) || {};
        if (st.missingUntil && now() < st.missingUntil) return { skipped: true };
        const base = String(site.linkUrl || site.url).replace(/\/+$/, '');
        const fetchBase = String(site.fetchUrl || site.url).replace(/\/+$/, '');
        const altBase = site.altUrl ? String(site.altUrl).replace(/\/+$/, '') : null;
        const bases = [...new Set([base, fetchBase, altBase].filter(Boolean))];
        const endpoints = [...new Set([fetchBase, altBase].filter(Boolean))];
        const auth = site.authHeaders && typeof site.authHeaders === 'function' ? (site.authHeaders() || {}) : {};
        const request = async (b) => await fetchImpl(`${b}${PATH}?limit=${LIMIT}`, {
            redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { Accept: 'application/json', 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)', 'X-Feed-Ack': '1', ...(st.etag ? { 'If-None-Match': st.etag } : {}), ...auth },
        });
        let r = null;
        let rEndpoint = null;
        let absent = 0;
        let failed = false;
        for (const endpoint of endpoints) {
            let res = null;
            try { res = await request(endpoint); } catch { failed = true; continue; }
            if (res.status === 404) { absent++; continue; }
            if (res.ok || res.status === 304) { r = res; rEndpoint = endpoint; break; }
            failed = true;
        }
        if (!r) {
            // Back off only when every configured endpoint answered 404. A 404 from one endpoint plus a connection
            // failure (or another error) from the other is transient, so the next poll must retry immediately.
            if (!failed && endpoints.length > 0 && absent === endpoints.length) {
                // No list any more: nothing answers for the site's old rows (feed_source_spans).
                await store.setSpans(db, site.id);
                state.set(site.id, { missingUntil: now() + MISSING_WAIT_MS });
                return { missing: true };
            }
            return { failed: true };
        }
        // A 304 is only meaningful when this reader actually sent the validator. Once a 200 response starts
        // applying, the old validator is invalidated BEFORE any write: if a write fails partway, the next poll
        // must ask unconditionally (200) instead of letting a source that reverted to its last public state
        // answer 304 and skip reconciliation of the rows this response was supposed to restore.
        if (r.status === 304) return st.etag ? { unchanged: true } : { failed: true };
        if (!r.ok) return { failed: true };
        let d;
        try { d = await r.json(); } catch { return { failed: true }; }
        if (!d || d.site !== site.id || !Array.isArray(d.items)) return { failed: true };
        const siteName = String(d.site_name || site.name || site.id).slice(0, 40);
        const snapshotAt = plausibleAt(d.generated_at, now()) ? new Date(Date.parse(d.generated_at)).toISOString() : null;
        const explicit = Array.isArray(d.withdrawn);
        const withdrawnKeys = new Set();
        if (explicit) {
            for (const w of d.withdrawn) {
                if (!w || typeof w !== 'object' || !ID.test(String(w.id || '')) || !TYPE.test(String(w.type || ''))) continue;
                withdrawnKeys.add(`${String(w.type)}:${String(w.id)}`);
            }
        }
        // Silence can only be read on a clean list (see the header): nothing marked as cut or continued, and every
        // item one this reader takes with an ISO time. A malformed row can carry any time, so it never sets a cutoff.
        const cut = CONTINUED.some((k) => d[k] !== undefined && d[k] !== null && d[k] !== false) || markedPartial(d)
            || (d.total !== undefined && d.total !== null && d.total !== d.items.length);
        const clean = !explicit && !cut && d.items.every((it) => feedRow(site, bases, siteName, it) !== null && ISO_AT.test(String(it.at)) && plausibleAt(it.at, now()));
        state.set(site.id, { etag: null, counts: st.counts, named: st.named });
        // Apply the whole response atomically and accept its ETag only after every withdrawal/item/restore has
        // committed. A mid-batch failure rolls back cleanly and leaves the validator invalidated above.
        const recorded = [];   // [row, stored] for topic alerts, sent only once the transaction has committed
        const videoFeed = site.id === 'media-hub';
        const applied = await db.tx(async () => {
            recorded.length = 0;
            let removed = 0;
            let created = 0;
            // What each type's items are stored as: the listed id, and the row an item actually updated (a URL twin).
            const kept = new Map();
            const keep = (type, res, row) => {
                if (!kept.has(type)) kept.set(type, new Set());
                kept.get(type).add(row.source_id);
                if (res && res.item && res.item.source_type === type) kept.get(type).add(String(res.item.source_id));
            };
            // What each listed item is stored as (its URL twin, or itself), by its type and listed id.
            const storedAs = new Map();
            let pending = 0;
            // Explicit withdrawals run first, in bounded batches, until every entry is handled. A key named here
            // never gets ingested below: withdrawal wins over items and restored.
            if (explicit) {
                for (let i = 0; i < d.withdrawn.length; i += WITHDRAW_BATCH) {
                    for (const w of d.withdrawn.slice(i, i + WITHDRAW_BATCH)) {
                        if (!w || typeof w !== 'object' || !ID.test(String(w.id || '')) || !TYPE.test(String(w.type || ''))) continue;
                        const type = String(w.type);
                        const id = String(w.id);
                        // A withdrawn media-hub video records the decision in feed_video_state under the per-video
                        // lock so a delayed mediahub.video.published event cannot recreate the card.
                        removed += videoFeed && type === 'video'
                            ? await store.withdrawVideoItem(db, id)
                            : await store.removeItem(db, site.id, type, id);
                    }
                }
            }
            for (const it of d.items.slice(0, 100)) {
                const row = feedRow(site, bases, siteName, it, snapshotAt);
                if (!row) continue;
                if (withdrawnKeys.has(`${row.source_type}:${row.source_id}`)) continue;
                // Work's feed is the authoritative publication clock: a legacy card first written by the retired
                // reader may have first_seen_at where the listing's posted_at belongs, so overlapping rows move to it.
                // The Video feed also owns publication time, including cards from the pre-ledger event clock.
                const res = videoFeed && row.source_type === 'video'
                    ? await store.applyVideoSiteItem(db, row, { touch: true })
                    : await store.upsertItem(db, site.id === 'work' ? { ...row, touch: true } : row);
                keep(row.source_type, res, row);
                storedAs.set(`${row.source_type}:${row.source_id}`, res && res.item && res.item.source_type === row.source_type ? String(res.item.source_id) : row.source_id);
                if (res && res.created) created++;
                recorded.push([row, res && res.item]);
            }
            // Republished rows outside the page window arrive as full items in `restored`. A Today row already
            // restored by the legacy reader (or replayed here) keeps its original position; other sites keep their
            // existing touch behavior so a restored row takes the source's stated publication time.
            if (Array.isArray(d.restored)) {
                for (let i = 0; i < d.restored.length; i += WITHDRAW_BATCH) {
                    for (const it of d.restored.slice(i, i + WITHDRAW_BATCH)) {
                        const row = feedRow(site, bases, siteName, it, snapshotAt);
                        if (!row) continue;
                        if (withdrawnKeys.has(`${row.source_type}:${row.source_id}`)) continue;
                        const res = videoFeed && row.source_type === 'video'
                            ? await store.applyVideoSiteItem(db, row, { touch: true })
                            : await store.upsertItem(db, site.id === 'today' ? row : { ...row, touch: true });
                        keep(row.source_type, res, row);
                        if (res && res.created) created++;
                        recorded.push([row, res && res.item]);
                    }
                }
            }
            // What the site no longer lists leaves only on proof and on the second read (SRC-01, see the header). Per
            // type: the items it names now (distinct keys) and their oldest time. A type the list names fewer of than
            // the most a clean list ever did is not at any cap of the site's, and a clean list under the limit was not
            // cut by the page, so every row of that type the site still has is named: an unnamed row strictly newer
            // than the type's oldest listed row is gone, once a second read says so. A row at that time may sit past a
            // cut (date-only times, bulk imports) and stays; older rows are history. A type named as often as before
            // (or more) may be at a cap that dropped a still-public row (Design: a new release pushes out the
            // thirteenth, whatever its date): silence there proves nothing, and its receipts wait as they are.
            const byType = new Map();
            // How far back this read answers for the site's rows (feed_source_spans, main's #1684): a site's own feed
            // page shows a row older than 60 days only while a span covers it. A whole read with `withdrawn` covers
            // every row of the types it serves. A clean one without it covers, per listed type, the rows from where
            // every stored row of the type is one it named or one waiting on a miss receipt (set below); any other
            // read covers nothing, so the site's old rows fall back to the 60 days.
            const spans = new Map();
            if (explicit && !markedPartial(d)) {
                const named = (it) => it && typeof it === 'object' && ID.test(String(it.id || '')) && TYPE.test(String(it.type || ''));
                const served = [...d.items, ...(Array.isArray(d.restored) ? d.restored : []), ...d.withdrawn].filter(named);
                for (const it of served) spans.set(String(it.type), null);
            }
            if (!clean) {
                await store.clearMisses(db, site.id);
            } else {
                const named = (it) => it && typeof it === 'object' && ID.test(String(it.id || '')) && TYPE.test(String(it.type || ''));
                const sighted = [...d.items, ...(Array.isArray(d.restored) ? d.restored.filter(named) : [])];
                // A sighting clears the receipt of the row the item is stored as, too: a post listed under a new id
                // updates its URL twin (store.upsertItem), and that row was just seen, whether or not this read can
                // prove anything for its type (an ineligible read runs no confirmMissing to clear it).
                const seen = new Set(sighted.map((it) => `${String(it.type)}:${String(it.id)}`));
                for (const [type, stored] of kept) for (const id of stored) seen.add(`${type}:${id}`);
                await store.clearMisses(db, site.id, [...seen]);
                for (const it of d.items) {
                    const e = byType.get(it.type) || { keys: new Set(), stored: new Set(), oldest: Infinity };
                    e.keys.add(String(it.id));
                    const key = `${String(it.type)}:${String(it.id)}`;
                    e.stored.add(storedAs.has(key) ? storedAs.get(key) : String(it.id));
                    const at = Date.parse(it.at);
                    if (at < e.oldest) e.oldest = at;
                    byType.set(it.type, e);
                }
                const before = st.counts || new Map();
                // A cap seen full: the type names a row the last clean list did not, and no more rows than it did, so
                // one was pushed out to make room. Its count is the site's cap now (a site may lower it), and this
                // read proves nothing for the type.
                const prior = st.named || new Map();
                for (const [type, e] of byType) {
                    const last = prior.get(type);
                    e.full = !!last && e.stored.size <= last.size && [...e.stored].some((id) => !last.has(id));
                }
                if (d.items.length < LIMIT) {
                    for (const [type, e] of byType) {
                        if (e.full || !before.has(type) || e.keys.size >= before.get(type)) continue;
                        const gone = await store.confirmMissing(db, site.id, type, [...(kept.get(type) || [])], { since: new Date(e.oldest).toISOString(), reads: 2 });
                        removed += gone.removed;
                        pending += gone.pending;
                    }
                }
                // A type's span starts at its oldest listed row, unless a stored row from then on is neither named nor
                // waiting on a receipt: a row this read cannot prove gone (a tie at the oldest time, a type whose cap
                // may be full) may be one the site hid, so the span starts just after the newest such row.
                for (const [type, e] of byType) {
                    const unproven = await store.newestUnnamed(db, site.id, type, new Date(e.oldest).toISOString(), [...(kept.get(type) || [])]);
                    spans.set(type, new Date(unproven == null ? e.oldest : unproven + 1).toISOString());
                }
            }
            await store.setSpans(db, site.id, spans);
            const counts = new Map(st.counts || []);
            const named = new Map(st.named || []);
            if (clean) {
                for (const [type, e] of byType) {
                    counts.set(type, e.full ? e.keys.size : Math.max(counts.get(type) || 0, e.keys.size));
                    named.set(type, e.stored);
                }
            }
            return { created, removed, pending, counts, named };
        });
        // Topic alerts for every public item the list holds, new or already recorded by another collector (review round
        // on #1555): one canonical identity per address, topics already done skipped, a failed pass retried at the next
        // read. The author is the subject the site's own list states. They follow the commit, not the acknowledgement:
        // a failed ack re-reads the list, and the rows it already holds are alerted either way.
        if (notifications) {
            for (const [row, stored] of recorded) await alertRecorded(db, notifications, row, stored, { log, now: now() });
        }
        const ackToken = typeof d.ack === 'string' && ACK_TOKEN.test(d.ack) ? d.ack : null;
        if (ackToken) {
            let acked = false;
            try {
                const ar = await fetchImpl(`${rEndpoint}${PATH}/ack?ack=${encodeURIComponent(ackToken)}`, {
                    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
                    headers: { 'User-Agent': 'OpenVibe (the feed; https://openvibe.network/feed)' },
                });
                acked = Boolean(ar && ar.ok);
            } catch { acked = false; }
            if (!acked) {
                // Keep the validator cleared: the next poll re-reads the body and retries the acknowledgement. The read
                // has committed, so what it proved about the list (the per-type counts) is kept.
                state.set(site.id, { etag: null, counts: applied.counts, named: applied.named });
                if (log && log.warn) log.warn(`[Feed sources] ${site.id} feed: acknowledgement failed; re-reading next pass`);
                return { changed: true, created: applied.created, removed: applied.removed, pending: applied.pending };
            }
        }
        // A miss waiting for its second read keeps no validator: the next poll asks for the whole list again.
        state.set(site.id, { etag: applied.pending ? null : (r.headers.get('etag') || null), counts: applied.counts, named: applied.named });
        return { changed: true, created: applied.created, removed: applied.removed, pending: applied.pending };
    }

    async function run() {
        const out = { asked: 0, changed: 0, created: 0, missing: 0 };
        const due = sites.filter((s) => s && s.id && /^https:\/\//.test(String(s.url || '')));
        for (let i = 0; i < due.length; i += concurrency) {
            const results = await Promise.all(due.slice(i, i + concurrency).map((s) => readSite(s).catch((err) => {
                if (log && log.warn) log.warn(`[Feed sources] ${s.id} feed: ${err && err.message}`);
                return { failed: true };
            })));
            for (const r of results) {
                if (r.skipped) continue;
                out.asked++;
                if (r.changed) { out.changed++; out.created += r.created; }
                if (r.missing) out.missing++;
            }
        }
        return out;
    }
    return { run, PATH };
}

module.exports = { createSiteFeeds, PATH };
