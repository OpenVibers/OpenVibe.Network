'use strict';

/**
 * The feed store — pure SQL over feed_items (migrations/0080_feed.sql).
 *
 * One row per source item, keyed by (service, type, id). Re-recording the same source refreshes its
 * words, link and picture (but not a title or text the source left out: `keep`, below); provenance (when it happened,
 * who it is about) is what the first record said unless the source says `touch` (a wiki page edited again, a busy chat
 * hour still filling). Each field keeps its own clock (title_at, text_at, content_at for the rest): a write older than a
 * field's clock (an event delivered late, a stale read) leaves that field as it is, whatever order writes arrive in.
 *
 * Live is the exception: a dropped connection starts a new Live session (a new stream id) but it is
 * the same broadcast. upsertLiveItem keeps one item for the same immutable creator and title
 * within six hours and moves its time to the newest start. A stream still on air is never "the same
 * broadcast" as another one: one person with two streams live at once has two items (plan §I.10).
 *
 * Privacy is a property of the row: only 'public' or 'followers' exists here. listItems() never
 * returns a followers item to anyone but its author or a follower with no active block between
 * them (either way), and never returns a test account's item (users.is_test) or an erased
 * account's (users.deleted_at), whatever the source said.
 */
const LIVE_WINDOW_MS = 6 * 60 * 60 * 1000;
const COLUMNS = 'id, source_service, source_type, source_id, kind, title, text, url, site, site_name, actor_subject, actor_name, origin, visibility, picture_url, preview_url, media_ratio, media_length, counts, live_now, label, starts_at, occurred_at, trend, price_amount, price_currency, was_price, store_name, stat, achievements, alike_key, alike_count';

const iso = (v) => {
    if (v == null || v === '') return null;
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
};
const ms = (v) => { const t = Date.parse(String(v == null ? '' : v)); return Number.isFinite(t) ? t : NaN; };
/**
 * The price of an offer, as the feed states it: a number and an ISO code together, or nothing. Only a number, or a
 * string that is a plain decimal ('8', '8.00'), states an amount: nothing (null, undefined), a blank, a boolean, an
 * array or an object is unknown, never 0 (Number(null), Number(false), Number(' ') and Number([]) are all 0: an edit
 * that left the price out used to store $0, 12-21). A stated 0 is a genuine free offer and is kept as 0. An amount
 * without its currency, or a currency without its amount, is half a price and states nothing (review of #1600).
 */
const DECIMAL = /^\s*\d+(?:\.\d+)?\s*$/;
function statedAmount(v) {
    const n = typeof v === 'number' ? v : (typeof v === 'string' && DECIMAL.test(v) ? Number(v) : NaN);
    return Number.isFinite(n) && n >= 0 ? n : null;
}
const statedCurrency = (v) => (typeof v === 'string' && /^\s*[A-Za-z]{3}\s*$/.test(v) ? v.trim().toUpperCase() : null);
/** → { amount, currency } or null: both halves stated, or no price at all. */
function statedPrice(amount, currency) {
    const a = statedAmount(amount);
    const c = statedCurrency(currency);
    return a != null && c ? { amount: a, currency: c } : null;
}

const countsJson = (v) => {
    if (!v || typeof v !== 'object') return '{}';
    const out = {};
    for (const k of ['views', 'likes', 'comments', 'watchers', 'people']) {
        const n = Number(v[k]);
        if (Number.isSafeInteger(n) && n >= 0) out[k] = n;
    }
    return JSON.stringify(out);
};

/** → { item, created } */
/*
 * `via` (optional): the producer writing the row ('site': server/feed/site-feeds.js). A row is that producer's own only
 * while that producer alone wrote it: a new row takes it, a write by the same producer keeps it, and a write by anyone
 * else (another collector, a URL twin of another producer's row) clears it, so a producer's removals never reach a row
 * it shares. A row with no `via` belongs to nobody alone and is never removed by removeOwned.
 */
// A title that is only a file name or a bare code ("1000012166", "IMG_2041.jpg", "22845-00") says nothing on a card
// (plan §I.2, the owner 11-13). The card leads with the start of its text instead, or a plain line for its kind.
const FILE_TITLE = /^(?:(?:img|vid|pxl|dsc|dscn|screenshot|photo|video|image|mvimg|signal|wp)[-_ ]?)?[0-9][0-9_ .-]{4,}(?:\.[a-z0-9]{2,4})?$|\.(?:jpe?g|png|gif|webp|mp4|mov|heic|webm|avif)$/i;
const KIND_TITLE = { deal: 'A deal', video: 'A video', picture: 'A picture', photo: 'A picture', post: 'A post', thread: 'A new thread', clip: 'A clip' };
function readableTitle(it) {
    const title = String(it.title || '').trim();
    if (!title || !FILE_TITLE.test(title)) return it.title;
    const text = String(it.text || '').replace(/\s+/g, ' ').trim();
    if (text && !FILE_TITLE.test(text)) return text.length > 80 ? `${text.slice(0, 79).replace(/\s+\S*$/, '')}…` : text;
    if (it.kind === 'deal' && it.store_name) return `A deal at ${String(it.store_name).slice(0, 60)}`;
    return KIND_TITLE[it.kind] || 'A new post';
}

const VIA = /^[a-z][a-z0-9_-]{0,23}$/;
/** A row stays its producer's own only while that producer writes it (see upsertItem). */
const VIA_KEPT = 'via = CASE WHEN via IS NOT DISTINCT FROM ? THEN via ELSE NULL END';

/** Types whose address is the thing itself: one row each (12-11). */
const ONE_ROW_PER_URL = new Set(['post', 'story', 'page']);
/** A title that only says something was published, never what. */
const GENERIC_TITLE = /^(New post on (the |an )|News: a new story$)/i;

// When the words were true at the source (migrations/0144_feed_content_at.sql): an event's own time, or the write's
// time for a collector's read of the source as it is now. Never later than now, so a clock ahead cannot freeze a row.
const contentAt = (v) => {
    const t = ms(v);
    const nowMs = Date.now();
    return new Date(Number.isFinite(t) && t < nowMs ? t : nowMs).toISOString();
};

// One thing, one row, whichever producer writes it first (review of #1595): a Wiki page's Events topics and the Wiki search
// read both write wiki/page/<page id>. A row an earlier release wrote as wiki/post/<page id> is folded into it on the next
// write (migrations/0146_feed_wiki_one_row.sql folds the rows already there).
const LEGACY_TYPES = { 'wiki:page': ['post'] };

async function foldLegacy(db, key) {
    for (const type of LEGACY_TYPES[`${key[0]}:${key[1]}`] || []) {
        // The lock on the old row orders every writer of this page: the first moves or folds it, the next finds it gone.
        const old = await db.prepare('SELECT id, text, text_at FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? FOR UPDATE')
            .get(key[0], type, key[2]);
        if (!old) continue;
        const moved = await db.prepare(`UPDATE feed_items SET source_type = ?, updated_at = now() WHERE id = ?
            AND NOT EXISTS (SELECT 1 FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?)`).run(key[1], old.id, ...key);
        if (Number(moved.changes || 0)) continue;
        // Both rows are there: the page's row keeps its words and takes the old row's where it has none.
        if (old.text) {
            await db.prepare(`UPDATE feed_items SET text = ?, text_at = ? WHERE source_service = ? AND source_type = ? AND source_id = ?
                AND COALESCE(text, '') = ''`).run(old.text, old.text_at || null, ...key);
        }
        await db.prepare('DELETE FROM feed_items WHERE id = ?').run(old.id);
    }
}

/**
 * True when the row names an erased account: nothing about them is stored again (a Live poll that read the stream list
 * before the erasure, Live's own rows not yet erased). FOR KEY SHARE waits for an erasure that holds the users row
 * (it locks FOR UPDATE), and holds the erasure off until this write commits, so the erasure's delete sees the row.
 */
async function erasedActor(db, subject) {
    if (!subject) return false;
    const u = await db.prepare('SELECT deleted_at FROM users WHERE subject_id = ? FOR KEY SHARE').get(String(subject));
    return Boolean(u && u.deleted_at);
}

async function upsertItem(db, it) {
    it = { ...it, title: readableTitle(it) };
    let at = iso(it.occurred_at) || new Date().toISOString();
    const key = [it.source_service, it.source_type, String(it.source_id)];
    const via = VIA.test(String(it.via || '')) ? String(it.via) : null;
    const todayEvent = it.source_service === 'today' && String(it.source_type) === 'event';
    const find = db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?`);
    return await db.tx(async () => {
        if (await erasedActor(db, it.actor_subject)) return { item: null, created: false, skipped: true };
        await foldLegacy(db, key);
        const had = await find.get(...key);
        // `keep` (plan W3-FEED-02): the fields an update left out. A stored title or text stays rather than becoming a
        // stand-in ("A deal") or nothing; a field the source sent empty is a real change; a new row takes the fallback.
        const keep = new Set(Array.isArray(it.keep) ? it.keep : []);
        const keepTitle = keep.has('title');
        const keepText = keep.has('text');
        const sourceAt = contentAt(it.content_at);
        // A removed Today card keeps one original feed position (id and occurrence time) across site-first and
        // legacy-first readers, including equal timestamps and feed cursors: any later upsert restores that row.
        const position = todayEvent && !had
            ? await db.prepare('SELECT feed_id, occurred_at FROM feed_today_tombstones WHERE source_id = ?').get(String(it.source_id))
            : null;
        if (position && iso(position.occurred_at)) at = iso(position.occurred_at);
        const incomingOrigin = it.origin || 'user';
        // A later read that only knows a system/default author never downgrades an existing user/ai attribution.
        const origin = had && incomingOrigin === 'system' && had.origin && had.origin !== 'system' ? had.origin : incomingOrigin;
        const values = [
            String(it.kind), String(it.title || '').slice(0, 300), it.text == null ? null : String(it.text).slice(0, 300),
            String(it.url), String(it.site || it.source_service).slice(0, 40), String(it.site_name || it.site || it.source_service).slice(0, 40),
            it.actor_subject || null, it.actor_name ? String(it.actor_name).slice(0, 80) : null, origin,
            it.visibility === 'followers' ? 'followers' : 'public',
            it.picture_url || null, it.preview_url || null,
            Number.isFinite(Number(it.media_ratio)) && Number(it.media_ratio) > 0 ? Number(it.media_ratio) : null,
            Number.isFinite(Number(it.media_length)) && Number(it.media_length) >= 0 ? Math.round(Number(it.media_length)) : null,
            countsJson(it.counts), it.live_now === true, it.trend && typeof it.trend === 'object' ? JSON.stringify(it.trend) : null, it.label || null, iso(it.starts_at), at,
        ];
        // What a deal costs (feed.item@1 1.1.0): the price now, the price before, and the shop.
        // A fact the source stops stating is kept, never erased by a later read.
        // A price is its amount and currency together; the price before is only meaningful beside a price, in that
        // price's currency. A price before belongs to the price it was stated beside: a new price (another amount or another currency) that does not state its own drops the stored one, which
        // compared with a price no longer asked ("$25, was $23"); the same price restated without it keeps it.
        const price = statedPrice(it.price_amount, it.price_currency);
        const was = price ? statedAmount(it.was_price) : null;
        const storeName = it.store_name ? String(it.store_name).slice(0, 60) : null;
        // Each field by its own clock (review of #1595): the title by title_at, the text by text_at, everything else by
        // content_at (migrations/0145_feed_field_clocks.sql). A write older than a field's clock leaves that field as it is
        // and still sets the fields it is newer for, so the order writes arrive in never decides the card: a newer update
        // that left the text out does not shut out an older one that cleared it. A field a write left out (`keep`) moves
        // neither the field nor its clock. The row is locked and read in the write itself, so of two overlapping writers
        // each field ends with the newer one's, whichever commits last.
        const update = async (k, { twin = false } = {}) => {
            const row = await db.prepare(`SELECT title, text, origin, (content_at IS NULL OR content_at <= ?) AS fresh,
                    (title_at IS NULL OR title_at <= ?) AS title_fresh, (text_at IS NULL OR text_at <= ?) AS text_fresh
                FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? FOR UPDATE`).get(sourceAt, sourceAt, sourceAt, ...k);
            if (!row) return { item: await find.get(...k), created: false };
            const sets = [];
            const args = [];
            const set = (sql, ...a) => { sets.push(sql); args.push(...a); };
            if (keepTitle) {
                // Left out: a row with no title at all still takes the fallback, without claiming a time for it.
                if (!String(row.title || '')) set('title = ?', values[1]);
            } else if (row.title_fresh && !(twin && GENERIC_TITLE.test(values[1]) && row.title && !GENERIC_TITLE.test(row.title))) {
                // On a same-address row a stand-in ("New post on the … blog") never replaces the post's own title.
                set('title = ?, title_at = ?', values[1], sourceAt);
            }
            if (keepText) {
                if (row.text == null) set('text = ?', values[2]);
            } else if (row.text_fresh) {
                set('text = ?, text_at = ?', values[2], sourceAt);
            }
            if (row.fresh) {
                if (twin) set('picture_url = COALESCE(?, picture_url)', values[10]);
                else {
                    set(`kind = ?, url = ?, site = ?, site_name = ?,
                        actor_subject = COALESCE(actor_subject, ?), actor_name = COALESCE(actor_name, ?), origin = ?, visibility = ?,
                        picture_url = ?, preview_url = ?, media_ratio = ?, media_length = ?, counts = ?, live_now = ?, trend = ?, label = ?, starts_at = COALESCE(?, starts_at),
                        price_amount = CASE WHEN ? THEN ? ELSE price_amount END, price_currency = CASE WHEN ? THEN ? ELSE price_currency END,
                        was_price = CASE WHEN ? THEN ? WHEN ? AND (price_currency IS DISTINCT FROM ? OR price_amount IS DISTINCT FROM ?::double precision) THEN NULL ELSE was_price END,
                        store_name = COALESCE(?, store_name)`,
                    values[0], ...values.slice(3, 8),
                    row.origin && incomingOrigin === 'system' && row.origin !== 'system' ? row.origin : values[8],
                    ...values.slice(9, 19),
                    !!price, price ? price.amount : null, !!price, price ? price.currency : null,
                    was != null, was, !!price, price ? price.currency : null, price ? price.amount : null, storeName);
                    if (it.touch === true) set('occurred_at = ?', at);
                }
                set('content_at = ?', sourceAt);
            }
            // Any write, older or newer, is a write: a row stays its producer's own only while that producer alone writes
            // it (VIA_KEPT), and a page the sweep found gone once is not gone while it is still being written (gone_at).
            set(VIA_KEPT, via);
            set('gone_at = NULL');
            if (sets.length) {
                await db.prepare(`UPDATE feed_items SET ${sets.join(', ')}, updated_at = now() WHERE source_service = ? AND source_type = ? AND source_id = ?`)
                    .run(...args, ...k);
            }
            if (!row.fresh && !twin) {
                // Older than the rest of the row: only a person the row does not name yet may be filled in.
                await db.prepare(`UPDATE feed_items SET actor_subject = COALESCE(actor_subject, ?), actor_name = COALESCE(actor_name, ?)
                    WHERE source_service = ? AND source_type = ? AND source_id = ?`).run(values[6], values[7], ...k);
            }
            return { item: await find.get(...k), created: false };
        };
        // One row per page (12-11, the owner: "no need for this duplicate"): a blog post came twice, from its publish event
        // (keyed by the post's id) and from the public-content read (keyed by its address). A post, story or page whose
        // address is already a row of the same source and type updates that row, keeping the better title and words.
        if (!had && ONE_ROW_PER_URL.has(String(it.source_type)) && it.url) {
            const twin = await db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND url = ? LIMIT 1`)
                .get(it.source_service, it.source_type, String(it.url));
            if (twin) {
                // The producer's own id wins over an address: a row the read keyed by its URL takes the id the producer's
                // events name it by, so a later edit or withdrawal (a Blog tombstone carries no URL) finds it. Who the row
                // is does not depend on whose words are newer.
                let id = twin.source_id;
                if (String(twin.source_id) === String(twin.url) && key[2] !== String(it.url)) {
                    const moved = await db.prepare(`UPDATE feed_items SET source_id = ?, updated_at = now()
                        WHERE source_service = ? AND source_type = ? AND source_id = ?`).run(key[2], twin.source_service, twin.source_type, twin.source_id);
                    if (Number(moved.changes || 0)) id = key[2];
                }
                // The better title and the words unless this write left them out, each by its own clock; the picture when
                // this write has one.
                return await update([twin.source_service, twin.source_type, id], { twin: true });
            }
        }
        // A Today card that comes back takes its saved position receipt's place; any write of it clears the receipt.
        const settled = async (r) => {
            if (todayEvent) await db.prepare('DELETE FROM feed_today_tombstones WHERE source_id = ?').run(String(it.source_id));
            return r;
        };
        if (had) return await settled(await update(key));
        // Two writers may both find no row: the second one's insert becomes an update of the first one's row.
        const restoreId = position && Number.isSafeInteger(Number(position.feed_id)) && Number(position.feed_id) > 0 ? Number(position.feed_id) : null;
        const ins = await db.prepare(`INSERT INTO feed_items (${restoreId != null ? 'id, ' : ''}source_service, source_type, source_id, kind, title, text, url, site, site_name,
                actor_subject, actor_name, origin, visibility, picture_url, preview_url, media_ratio, media_length, counts, live_now, trend, label, starts_at, occurred_at,
                price_amount, price_currency, was_price, store_name, via, content_at, title_at, text_at)
                ${restoreId != null ? 'OVERRIDING SYSTEM VALUE ' : ''}VALUES (${restoreId != null ? '?, ' : ''}?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT (source_service, source_type, source_id) DO NOTHING`)
            .run(...(restoreId != null ? [restoreId] : []), ...key, ...values, price ? price.amount : null, price ? price.currency : null, was, storeName, via, sourceAt, keepTitle ? null : sourceAt, keepText ? null : sourceAt);
        if (!Number(ins.changes || 0)) return await settled(await update(key));
        await settled();
        return { item: await find.get(...key), created: true };
    });
}

const VIDEO_SERVICE = 'media-hub';
const VIDEO_TYPE = 'video';

/**
 * Serialize every write that decides a MediaHub video card (site item/restored, withdrawal, publish event) on the
 * per-video feed_video_state row. Creating the state row on first touch makes the FOR UPDATE lock available before a
 * card exists; callers run inside transactions and hold the lock until their feed_items write commits.
 */
async function lockVideoState(db, id) {
    const sourceId = String(id);
    const inserted = await db.prepare(`INSERT INTO feed_video_state (source_id) VALUES (?)
        ON CONFLICT (source_id) DO NOTHING RETURNING source_id`).get(sourceId);
    const state = await db.prepare('SELECT source_id, withdrawn, site_metadata FROM feed_video_state WHERE source_id = ? FOR UPDATE').get(sourceId);
    return { state, created: Boolean(inserted) };
}

/** A mediahub.video.published event: it creates a missing card, but never overrides a current site card's metadata,
 *  never resurrects a withdrawn card, and updates only an existing event-sourced card. → { item, created, skipped } */
async function applyVideoEvent(db, it) {
    if (!it || it.source_service !== VIDEO_SERVICE || it.source_type !== VIDEO_TYPE) return await upsertItem(db, it);
    const id = String(it.source_id);
    return await db.tx(async () => {
        const { state, created } = await lockVideoState(db, id);
        if (state && state.withdrawn) return { item: null, created: false, skipped: true };
        const had = await db.prepare('SELECT 1 AS present FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?')
            .get(VIDEO_SERVICE, VIDEO_TYPE, id);
        if (had && (created || (state && state.site_metadata))) {
            // An existing row with no prior state predates this ledger and is treated like a site-sourced row.
            if (created) await db.prepare('UPDATE feed_video_state SET site_metadata = true, updated_at = now() WHERE source_id = ?').run(id);
            const item = await db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?`)
                .get(VIDEO_SERVICE, VIDEO_TYPE, id);
            return { item, created: false, skipped: true };
        }
        const res = await upsertItem(db, it);
        await db.prepare('UPDATE feed_video_state SET site_metadata = false, updated_at = now() WHERE source_id = ?').run(id);
        return res;
    });
}

/** A media-hub site-feed item or restored entry: authoritative current metadata; clears withdrawal as a valid
 *  restoration and marks the card as site-sourced under the same per-video lock. */
async function applyVideoSiteItem(db, it, { touch = false } = {}) {
    const row = touch ? { ...it, touch: true } : it;
    if (!it || it.source_service !== VIDEO_SERVICE || it.source_type !== VIDEO_TYPE) return await upsertItem(db, row);
    const id = String(it.source_id);
    return await db.tx(async () => {
        await lockVideoState(db, id);
        await db.prepare('UPDATE feed_video_state SET withdrawn = false, site_metadata = true, updated_at = now() WHERE source_id = ?').run(id);
        return await upsertItem(db, row);
    });
}

/** Explicit site-feed withdrawal: remove the card and record the decision in the same per-video lock/transaction. */
async function withdrawVideoItem(db, id) {
    const sourceId = String(id);
    return await db.tx(async () => {
        await lockVideoState(db, sourceId);
        await db.prepare('UPDATE feed_video_state SET withdrawn = true, site_metadata = false, updated_at = now() WHERE source_id = ?').run(sourceId);
        return await removeItem(db, VIDEO_SERVICE, VIDEO_TYPE, sourceId);
    });
}

/** A live.stream.started item: one row per broadcast, not per reconnect. → { item, created } */
async function upsertLiveItem(db, it, { onAir = null } = {}) {
    const key = [it.source_service, it.source_type, String(it.source_id)];
    const find = db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?`);
    return await db.tx(async () => {
        if (await erasedActor(db, it.actor_subject)) return { item: null, created: false, skipped: true };
        const had = await find.get(...key);
        if (had) return { item: had, created: false };
        const at = ms(it.occurred_at);
        const actor = it.actor_subject || null;
        if (Number.isFinite(at) && actor) {
            // A matching channel URL can be a different person after reassignment.
            const candidates = await db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE source_service = 'live' AND source_type = 'stream'
                    AND title = ? AND actor_subject = ? AND occurred_at BETWEEN ? AND ?
                    ORDER BY occurred_at DESC, id DESC LIMIT 32`).all(it.title, actor, new Date(at - LIVE_WINDOW_MS).toISOString(), new Date(at).toISOString());
            let prior = null; let priorAt = -Infinity;
            for (const c of candidates) {
                // Another stream that is live right now is a second broadcast, not the one this reconnected.
                if (onAir && onAir.has(String(c.source_id)) && String(c.source_id) !== String(it.source_id)) continue;
                const t = ms(c.occurred_at);
                if (Number.isFinite(t) && t <= at && at - t <= LIVE_WINDOW_MS && t > priorAt) { prior = c; priorAt = t; }
            }
            if (prior) {
                if (at > priorAt) await db.prepare('UPDATE feed_items SET occurred_at = ?, updated_at = now() WHERE id = ?').run(iso(it.occurred_at), prior.id);
                return { item: await db.prepare(`SELECT ${COLUMNS} FROM feed_items WHERE id = ?`).get(prior.id), created: false };
            }
        }
        return await upsertItem(db, it);
    });
}

/**
 * A withdrawal that sticks (migrations/0147_feed_withdrawals.sql). Wiki's search read cannot see Wiki's listing gate, so
 * a page the gate holds back, or one deleted after a read fetched it, would come back on the next read. Every writer of
 * one such card takes the same per-card lock (the ledger row, created on first touch) before it writes, so a read and a
 * withdrawal at once end withdrawn whichever commits last.
 *
 * The producer's events decide by their own time, whatever order they arrive in (TIMED: a Wiki page, a Blog post): a
 * public event older than the withdrawal does not bring the card back, and a withdrawal older than the newest public
 * event (listed_at) does not take it out. Only Wiki's read is held back by a withdrawal (STICKY): Blog's own reads list
 * only what Blog lists.
 */
const TIMED = new Set(['wiki:page', 'blog:post']);
const STICKY = new Set(['wiki:page']);
const timed = (service, type) => TIMED.has(`${service}:${type}`);
const sticky = (service, type) => STICKY.has(`${service}:${type}`);

async function lockWithdrawal(db, service, type, id) {
    await db.prepare(`INSERT INTO feed_withdrawals (source_service, source_type, source_id) VALUES (?, ?, ?)
        ON CONFLICT (source_service, source_type, source_id) DO NOTHING`).run(service, type, String(id));
    return await db.prepare(`SELECT withdrawn, withdrawn_at, listed_at FROM feed_withdrawals WHERE source_service = ? AND source_type = ? AND source_id = ?
        FOR UPDATE`).get(service, type, String(id));
}

/**
 * The producer took it out (an internal or tombstone event at `at`): remove the card (and its rows at `url`, and a row an
 * earlier release wrote under a legacy type) and remember it, unless the producer has listed it again since. → rows removed
 */
async function withdrawItem(db, service, type, id, at, { url = null } = {}) {
    const remove = async () => {
        let n = url ? await removeByUrl(db, service, type, url) : 0;
        n += await removeItem(db, service, type, id);
        for (const legacy of LEGACY_TYPES[`${service}:${type}`] || []) n += await removeItem(db, service, legacy, id);
        return n;
    };
    if (!timed(service, type)) return await remove();
    return await db.tx(async () => {
        const state = await lockWithdrawal(db, service, type, id);
        const when = contentAt(at);
        // Older than the producer's newest public event for it (a late or replayed withdrawal): that event stands.
        if (state.listed_at && ms(state.listed_at) > ms(when)) return 0;
        // A replayed or late withdrawal never moves the mark back in time.
        if (!state.withdrawn_at || ms(state.withdrawn_at) < ms(when)) {
            await db.prepare(`UPDATE feed_withdrawals SET withdrawn = true, withdrawn_at = ?, updated_at = now()
                WHERE source_service = ? AND source_type = ? AND source_id = ?`).run(when, service, type, String(id));
        } else {
            await db.prepare(`UPDATE feed_withdrawals SET withdrawn = true, updated_at = now()
                WHERE source_service = ? AND source_type = ? AND source_id = ?`).run(service, type, String(id));
        }
        return await remove();
    });
}

/**
 * The producer lists it (a public event, `it.content_at` its time): a newer one than the withdrawal clears it, writes
 * the card and is remembered (listed_at); an older one changes nothing. → upsertItem's result, or
 * { item: null, created: false, skipped: true }
 */
async function relistItem(db, it) {
    if (!timed(it.source_service, it.source_type)) return await upsertItem(db, it);
    return await db.tx(async () => {
        const state = await lockWithdrawal(db, it.source_service, it.source_type, it.source_id);
        const when = contentAt(it.content_at);
        if (state.withdrawn && state.withdrawn_at && ms(when) <= ms(state.withdrawn_at)) return { item: null, created: false, skipped: true };
        await db.prepare(`UPDATE feed_withdrawals SET withdrawn = false,
                listed_at = CASE WHEN listed_at IS NULL OR listed_at < ? THEN ? ELSE listed_at END, updated_at = now()
            WHERE source_service = ? AND source_type = ? AND source_id = ?`).run(when, when, it.source_service, it.source_type, String(it.source_id));
        return await upsertItem(db, it);
    });
}

/** A read that cannot see the producer's listing decision: it refreshes a card, but never brings a withdrawn one back. */
async function upsertUnlessWithdrawn(db, it) {
    if (!sticky(it.source_service, it.source_type)) return await upsertItem(db, it);
    return await db.tx(async () => {
        const state = await lockWithdrawal(db, it.source_service, it.source_type, it.source_id);
        if (state.withdrawn) return { item: null, created: false, skipped: true };
        return await upsertItem(db, it);
    });
}

/** Remove one source's rows of a type at an address (a withdrawal that names the page, not the id a read keyed it by). */
async function removeByUrl(db, service, type, url) {
    const r = await db.prepare('DELETE FROM feed_items WHERE source_service = ? AND source_type = ? AND url = ?').run(service, type, String(url));
    return Number(r.changes || 0);
}

async function removeItem(db, service, type, id) {
    const sid = String(id);
    if (service === 'today' && type === 'event') {
        // Every Today withdrawal reaching this generic path (site-feeds, the old reader, a hidden/out-of-window
        // reconciliation) is reversible: it leaves a position receipt so a later public event returns at the same
        // spot, including when its original timestamp ties another card. Today's public feed withdraws by
        // { type, id } only, so nothing a feed response says can erase a saved position here; the one exception
        // is Network's own record that the card's owner account was erased. A removal Today verified to Network's
        // service token goes through purgeTodayEvent instead.
        return await db.tx(async () => {
            const row = await db.prepare(`SELECT f.id, f.occurred_at,
                    CASE WHEN u.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS owner_erased
                FROM feed_items f
                LEFT JOIN users u ON u.subject_id = f.actor_subject
                WHERE f.source_service = 'today' AND f.source_type = 'event' AND f.source_id = ?`).get(sid);
            const erased = Boolean(row && Number(row.owner_erased) === 1);
            const r = await db.prepare('DELETE FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?').run(service, type, sid);
            if (erased) {
                await db.prepare('DELETE FROM feed_today_tombstones WHERE source_id = ?').run(sid);
            } else if (row) {
                await db.prepare(`INSERT INTO feed_today_tombstones (source_id, feed_id, occurred_at, removed_at) VALUES (?, ?, ?, now())
                    ON CONFLICT (source_id) DO UPDATE SET removed_at = now()`).run(sid, row.id, row.occurred_at);
            }
            return Number(r.changes || 0);
        });
    }
    const r = await db.prepare('DELETE FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ?').run(service, type, sid);
    return Number(r.changes || 0);
}

/**
 * Remove one row only while it is still the given producer's own (feed_items.via) and, when `unchanged` is given, still
 * the row that was looked at: the same address and the same updated_at (text, so no precision is lost). A row another
 * producer wrote meanwhile, or that its own producer rewrote (listed again, edited), stays. A Today event follows
 * removeItem's rule: its removal is reversible and leaves the card's position receipt (feed_today_tombstones), unless
 * Network recorded that the card's owner account was erased; only purgeTodayEvent erases a receipt otherwise. → 0 or 1
 */
async function removeOwned(db, id, via, { unchanged = null } = {}) {
    if (!VIA.test(String(via || ''))) return 0;
    const match = unchanged ? 'f.id = ? AND f.via = ? AND f.url = ? AND f.updated_at::text = ?' : 'f.id = ? AND f.via = ?';
    const args = unchanged ? [id, String(via), String(unchanged.url), String(unchanged.stamp)] : [id, String(via)];
    return await db.tx(async () => {
        const row = await db.prepare(`SELECT f.id, f.source_service, f.source_type, f.source_id, f.occurred_at,
                CASE WHEN u.deleted_at IS NOT NULL THEN 1 ELSE 0 END AS owner_erased
            FROM feed_items f LEFT JOIN users u ON u.subject_id = f.actor_subject WHERE ${match}`).get(...args);
        if (!row) return 0;
        const r = await db.prepare('DELETE FROM feed_items WHERE id = ?').run(row.id);
        const removed = Number(r.changes || 0);
        if (removed && row.source_service === 'today' && String(row.source_type) === 'event') {
            const sid = String(row.source_id);
            if (Number(row.owner_erased) === 1) await db.prepare('DELETE FROM feed_today_tombstones WHERE source_id = ?').run(sid);
            else await db.prepare(`INSERT INTO feed_today_tombstones (source_id, feed_id, occurred_at, removed_at) VALUES (?, ?, ?, now())
                    ON CONFLICT (source_id) DO UPDATE SET removed_at = now()`).run(sid, row.id, row.occurred_at);
        }
        return removed;
    });
}

/**
 * A Today event removal Today verified (cancelled, or deleted after it was publicly served), read with Network's
 * own today.feed.reconcile service token: the active card and any saved position receipt both go. Only the
 * authenticated feed_status reconciliation in sources.js may call this; feed responses never reach it.
 */
async function purgeTodayEvent(db, id) {
    const sid = String(id);
    return await db.tx(async () => {
        const r = await db.prepare("DELETE FROM feed_items WHERE source_service = 'today' AND source_type = 'event' AND source_id = ?").run(sid);
        await db.prepare('DELETE FROM feed_today_tombstones WHERE source_id = ?').run(sid);
        return Number(r.changes || 0);
    });
}

/** Remove every item a source no longer lists (a gallery page, a recordings feed): the kept ids survive. */
async function removeMissing(db, service, type, keepIds, { since = null } = {}) {
    const keep = new Set([...keepIds].map(String));
    // `since`: only items newer than it (a source read the newest part of its list; older ones were not asked about).
    const rows = since
        ? await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? AND source_type = ? AND occurred_at > ?').all(service, type, since)
        : await db.prepare('SELECT source_id FROM feed_items WHERE source_service = ? AND source_type = ?').all(service, type);
    let removed = 0;
    for (const row of rows) if (!keep.has(String(row.source_id))) removed += await removeItem(db, service, type, row.source_id);
    return removed;
}

/**
 * Remove what a site's list stopped naming only after `reads` reads in a row missed it (plan card 31, SRC-01: one bad
 * read, a cut or half-written page, must not remove a row). The first miss leaves a receipt in feed_item_misses, in
 * the read's own transaction, so a read that rolls back leaves none and a restart forgets none. A row the list names
 * again loses its receipt; the next miss removes the row, and its receipt with it. `since` is removeMissing's: only
 * rows newer than it were asked about. → { removed, pending } (pending: rows that have a receipt and are still here)
 */
async function confirmMissing(db, service, type, keepIds, { since = null, reads = 2 } = {}) {
    const keep = new Set([...keepIds].map(String));
    const need = Math.max(1, Math.floor(Number(reads)) || 1);
    const held = await db.prepare(`SELECT m.item_id, i.source_id FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
        WHERE i.source_service = ? AND i.source_type = ?`).all(service, type);
    for (const h of held) if (keep.has(String(h.source_id))) await db.prepare('DELETE FROM feed_item_misses WHERE item_id = ?').run(h.item_id);
    const rows = since
        ? await db.prepare('SELECT id, source_id FROM feed_items WHERE source_service = ? AND source_type = ? AND occurred_at > ?').all(service, type, since)
        : await db.prepare('SELECT id, source_id FROM feed_items WHERE source_service = ? AND source_type = ?').all(service, type);
    let removed = 0;
    let pending = 0;
    for (const row of rows) {
        if (keep.has(String(row.source_id))) continue;
        const miss = await db.prepare(`INSERT INTO feed_item_misses (item_id) VALUES (?)
            ON CONFLICT (item_id) DO UPDATE SET misses = feed_item_misses.misses + 1, last_missed_at = now() RETURNING misses`).get(row.id);
        if (Number(miss && miss.misses) >= need) removed += await removeItem(db, service, type, row.source_id);
        else pending++;
    }
    return { removed, pending };
}

/**
 * A whole list's silence, believed only twice (SRC-01, review of #1600): every row `via` alone stored for `service` that
 * the list does not name (`keepKeys`: ['type:id', …], the rows its items became) gets a miss receipt; the second whole
 * read in a row that misses it too removes it (removeOwned, so a row another producer wrote meanwhile stays). Every other
 * receipt of the service breaks its chain: a named row was seen, and another producer's row was not asked about.
 * `skip(row)` leaves a row to another rule (MediaHub's videos). `except`: types whose receipts another reader counts (a
 * list of types, or '*' for all of them, as clearMisses), kept. In the read's transaction. → { removed, pending, types }:
 * `types` are the source types of the rows it answered for, which the read's spans cover for `via` alone (setSpans).
 */
async function confirmOwnedMissing(db, service, via, keepKeys, { reads = 2, skip = () => false, except = null } = {}) {
    if (!VIA.test(String(via || ''))) return { removed: 0, pending: 0, types: [] };
    const keep = new Set([...keepKeys].map(String));
    const need = Math.max(1, Math.floor(Number(reads)) || 1);
    const own = await db.prepare('SELECT id, source_type, source_id FROM feed_items WHERE source_service = ? AND via = ?').all(service, String(via));
    const answered = own.filter((x) => !skip(x));
    const missing = answered.filter((x) => !keep.has(`${x.source_type}:${x.source_id}`));
    const missed = new Set(missing.map((x) => String(x.id)));
    const counted = except === '*' ? null : new Set(Array.isArray(except) ? except.map(String) : []);
    const held = await db.prepare(`SELECT m.item_id, i.source_type FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id WHERE i.source_service = ?`).all(service);
    for (const h of held) {
        if (missed.has(String(h.item_id)) || !counted || counted.has(String(h.source_type))) continue;
        await db.prepare('DELETE FROM feed_item_misses WHERE item_id = ?').run(h.item_id);
    }
    let removed = 0;
    let pending = 0;
    for (const x of missing) {
        const miss = await db.prepare(`INSERT INTO feed_item_misses (item_id) VALUES (?)
            ON CONFLICT (item_id) DO UPDATE SET misses = feed_item_misses.misses + 1, last_missed_at = now() RETURNING misses`).get(x.id);
        if (Number(miss && miss.misses) >= need) removed += await removeOwned(db, x.id, via);
        else pending++;
    }
    return { removed, pending, types: [...new Set(answered.map((x) => String(x.source_type)))] };
}

/**
 * The newest stored row of a site's type, from `from` on, that a read neither named (`keepIds`, stored source ids) nor
 * holds a miss receipt for: a row the read cannot prove gone, so its span must not cover it (site-feeds). → ms or null
 */
async function newestUnnamed(db, service, type, from, keepIds = []) {
    const keep = new Set([...keepIds].map(String));
    const rows = await db.prepare(`SELECT i.source_id, i.occurred_at FROM feed_items i
        WHERE i.source_service = ? AND i.source_type = ? AND i.occurred_at >= ?
        AND NOT EXISTS (SELECT 1 FROM feed_item_misses m WHERE m.item_id = i.id)`).all(service, type, from);
    let newest = null;
    for (const row of rows) {
        if (keep.has(String(row.source_id))) continue;
        const at = new Date(row.occurred_at).getTime();
        if (Number.isFinite(at) && (newest == null || at > newest)) newest = at;
    }
    return newest;
}

/**
 * What a site's latest whole read answers for (feed_source_spans, read by listItems' `reach`): spans is a Map of
 * source_type → covered_since (an ISO time, or null for a type the site withdraws explicitly). The site's other spans
 * are dropped, so a type it stopped listing, or a read that answers for nothing (an empty Map), covers nothing.
 * A span may also be → { since, via }: it answers only for the rows `via` alone stored (a validated whole list,
 * confirmOwnedMissing: it removes no other row, so it vouches for no other).
 */
async function setSpans(db, service, spans = new Map()) {
    await db.prepare('DELETE FROM feed_source_spans WHERE source_service = ?').run(service);
    for (const [type, span] of spans) {
        const { since = null, via = null } = span && typeof span === 'object' && !(span instanceof Date) ? span : { since: span };
        await db.prepare(`INSERT INTO feed_source_spans (source_service, source_type, covered_since, via, updated_at) VALUES (?, ?, ?, ?, now())
            ON CONFLICT (source_service, source_type) DO UPDATE SET covered_since = excluded.covered_since, via = excluded.via, updated_at = now()`)
            .run(service, String(type), since == null ? null : iso(since), VIA.test(String(via || '')) ? String(via) : null);
    }
}

/**
 * Forget a service's miss receipts: those of the rows a read named (`keys`: ['type:id', …]), or every one of them when
 * `keys` is null (a read that owns its removals, or one that cannot be believed, breaks every chain of misses).
 * `except`: types whose receipts another reader counts (a list of types, or '*' for all of them), kept. → count
 */
async function clearMisses(db, service, keys = null, { except = null } = {}) {
    if (except === '*') return 0;
    const skip = new Set(Array.isArray(except) ? except.map(String) : []);
    const held = await db.prepare(`SELECT m.item_id, i.source_type, i.source_id FROM feed_item_misses m JOIN feed_items i ON i.id = m.item_id
        WHERE i.source_service = ?`).all(service);
    const want = keys ? new Set([...keys].map(String)) : null;
    let cleared = 0;
    for (const h of held) {
        if (want && !want.has(`${h.source_type}:${h.source_id}`)) continue;
        if (skip.has(String(h.source_type))) continue;
        const r = await db.prepare('DELETE FROM feed_item_misses WHERE item_id = ?').run(h.item_id);
        cleared += Number(r.changes || 0);
    }
    return cleared;
}

/** What a person follows: their active targets (the channel targets Network's follow graph keeps). */
async function followedSubjects(db, subject) {
    if (!subject) return [];
    const rows = await db.prepare("SELECT target_id FROM user_follows WHERE follower_subject = ? AND active = 1 AND target_type = 'channel'").all(subject);
    return [...new Set(rows.map((r) => String(r.target_id)).filter((x) => /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(x)))];
}

/**
 * What the person opens: the services in their recent cross-site history (server/history/routes.js),
 * most used first. A small affinity boost, never a filter.
 */
async function affinityServices(db, userId) {
    if (!userId) return new Map();
    const rows = await db.prepare('SELECT service, COUNT(*) AS n FROM user_history WHERE user_id = ? AND service IS NOT NULL GROUP BY service ORDER BY n DESC LIMIT 12').all(userId);
    return new Map(rows.map((r) => [String(r.service), Number(r.n) || 0]));
}

/**
 * Newest first, keyset-paginated by (occurred_at, id). Filters:
 *   opts.kind, opts.site, opts.q        the chips and the search
 *   opts.followed, opts.following       the person's follow graph
 *   opts.before                         [at, id] of the last row already read
 *   opts.viewerSubject                  the signed-in reader (their own followers items)
 *   opts.since                          only this recent (the collectors read the last 7 days)
 *   opts.reach                          and, older than `since` back to this, the rows a site's latest read still
 *                                       answers for (feed_source_spans; the review of #1684)
 *   opts.foldAlike, opts.alikeShown     pastes alike behind the newest of their key (alikeFold below)
 * → { rows, hasMore }
 */
// What a source posts with no person behind it, in runs (a Deals poll, a News or Today import, the Work board). The
// general feed reads them apart from people's things (2026-11-20, production: 11,389 of 11,500 public rows in three days
// were Deals rows, and the newest stream sat 3,600 rows down, under every page a reader could reach).
const RUN_KINDS = ['deal', 'news', 'event', 'work'];

// A Community thread about one item (/forum/pastes|clips|videos/item-<id>: a paste's, clip's or video's discussion) is that
// item's comments, not a card of its own (11-20: the paste "Current read, it's so thin…" showed again as its thread
// "1000012166", the camera file name it was first saved under, and "Re: 1000012166"; the two never met on one page, so
// the page fold could not join them). The item has its own card.
const ITEM_DISCUSSION_RE = '/forum/(pastes|clips|videos)/item-[0-9]+(#.*)?$';
const isItemDiscussionUrl = (url) => new RegExp(ITEM_DISCUSSION_RE).test(String(url || ''));

// Pastes alike (Community #819, migrations/0175_feed_alike.sql). A row with a mark stands behind the newest row of its key
// that the same read may show: it is left out, never deleted, so its own page, the feed with ?all=1 and its counts stay.
// The rule reads the rows, not the page, so a key folds the same way on every page; a page below a cursor folds only
// behind a newer row below that cursor, or behind a key an earlier page showed (`alikeShown`, carried in the cursor):
// when a newer one came in above the pages already read, the newest below still shows once, and a key never shows twice.
// The viewer's own rows and those of people they follow neither fold nor hide another.
function alikeFold({ viewerSubject, followed, before, alikeShown, scope }) {
    const mine = viewerSubject ? [viewerSubject, ...followed] : [];
    const exempt = (a) => (mine.length ? `(${a}.actor_subject IS NOT NULL AND ${a}.actor_subject IN (${mine.map(() => '?').join(', ')}))` : 'FALSE');
    const shown = (alikeShown || []).filter((k) => typeof k === 'string').slice(0, ALIKE_SHOWN_MAX);
    const args = [...mine, ...shown, ...mine, ...scope.args];
    let sql = `NOT (i.alike_key IS NOT NULL AND NOT ${exempt('i')} AND (${shown.length ? `i.alike_key IN (${shown.map(() => '?').join(', ')}) OR ` : ''}EXISTS (
        SELECT 1 FROM feed_items j WHERE j.alike_key = i.alike_key AND j.id <> i.id
          AND (j.occurred_at > i.occurred_at OR (j.occurred_at = i.occurred_at AND j.id > i.id))
          AND j.visibility = 'public' AND NOT ${exempt('j')}${scope.sql.map((c) => ` AND ${c}`).join('')}
          AND (j.actor_subject IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id = j.actor_subject
              AND (u.deleted_at IS NOT NULL OR COALESCE(u.is_test, 0) = 1)))`;
    if (before) { sql += ' AND (j.occurred_at < ? OR (j.occurred_at = ? AND j.id < ?))'; args.push(before[0], before[0], Number(before[1])); }
    return { sql: `${sql})))`, args };
}
const ALIKE_SHOWN_MAX = 16;
/** Of `keys`, the ones with a row below [at, id] (a cursor carries only those), in the order given, the last 16. */
async function alikeKeysBelow(db, keys, [at, id]) {
    const list = [...new Set((keys || []).filter((k) => typeof k === 'string'))].slice(-64);
    if (!list.length) return [];
    const rows = await db.prepare(`SELECT DISTINCT alike_key FROM feed_items WHERE alike_key IN (${list.map(() => '?').join(', ')})
        AND (occurred_at < ? OR (occurred_at = ? AND id < ?))`).all(...list, new Date(at).toISOString(), new Date(at).toISOString(), Number(id));
    const below = new Set(rows.map((r) => r.alike_key));
    return list.filter((k) => below.has(k)).slice(-ALIKE_SHOWN_MAX);
}

async function listItems(db, { kind = '', site = '', kinds = [], sites = [], q = '', followed = [], following = false, before = null, viewerSubject = null, limit = 40, since = null, reach = null, skipBursts = [], runsApart = false, foldAlike = false, alikeShown = [] } = {}) {
    const where = [];
    const args = [];
    // A burst an earlier page showed as one card (its kind, site and UTC hour, no person): its rows are not read again.
    for (const b of (skipBursts || []).slice(0, 8)) {
        const from = new Date(`${b.hour}:00:00.000Z`);
        if (Number.isNaN(from.getTime())) continue;
        where.push('NOT (i.kind = ? AND i.site = ? AND i.actor_subject IS NULL AND i.occurred_at >= ? AND i.occurred_at < ?)');
        args.push(b.kind, b.site, from.toISOString(), new Date(from.getTime() + 3600_000).toISOString());
    }
    where.push("NOT (i.source_service = 'community' AND i.url ~ ?)"); args.push(ITEM_DISCUSSION_RE);
    if (kind) { where.push('i.kind = ?'); args.push(kind); }
    if (site) { where.push('i.site = ?'); args.push(site); }
    // 12-20 (the owner: a site's own Feed page, "the feed but filtered to only openvibe.video related shit … from deals to
    // video etc"): several kinds or sites at once, e.g. kinds=live,video,clip,stream for a video site.
    if (Array.isArray(kinds) && kinds.length) { where.push(`i.kind IN (${kinds.map(() => '?').join(', ')})`); args.push(...kinds); }
    if (Array.isArray(sites) && sites.length) { where.push(`i.site IN (${sites.map(() => '?').join(', ')})`); args.push(...sites); }
    if (foldAlike) {
        // The newer row must be one this same scope shows (a chip or a site's page), or the key would have no card.
        const scope = { sql: [], args: [] };
        if (kind) { scope.sql.push('j.kind = ?'); scope.args.push(kind); }
        if (site) { scope.sql.push('j.site = ?'); scope.args.push(site); }
        if (Array.isArray(kinds) && kinds.length) { scope.sql.push(`j.kind IN (${kinds.map(() => '?').join(', ')})`); scope.args.push(...kinds); }
        if (Array.isArray(sites) && sites.length) { scope.sql.push(`j.site IN (${sites.map(() => '?').join(', ')})`); scope.args.push(...sites); }
        const fold = alikeFold({ viewerSubject, followed, before, alikeShown, scope });
        where.push(fold.sql); args.push(...fold.args);
    }
    if (q) {
        // Coupons' literal offer match also serves its hour continuation; other searches are unchanged.
        where.push(`(CASE WHEN ${COUPON_OFFER} THEN ${COUPON_TERMS} ELSE (i.title ILIKE ? OR i.text ILIKE ?) END)`);
        args.push(q, q, `%${q}%`, `%${q}%`);
    }
    if (since && reach && Date.parse(reach) < Date.parse(since)) {
        // Past `since`, only a row its site's latest whole read covers: one the site would have withdrawn or stopped
        // listing by now. Any other old row may be a thing its site has since hidden or deleted (the review of #1684: a
        // Community paste deleted at 90 days, a Tips goal hidden at 100 days, both back on their site's own feed). Nor a
        // covered row that read left out: its miss receipt waits for a second read to remove it (confirmMissing), and
        // until then, or while the polls after it fail, it is likely hidden on its site (a 90-day Tips goal omitted
        // beside a listed 133-day one).
        // A span with a `via` (a validated whole list) covers only the rows that reader alone stored: it removes no
        // other row, so another producer's or an older unmarked row is not vouched for.
        where.push(`(i.occurred_at >= ? OR (i.occurred_at >= ? AND EXISTS (SELECT 1 FROM feed_source_spans s
            WHERE s.source_service = i.source_service AND s.source_type = i.source_type
            AND (s.via IS NULL OR s.via = i.via)
            AND (s.covered_since IS NULL OR s.covered_since <= i.occurred_at))
            AND NOT EXISTS (SELECT 1 FROM feed_item_misses m WHERE m.item_id = i.id)))`);
        args.push(since, reach);
    } else if (since) { where.push('i.occurred_at >= ?'); args.push(since); }
    if (runsApart) {
        // People's things only (listRuns reads the runs); and a Report line only while it is the newest of its kind (a
        // peak, a page-view total, who is on now, a trend): an older one is a stale number under the new one.
        where.push(`NOT (i.actor_subject IS NULL AND i.kind IN (${RUN_KINDS.map(() => '?').join(', ')}))`);
        args.push(...RUN_KINDS);
        // The newest line of each kind is found once (15 ms on production's 24,000 rows; a per-row EXISTS took 366 ms).
        where.push(`NOT (i.source_service = 'report' AND i.actor_subject IS NULL AND i.id NOT IN (SELECT DISTINCT ON (source_type) id FROM feed_items
            WHERE source_service = 'report' AND actor_subject IS NULL AND visibility = 'public' ORDER BY source_type, occurred_at DESC, id DESC))`);
    }
    if (following) {
        if (!followed.length) return { rows: [], hasMore: false };
        where.push(`i.actor_subject IN (${followed.map(() => '?').join(', ')})`);
        args.push(...followed);
    }
    if (viewerSubject) {
        const list = followed.length ? followed.map(() => '?').join(', ') : null;
        // A followers item reaches a follower only while no active block stands between them, either way: a block ends
        // the friendship but not the follow (server/identity/blocks.js), so the follow list alone is not enough. Read
        // here, at every read, so blocks made before this rule count too.
        const unblocked = `NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.active = 1
            AND ((b.blocker_subject = i.actor_subject AND b.blocked_subject = ?) OR (b.blocker_subject = ? AND b.blocked_subject = i.actor_subject)))`;
        where.push(`(i.visibility = 'public' OR (i.visibility = 'followers' AND (i.actor_subject = ?${list ? ` OR (i.actor_subject IN (${list}) AND ${unblocked})` : ''})))`);
        args.push(viewerSubject, ...followed, ...(list ? [viewerSubject, viewerSubject] : []));
    } else {
        where.push("i.visibility = 'public'");
    }
    // A test account's activity never reaches a public feed, signed in or not (users.is_test; the same
    // rule as Network's stats and home). The actor's own row still shows them their own item.
    where.push(`(i.actor_subject IS NULL OR i.actor_subject = ? OR NOT EXISTS (
        SELECT 1 FROM users u WHERE u.subject_id = i.actor_subject AND COALESCE(u.is_test, 0) = 1))`);
    args.push(viewerSubject);
    // An erased account's things never show, to anyone (account-data.js erase deletes them; this covers a row a
    // collector wrote before the erasure committed, and one from before this rule).
    where.push('(i.actor_subject IS NULL OR NOT EXISTS (SELECT 1 FROM users u WHERE u.subject_id = i.actor_subject AND u.deleted_at IS NOT NULL))');
    if (before) { where.push('(i.occurred_at < ? OR (i.occurred_at = ? AND i.id < ?))'); args.push(before[0], before[0], Number(before[1])); }
    const rows = await db.prepare(`SELECT ${COLUMNS} FROM feed_items i WHERE ${where.join(' AND ')}
        ORDER BY i.occurred_at DESC, i.id DESC LIMIT ?`).all(...args, limit + 1);
    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();
    return { rows, hasMore };
}

/**
 * The newest runs between two times (no person; one kind, site and UTC hour), for the general feed: [{ kind, site, hour,
 * n }] newest first, without the ones an earlier page showed (skip: [{ kind, site, hour }]). One GROUP BY over the window.
 */
async function listRuns(db, { from = null, to = null, skip = [], limit = 2 } = {}) {
    const where = ['i.actor_subject IS NULL', `i.kind IN (${RUN_KINDS.map(() => '?').join(', ')})`, "i.visibility = 'public'"];
    const args = [...RUN_KINDS];
    if (from) { where.push('i.occurred_at >= ?'); args.push(new Date(from).toISOString()); }
    if (to) { where.push('i.occurred_at < ?'); args.push(new Date(to).toISOString()); }
    const rows = await db.prepare(`SELECT i.kind, i.site, to_char(date_trunc('hour', i.occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24') AS hour,
            COUNT(*) AS n, MAX(i.occurred_at) AS last
        FROM feed_items i WHERE ${where.join(' AND ')} GROUP BY 1, 2, 3 ORDER BY last DESC LIMIT ?`).all(...args, limit + (skip || []).length);
    const skipped = new Set((skip || []).map((b) => `${b.kind}|${b.site}|${b.hour}`));
    return rows.filter((r) => !skipped.has(`${r.kind}|${r.site}|${r.hour}`)).slice(0, limit)
        .map((r) => ({ kind: r.kind, site: r.site, hour: String(r.hour), n: Number(r.n) || 0 }));
}

/** A run's newest rows (to draw its card: its first items and their pictures). */
async function runRows(db, { kind, site, hour, limit = 20 }) {
    const from = new Date(`${hour}:00:00.000Z`);
    if (Number.isNaN(from.getTime())) return [];
    return await db.prepare(`SELECT ${COLUMNS} FROM feed_items i WHERE i.actor_subject IS NULL AND i.kind = ? AND i.site = ? AND i.visibility = 'public'
        AND i.occurred_at >= ? AND i.occurred_at < ? ORDER BY i.occurred_at DESC, i.id DESC LIMIT ?`).all(kind, site, from.toISOString(), new Date(from.getTime() + 3600_000).toISOString(), limit);
}

// The continuation is the current public Coupons part of this UTC run, not a sampled homepage.
const COUPON_OFFER = "i.site = 'coupons' AND i.kind = 'deal' AND i.source_service = 'coupons' AND i.source_type = 'coupon' AND i.actor_subject IS NULL";
const COUPON_TERMS = "(strpos(lower(COALESCE(i.title, '')), lower(?)) > 0 OR strpos(lower(COALESCE(i.text, '')), lower(?)) > 0)";
function couponOfferScope(hour, q) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour || '')) return null;
    const from = new Date(`${hour}:00:00.000Z`);
    if (Number.isNaN(from.getTime()) || from.toISOString().slice(0, 13) !== hour) return null;
    const where = [COUPON_OFFER, "i.visibility = 'public'", "i.url = 'https://openvibe.coupons/c/' || i.source_id", 'i.occurred_at >= ?', 'i.occurred_at < ?'];
    const args = [from.toISOString(), new Date(from.getTime() + 3600_000).toISOString()];
    if (q) { where.push(COUPON_TERMS); args.push(q, q); }
    return { where, args };
}

async function countCouponOffers(db, { hour, q = '' }) {
    const scope = couponOfferScope(hour, q);
    if (!scope) return 0;
    const { where, args } = scope;
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM feed_items i WHERE ${where.join(' AND ')}`).get(...args);
    return Number(row && row.n) || 0;
}

async function listCouponOffers(db, { hour, q = '', before = null } = {}) {
    const scope = couponOfferScope(hour, q);
    if (!scope) return { rows: [], hasMore: false };
    const { where, args } = scope;
    if (before) { where.push('(i.occurred_at < ? OR (i.occurred_at = ? AND i.id < ?))'); args.push(before[0], before[0], before[1]); }
    const pageSize = 20;
    const rows = await db.prepare(`SELECT ${COLUMNS} FROM feed_items i WHERE ${where.join(' AND ')}
        ORDER BY i.occurred_at DESC, i.id DESC LIMIT ?`).all(...args, pageSize + 1);
    const hasMore = rows.length > pageSize;
    if (hasMore) rows.pop();
    return { rows, hasMore };
}

/** How many public rows a burst holds: one site's rows of one kind with no person, in one UTC hour ('2026-11-12T17'). */
async function countBulk(db, { kind, site, hour }) {
    if (!/^\d{4}-\d\d-\d\dT\d\d$/.test(String(hour || ''))) return 0;
    const from = new Date(`${hour}:00:00.000Z`).toISOString();
    const to = new Date(Date.parse(from) + 3600_000).toISOString();
    const row = await db.prepare(`SELECT COUNT(*) AS n FROM feed_items WHERE kind = ? AND site = ? AND actor_subject IS NULL
        AND visibility = 'public' AND occurred_at >= ? AND occurred_at < ?`).get(kind, site, from, to);
    return Number(row && row.n) || 0;
}

/**
 * Where the burst a page ended in begins, when the rest of it is only that burst: the oldest row of one site's run of
 * one kind with no person in the same UTC hour, older than `before`, with no other public row between them. Null when
 * something else sits in that span (a person's post is never skipped).
 */
async function burstStart(db, { kind, site, before }) {
    const at = String(before && before[0] || '');
    const hour = new Date(at).toISOString().slice(0, 13);
    const from = new Date(`${hour}:00:00.000Z`).toISOString();
    const first = await db.prepare(`SELECT MIN(occurred_at) AS at FROM feed_items WHERE kind = ? AND site = ? AND actor_subject IS NULL
        AND visibility = 'public' AND occurred_at >= ? AND occurred_at < ?`).get(kind, site, from, at);
    if (!first || !first.at) return null;
    const other = await db.prepare(`SELECT 1 FROM feed_items WHERE visibility = 'public' AND occurred_at >= ? AND occurred_at < ?
        AND NOT (kind = ? AND site = ? AND actor_subject IS NULL) LIMIT 1`).get(first.at, at, kind, site);
    return other ? null : iso(first.at);
}

module.exports = { COLUMNS, ALIKE_SHOWN_MAX, alikeKeysBelow, readableTitle, isItemDiscussionUrl, upsertItem, applyVideoEvent, applyVideoSiteItem, withdrawVideoItem, upsertLiveItem, removeItem, purgeTodayEvent, removeByUrl, withdrawItem, relistItem, upsertUnlessWithdrawn, removeMissing, confirmMissing, clearMisses, setSpans, newestUnnamed, followedSubjects, affinityServices, listItems, listRuns, runRows, RUN_KINDS, countBulk, countCouponOffers, listCouponOffers, burstStart, iso, ms };
Object.assign(module.exports, { removeOwned, confirmOwnedMissing, statedAmount, statedPrice });

/**
 * Append once under the row lock; delivery order never changes the group's source reference.
 *
 * A Quest badge sentence of the same person gives way only to an achievement this row now holds that represents it:
 * the caller names the candidates (`badges`, `{ source_id, name }` from Quest's public badge list for that hour) and
 * each stored achievement whose rewards say "Badge: <name>" (Quest's own wording) takes at most one of them. Nothing
 * else is removed: a quest.completed (one achievement, not the whole hour) names no badges, an achievement the
 * 100-item cap kept out represents nothing, and a badge no stored achievement names (an app quest's badge, another
 * wording) stays as its sentence. A duplicate until the next poll is the price; a lost badge is not.
 */
async function upsertAchievement(db, it, { badges = [] } = {}) {
    return db.tx(async () => {
        const result = await upsertItem(db, it);
        if (result.skipped) return { ...result, represented: [] };
        const row = await db.prepare('SELECT id, achievements FROM feed_items WHERE source_service = ? AND source_type = ? AND source_id = ? FOR UPDATE')
            .get(it.source_service, it.source_type, it.source_id);
        const items = Array.isArray(row.achievements) ? row.achievements : [];
        for (const item of it.achievements || []) if (items.length < 100 && !items.some((x) => x.id === item.id)) items.push(item);
        items.sort((a, b) => a.id.localeCompare(b.id));
        await db.prepare('UPDATE feed_items SET achievements = ?, title = ?, text = ?, updated_at = now() WHERE id = ?')
            .run(JSON.stringify(items), `Finished ${items.length} quest${items.length === 1 ? '' : 's'}`, '', row.id);
        const unused = items.slice(), represented = [];
        for (const b of badges) {
            if (!b || typeof b.source_id !== 'string' || !b.source_id.startsWith(`${it.actor_subject}:`) || typeof b.name !== 'string' || !b.name) continue;
            const i = unused.findIndex((x) => x && Array.isArray(x.rewards) && x.rewards.includes(`Badge: ${b.name}`));
            if (i < 0) continue;
            unused.splice(i, 1);
            represented.push(b.source_id);
            await db.prepare(`DELETE FROM feed_items WHERE source_service = 'quest' AND source_type = 'badge' AND source_id = ? AND actor_subject = ?`)
                .run(b.source_id, it.actor_subject);
        }
        return { ...result, represented };
    });
}
module.exports.upsertAchievement = upsertAchievement;
