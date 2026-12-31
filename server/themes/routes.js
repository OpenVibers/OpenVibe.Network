'use strict';
const cache = require('openvibe-shared/cache-policy');

// ═══════════════════════════════════════════════════════════════
// openvibe.network — Theme API Routes
// Central theme catalog accessible by all OpenVibe services.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const jwt = require('jsonwebtoken');
const { cleanVariables } = require('./validate');
const router = express.Router();

// Community themes pass the deterministic variable validator before public listing. Old pending
// submissions receive the same automatic decision; staff can still moderate a published theme.
const EXPORT_FORMAT = 'openvibe-theme@1';
const MAX_PENDING = 5;
let reviewReady = false;
function ensureReview(db) { /* the schema is migrations/NNNN_*.sql (plan T2); nothing is created at runtime */ }
const parseTheme = (t) => {
    if (!t) return t;
    try { t.variables = JSON.parse(t.variables); } catch { t.variables = {}; }
    try { t.tags = JSON.parse(t.tags); } catch { t.tags = []; }
    try { t.preview_colors = t.preview_colors ? JSON.parse(t.preview_colors) : null; } catch { t.preview_colors = null; }
    return t;
};
const visibleTo = (t, userId) => t && ((t.is_public === 1 && t.review_status === 'approved') || (userId != null && String(t.author_id) === String(userId)));

function getDb(req) { return req.app.locals.db; }
function getConfig(req) { return req.app.locals.config; }

async function optionalAuth(req, res, next) {
    // Sliding sessions (server/auth/session.js): renewable tokens count, and get renewed.
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : req.cookies?.ov_token;
    if (!token) return next();
    try {
        const { verifySession, readyToRenew, COOKIE } = require('../auth/session');
        let out = await verifySession(token, { db: await getDb(req), publicKey: req.app.locals.publicKey, config: req.app.locals.config });
        if (out.error) return next();
        // A renewal waits on the standing look; the account is checked again after it (a ban meanwhile: anonymous).
        if (out.renew) {
            const again = await readyToRenew(await getDb(req), out.user, out.decoded);
            if (again.error) return next();
            out = { ...out, user: again.user };
        }
        // Routes here read both req.user.sub (JWT shape) and req.user.id (row shape) — give them both.
        req.user = { ...out.decoded, ...out.user, sub: out.user.id, id: out.user.id }; req.token = token;
        if (out.renew) {
            try { const fresh = require('../auth/routes').signToken(out.user, req.app.locals.privateKey, req.app.locals.config, { renew: out.decoded }); res.cookie('ov_token', fresh, COOKIE); res.set('X-OV-Token', fresh); res.set('Access-Control-Expose-Headers', 'X-OV-Token, Retry-After'); } catch { /* */ }
        }
    } catch { /* treat as anonymous */ }
    next();
}

async function requireAuth(req, res, next) {
    await optionalAuth(req, res, () => {
        if (!req.user) return res.status(401).json({ error: 'Authentication required' });
        next();
    });
}

// ── List Themes ──────────────────────────────────────────────
router.get('/', async (req, res) => {
    const db = await getDb(req);
    ensureReview(db);
    await checkPendingThemes(db);
    const { mode, search, sort, limit } = req.query;

    let sql = "SELECT id, name, slug, description, mode, variables, preview_colors, is_builtin, downloads, rating_sum, rating_count, tags FROM themes WHERE is_public = 1 AND review_status = 'approved'";
    const params = [];

    if (mode && (mode === 'dark' || mode === 'light')) {
        sql += ' AND mode = ?';
        params.push(mode);
    }
    if (search) {
        sql += ' AND (name LIKE ? OR description LIKE ?)';
        params.push(`%${search}%`, `%${search}%`);
    }

    const sortBy = sort === 'downloads' ? 'downloads DESC' : sort === 'rating' ? '(CAST(rating_sum AS REAL) / MAX(rating_count, 1)) DESC' : 'is_builtin DESC, name ASC';
    sql += ` ORDER BY ${sortBy}`;
    sql += ` LIMIT ?`;
    params.push(Math.min(parseInt(limit, 10) || 100, 500));

    const themes = await db.prepare(sql).all(...params);
    const seasonOf = new Map(seasonList().map((s) => [s.theme, s]));
    for (const t of themes) {
        try { t.variables = JSON.parse(t.variables); } catch { t.variables = {}; }
        try { t.preview_colors = JSON.parse(t.preview_colors); } catch { t.preview_colors = null; }
        try { t.tags = JSON.parse(t.tags); } catch { t.tags = []; }
        const s = seasonOf.get(t.id) || seasonOf.get(t.slug);
        if (s) t.season = { id: s.id, name: s.name, from: s.from, to: s.to };
    }
    res.json({ themes });
});

// ── Seasons: which theme stands in for the default theme when (openvibe-shared builtin-themes SEASONS) ──
// GET /api/themes/seasons[?date=YYYY-MM-DD] → { seasons: [{ id, name, theme, light?, from, to }], now: { id, name, theme, light? } | null }
// (theme: the dark half; light: its light half, from openvibe-shared 4.12)
// from/to are MM-DD, both days included, in the visitor's own calendar (the browser decides; `now` here is for the date
// given, else today in UTC). Anyone on the default theme who has not turned seasonal themes off (display `seasonal`) sees
// the season's theme, and every OpenVibe mark wears the season (theme-loader.js, ov-mark.js).
function seasonList() { return (require('openvibe-shared/builtin-themes').SEASONS || []).map((s) => ({ id: s.id, name: s.name, theme: s.theme, ...(s.light ? { light: s.light } : {}), from: s.from, to: s.to })); }
// Where two meet (12-31: winter and New Year) the one that starts later wins, as openvibe-shared's seasonOn (list is in `from` order).
function seasonOn(md, list) { return list.filter((s) => (s.from <= s.to ? md >= s.from && md <= s.to : md >= s.from || md <= s.to)).pop() || null; }
router.get('/seasons', (req, res) => {
    const list = seasonList();
    const asked = /^\d{4}-(\d{2})-(\d{2})$/.exec(String(req.query.date || ''));
    const md = asked ? `${asked[1]}-${asked[2]}` : new Date().toISOString().slice(5, 10);
    const now = seasonOn(md, list);
    res.set('Cache-Control', 'public, max-age=3600').json({ seasons: list, now: now ? { id: now.id, name: now.name, theme: now.theme, ...(now.light ? { light: now.light } : {}) } : null });
});

// ── Per-site theme overrides (the design overhaul, pillar A) ──
// One theme follows a person to every site; an override is their exception for one service ("Games in Neon Tokyo",
// "Live in Daylight"). The service id is the one the sites use: lower case, digits and hyphens.
const SERVICE_ID = /^[a-z][a-z0-9-]{1,31}$/;
const MAX_OVERRIDES = 50;
const serviceId = (s) => (typeof s === 'string' && SERVICE_ID.test(s) ? s : null);
/** A theme's custom variables as they are stored: jsonb in the overrides, text everywhere else. */
const varsOf = (v) => {
    if (v == null) return null;
    if (typeof v === 'string') { try { return JSON.parse(v); } catch { return null; } }
    return v;
};
/** The person's override for one service, or null. */
async function overrideOf(db, userId, service) {
    try {
        return await db.prepare('SELECT theme_id, custom_variables FROM user_theme_site_overrides WHERE user_id = ? AND service = ?').get(userId, service) || null;
    } catch { return null; /* the table arrives with migration 0028 */ }
}

// ── When the account's look was chosen (plan L42, Shared 4.64.0) ──
// Each site keeps its own copy of the look, so every copy is dated and the newest wins: a write older than the account's
// copy is refused (the answer says so and carries the newer copy), and /me/active hands out both dates. Dates are ms
// since the epoch; a date ahead of this server's clock (a fast device clock) counts as at most a minute ahead.
const lookAt = (v) => { const n = Math.floor(Number(v)); const now = Date.now(); return Number.isFinite(n) && n > 0 ? Math.min(n, now + 60000) : now; };
async function lookDates(db, userId) {
    try {
        const row = await db.prepare('SELECT display_at, theme_at FROM user_preferences WHERE user_id = ?').get(userId);
        return { display_at: Number(row && row.display_at) || 0, theme_at: Number(row && row.theme_at) || 0 };
    } catch { return { display_at: 0, theme_at: 0 }; /* the columns arrive with migration 0034 */ }
}
async function setLookDate(db, userId, column, at) {
    if (column !== 'display_at' && column !== 'theme_at') throw new Error('not a look date');
    try { await db.prepare(`UPDATE user_preferences SET ${column} = ? WHERE user_id = ?`).run(at, userId); } catch { /* migration 0034 */ }
}

// ── Get User's Active Theme ──────────────────────────────────
// A request with no credentials at all is a guest asking "do I have a theme?": answer "no" with
// a 200 so every page view by a guest does not log a failed request in the console.
router.get('/me/active', (req, res, next) => {
    const hasAuth = /^Bearer\s+\S/.test(req.headers.authorization || '') || /(?:^|;\s*)ov_token=/.test(req.headers.cookie || '');
    if (!hasAuth) return res.set('Cache-Control', 'no-store').json({ theme_id: null, guest: true });
    next();
}, requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    // A site asks for its own look ("Games in Neon Tokyo"): the person's override for that service, when they have one.
    // A missing or unknown service answers exactly as it always did.
    const service = serviceId(req.query.service);
    const override = service ? await overrideOf(db, userId, service) : null;

    const prefs = await db.prepare('SELECT theme_id, custom_theme_variables FROM user_preferences WHERE user_id = ?').get(userId);
    let display = null;
    try { const d = await db.prepare('SELECT display_prefs FROM user_preferences WHERE user_id = ?').get(userId); display = cleanDisplay(d && d.display_prefs ? JSON.parse(d.display_prefs) : null); } catch { /* column arrives with the migration */ }
    let player = null;
    try { const d = await db.prepare('SELECT player_prefs FROM user_preferences WHERE user_id = ?').get(userId); player = cleanPlayer(d && d.player_prefs ? JSON.parse(d.player_prefs) : null); } catch { /* column arrives with the migration */ }
    const { display_at, theme_at } = await lookDates(db, userId);
    const dated = { ...(display_at ? { display_at } : {}) };
    // The shared menu also reads its Feed preview choice from here (server/preferences/feed-previews.js).
    const feed_previews = await require('../preferences/feed-previews').read(db, userId);
    const menu = { feed_previews };
    if (override) return res.json({ theme_id: override.theme_id, custom_variables: varsOf(override.custom_variables), display, player, ...dated, ...menu, override: true, service });
    if (!prefs) return res.json({ theme_id: 'vibe', custom_variables: null, override: false, ...menu });

    let custom = null;
    try { custom = prefs.custom_theme_variables ? JSON.parse(prefs.custom_theme_variables) : null; } catch {}
    res.json({ theme_id: prefs.theme_id, custom_variables: custom, display, player, ...dated, ...(theme_at ? { theme_at } : {}), ...menu, override: false });
});

// ── Display preferences — follow the account to every site ──
// seasonal: the season's theme (openvibe-shared theme-loader Seasons: Pumpkin Night in October, Frost in December) in place
// of the default theme, unless 'off' (the owner, 2026-10-24: "users can opt out … and just want their normal default").
// scheme: 'manual' (the picked theme as it is) or 'auto' (its light or dark half, as the device is set; openvibe-shared
// theme-loader Light / Dark / Auto, 2026-10-25).
// contrast: increase contrast for easier reading.
// font: use the readable typeface across sites.
// colors: choose colors designed to be safe for color blindness.
// oled: use pure black backgrounds on OLED displays.
// icons: the person's icon style (openvibe-shared 4.71.0, plan L56): auto (line; solid when small or for the tab you are
// on), line or solid, on every OpenVibe site.
// motion: auto, full, reduced or off (openvibe-shared 4.183.0): full plays everything even when the device asks for
// less, reduced is calm, and only off stops motion. The account keeps the choice; the shared theme loader applies it.
const DISPLAY = { motion: ['auto', 'full', 'reduced', 'off'], text: ['100', '112', '125'], seasonal: ['on', 'off'], scheme: ['manual', 'auto'], contrast: ['normal', 'more'], font: ['default', 'readable'], colors: ['default', 'cb-safe'], oled: ['off', 'on'], icons: ['auto', 'line', 'solid'], window: ['glass', 'solid', 'outline'], clock: ['auto', '12', '24'], tz: ['auto'], data: ['auto', 'full', 'saver'] };
// window (openvibe-shared 4.202.0) was kept only in the browser until now. clock and tz (4.248.0; the owner, 11-14: "show
// the time based on the users computer by default or configurable setting if logged in and changed"): tz is 'auto' (the
// device's zone) or an IANA zone this server's Intl knows.
// data (plan 215, low-bandwidth mode): 'auto' follows the device (its Save-Data hint and connection), 'full' always plays
// previews and media, 'saver' shows still art in place of preview playback. Kept here so the choice follows the person
// to their other devices; nothing applies it until the shared theme loader reads it.
const zoneOk = (z) => { const s = String(z || ''); if (s.length > 40 || !/^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(s)) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: s }); return true; } catch { return false; } };
function cleanDisplay(d) {
    if (!d || typeof d !== 'object') return null;
    const out = {};
    for (const k of Object.keys(DISPLAY)) if (DISPLAY[k].includes(String(d[k])) || (k === 'tz' && zoneOk(d[k]))) out[k] = String(d[k]);
    return Object.keys(out).length ? out : null;
}
router.put('/me/display', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const display = cleanDisplay(req.body) || {};
    const at = lookAt(req.body && req.body.at);
    const { display_at } = await lookDates(db, userId);
    if (display_at && display_at > at) {
        // A stale tab or a slow request: the account already holds a newer choice, which stays (and is the answer).
        const d = await db.prepare('SELECT display_prefs FROM user_preferences WHERE user_id = ?').get(userId);
        let kept = null; try { kept = cleanDisplay(d && d.display_prefs ? JSON.parse(d.display_prefs) : null); } catch { /* */ }
        return res.json({ ok: true, stale: true, display: kept || {}, display_at });
    }
    await db.prepare(`INSERT INTO user_preferences (user_id, display_prefs, updated_at) VALUES (?, ?, ov_now())
        ON CONFLICT(user_id) DO UPDATE SET display_prefs = excluded.display_prefs, updated_at = ov_now()`).run(userId, JSON.stringify(display));
    await setLookDate(db, userId, 'display_at', at);
    res.json({ ok: true, display, display_at: at });
});

// ── Player preferences (M25) — the same store, beside display: one record { v, at } with a timestamp per
// setting. Validation mirrors okValue in openvibe-shared/player-prefs.js exactly; anything outside it drops.
// A write merges per setting by stamp (the newest change wins), so a stale tab cannot overwrite a newer
// choice made on another device; the merged record is the answer. ──
const PLAYER_BOOL = ['captions', 'mute', 'theater', 'autoplayNext', 'chatReplay', 'timelineCards'];
const PLAYER_HEIGHTS = [144, 240, 360, 480, 720, 1080, 1440, 2160];
function cleanPlayer(rec) {
    if (!rec || typeof rec !== 'object') return null;
    const v = rec.v && typeof rec.v === 'object' ? rec.v : {};
    const at = rec.at && typeof rec.at === 'object' ? rec.at : {};
    const out = { v: {}, at: {} };
    for (const k of PLAYER_BOOL) if (typeof v[k] === 'boolean') out.v[k] = v[k];
    if (v.captionLang === 'auto' || (typeof v.captionLang === 'string' && v.captionLang.length <= 20 && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(v.captionLang.toLowerCase()))) out.v.captionLang = String(v.captionLang).toLowerCase();
    if (['small', 'medium', 'large'].includes(v.captionSize)) out.v.captionSize = v.captionSize;
    if (typeof v.volume === 'number' && Number.isFinite(v.volume) && v.volume >= 0 && v.volume <= 1) out.v.volume = v.volume;
    if (typeof v.rate === 'number' && Number.isFinite(v.rate) && v.rate >= 0.25 && v.rate <= 4 && Math.round(v.rate * 4) / 4 === v.rate) out.v.rate = v.rate;
    if (v.quality === 'auto' || PLAYER_HEIGHTS.includes(+v.quality)) out.v.quality = v.quality === 'auto' ? 'auto' : +v.quality;
    for (const k of Object.keys(out.v)) if (Number.isFinite(+at[k]) && +at[k] >= 0) out.at[k] = Math.floor(+at[k]);
    return Object.keys(out.v).length ? out : null;
}
function mergePlayer(stored, incoming) {
    const out = { v: { ...(stored ? stored.v : {}) }, at: { ...(stored ? stored.at : {}) } };
    if (!incoming) return Object.keys(out.v).length ? out : null;
    for (const k of Object.keys(incoming.v)) {
        const st = k in out.at ? out.at[k] : -1;
        const it = k in incoming.at ? incoming.at[k] : -1;
        if (it > st) { out.v[k] = incoming.v[k]; out.at[k] = incoming.at[k]; }
    }
    return Object.keys(out.v).length ? out : null;
}
async function readPlayer(db, userId) {
    try { const d = await db.prepare('SELECT player_prefs FROM user_preferences WHERE user_id = ?').get(userId); return cleanPlayer(d && d.player_prefs ? JSON.parse(d.player_prefs) : null); } catch { return null; }
}
router.get('/me/player', requireAuth, async (req, res) => {
    const db = await getDb(req);
    res.json({ player: await readPlayer(db, req.user.sub || req.user.id) });
});
router.put('/me/player', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const player = mergePlayer(await readPlayer(db, userId), cleanPlayer(req.body)) || { v: {}, at: {} };
    await db.prepare(`INSERT INTO user_preferences (user_id, player_prefs, updated_at) VALUES (?, ?, ov_now())
        ON CONFLICT(user_id) DO UPDATE SET player_prefs = excluded.player_prefs, updated_at = ov_now()`).run(userId, JSON.stringify(player));
    res.json({ ok: true, player });
});

// ── Your sites in the site switcher (openvibe-shared switcher.js, 2026-10-30) ──
// The sites a person pinned and the ones they visited last, so the switcher behind the OpenVibe icon shows the same
// "Recent" and "Pinned" on every OpenVibe site. Ids only (the frame's site ids), at most 12 pinned and 8 recent. A visit
// is recorded by the navbar on page load for a signed-in person, and never under Global Privacy Control or Do Not Track
// (the navbar's own check, like its page-view beacon).
const SITE_ID = /^[a-z][a-z0-9-]{1,31}$/;
const siteIds = (a, n) => [...new Set((Array.isArray(a) ? a : []).map(String).filter((x) => SITE_ID.test(x)))].slice(0, n);
const cleanSites = (d) => ({ pinned: siteIds(d && d.pinned, 12), recent: siteIds(d && d.recent, 8) });
async function readSites(db, userId) {
    try { const row = await db.prepare('SELECT site_prefs FROM user_preferences WHERE user_id = ?').get(userId); return cleanSites(row && row.site_prefs ? JSON.parse(row.site_prefs) : null); }
    catch { return cleanSites(null); }   // the column arrives with migration 0029
}
async function writeSites(db, userId, sites) {
    // site_prefs holds more than the switcher (labels, feed_previews, ai_activity): set only pinned and recent.
    await require('../preferences/site-prefs').setKeys(db, userId, { pinned: sites.pinned, recent: sites.recent });
    return sites;
}
router.get('/me/sites', requireAuth, async (req, res) => {
    const db = await getDb(req);
    res.set('Cache-Control', 'private, no-store').json(await readSites(db, req.user.sub || req.user.id));
});
// Replace the pinned list (the switcher's hold-to-pin); recent is kept.
router.put('/me/sites', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const cur = await readSites(db, userId);
    res.set('Cache-Control', 'private, no-store').json(await writeSites(db, userId, { pinned: siteIds(req.body && req.body.pinned, 12), recent: cur.recent }));
});
// One visit: the site moves to the front of recent.
router.post('/me/sites/visit', requireAuth, async (req, res) => {
    const site = String((req.body && req.body.site) || '');
    if (!SITE_ID.test(site)) return res.status(400).json({ error: 'site must be a site id' });
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const cur = await readSites(db, userId);
    if (cur.recent[0] === site) return res.set('Cache-Control', 'private, no-store').json(cur);
    res.set('Cache-Control', 'private, no-store').json(await writeSites(db, userId, { pinned: cur.pinned, recent: siteIds([site, ...cur.recent], 8) }));
});

// ── Your submissions, with their review status ────────────────
router.get('/me/submissions', requireAuth, async (req, res) => {
    const db = await getDb(req);
    ensureReview(db);
    const userId = req.user.sub || req.user.id;
    const themes = (await db.prepare('SELECT id, name, slug, description, mode, variables, tags, review_status, review_note, reviewed_at, created_at FROM themes WHERE author_id = ? AND is_builtin = 0 ORDER BY created_at DESC LIMIT 50').all(userId)).map(parseTheme);
    res.set('Cache-Control', cache.htmlHeaders({ private: true })).json({ themes });
});

// Themes that no longer exist but are still named in old preferences or cached pages, and the built-in each became.
// 'campfire' came from the August import of Live's theme system and was never a Network theme (59 people had it,
// 2026-10-15; migrations/0024 moves their preferences): a request for it lands on 'ember' instead of a 404 on every page.
const RETIRED_THEMES = Object.freeze({ campfire: 'ember' });

// ── Get Theme by ID or Slug (approved themes; your own at any status) ──
router.get('/:idOrSlug', optionalAuth, async (req, res) => {
    const db = await getDb(req);
    ensureReview(db);
    if (Object.hasOwn(RETIRED_THEMES, req.params.idOrSlug)) return res.redirect(301, `${req.baseUrl}/${RETIRED_THEMES[req.params.idOrSlug]}`);
    const theme = await db.prepare('SELECT * FROM themes WHERE id = ? OR slug = ?').get(req.params.idOrSlug, req.params.idOrSlug);
    if (!visibleTo(theme, req.user && (req.user.sub || req.user.id))) return res.status(404).json({ error: 'Theme not found' });
    res.json({ theme: parseTheme(theme) });
});

// ── Export a theme as a file (import it elsewhere, or submit an edited copy) ──
router.get('/:idOrSlug/export', optionalAuth, async (req, res) => {
    const db = await getDb(req);
    ensureReview(db);
    const t = await db.prepare('SELECT * FROM themes WHERE id = ? OR slug = ?').get(req.params.idOrSlug, req.params.idOrSlug);
    if (!visibleTo(t, req.user && (req.user.sub || req.user.id))) return res.status(404).json({ error: 'Theme not found' });
    parseTheme(t);
    const file = { format: EXPORT_FORMAT, name: t.name, slug: t.slug, description: t.description || '', mode: t.mode, variables: t.variables, tags: t.tags };
    res.set('Content-Disposition', `attachment; filename="${t.slug}.openvibe-theme.json"`).json(file);
});

// ── Set User's Active Theme ──────────────────────────────────
router.put('/me', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const { theme_id, custom_variables } = req.body;
    const at = lookAt(req.body && req.body.at);
    const { theme_at } = await lookDates(db, userId);
    if (theme_at && theme_at > at) {
        const kept = await db.prepare('SELECT theme_id, custom_theme_variables FROM user_preferences WHERE user_id = ?').get(userId);
        return res.json({ success: true, stale: true, theme_id: kept && kept.theme_id, custom_variables: varsOf(kept && kept.custom_theme_variables), theme_at });
    }

    ensureReview(db);
    if (theme_id) {
        const theme = await db.prepare('SELECT id, author_id, is_public, review_status FROM themes WHERE id = ? OR slug = ?').get(theme_id, theme_id);
        if (!visibleTo(theme, userId)) return res.status(404).json({ error: 'Theme not found' });
    }
    if (custom_variables) {
        const v = cleanVariables(custom_variables);
        if (!v.ok) return res.status(422).json({ error: 'Custom colours rejected', code: 'theme.invalid_variables', errors: v.errors });
        req.body.custom_variables = v.variables;
    }

    // Keep what this change replaces, so the person can go back to it (the Design studio's history and rollback).
    await keepHistory(db, userId, req.body && req.body.source, { theme_id: theme_id || null, custom: req.body.custom_variables ? JSON.stringify(req.body.custom_variables) : null });

    await db.prepare(`
        INSERT INTO user_preferences (user_id, theme_id, custom_theme_variables, updated_at)
        VALUES (?, ?, ?, ov_now())
        ON CONFLICT(user_id) DO UPDATE SET
            theme_id = COALESCE(?, user_preferences.theme_id),
            custom_theme_variables = ?,
            updated_at = ov_now()
    `).run(
        userId,
        theme_id || 'vibe',
        req.body.custom_variables ? JSON.stringify(req.body.custom_variables) : null,
        theme_id || null,
        req.body.custom_variables ? JSON.stringify(req.body.custom_variables) : null
    );

    await setLookDate(db, userId, 'theme_at', at);
    res.json({ success: true, theme_id, custom_variables: req.body.custom_variables || null, theme_at: at });
});

// ── Per-site theme overrides ─────────────────────────────────
// The person's own list, one theme per service. A site asks for its service id (GET /me/active?service=games) and
// gets that theme; every other site, and every service without an override, keeps the person's global theme.
router.get('/me/overrides', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const rows = await db.prepare('SELECT service, theme_id, custom_variables, updated_at FROM user_theme_site_overrides WHERE user_id = ? ORDER BY service').all(userId);
    const names = new Map();
    for (const id of [...new Set(rows.map((r) => r.theme_id))]) { const t = await db.prepare('SELECT name FROM themes WHERE id = ?').get(id); if (t) names.set(id, t.name); }
    res.set('Cache-Control', 'private, no-store').json({
        overrides: rows.map((r) => ({ service: r.service, theme_id: r.theme_id, theme_name: names.get(r.theme_id) || null, custom_variables: varsOf(r.custom_variables), updated_at: r.updated_at })),
    });
});

// Set one site's theme. The theme is validated exactly as PUT /me does it: a theme the person may not see is a 404,
// and custom colours are the same allow-list.
router.put('/me/overrides/:service', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const service = serviceId(req.params.service);
    if (!service) return res.status(400).json({ error: 'service must be a service id like live or games', code: 'theme.bad_service' });
    const { theme_id, custom_variables } = req.body || {};
    if (!theme_id) return res.status(400).json({ error: 'theme_id is required', code: 'theme.missing_theme' });

    ensureReview(db);
    const theme = await db.prepare('SELECT id, author_id, is_public, review_status FROM themes WHERE id = ? OR slug = ?').get(theme_id, theme_id);
    if (!visibleTo(theme, userId)) return res.status(404).json({ error: 'Theme not found' });
    let vars = null;
    if (custom_variables) {
        const v = cleanVariables(custom_variables);
        if (!v.ok) return res.status(422).json({ error: 'Custom colours rejected', code: 'theme.invalid_variables', errors: v.errors });
        vars = v.variables;
    }

    const existing = await db.prepare('SELECT theme_id, custom_variables FROM user_theme_site_overrides WHERE user_id = ? AND service = ?').get(userId, service);
    if (!existing) {
        const n = (await db.prepare('SELECT COUNT(*) AS n FROM user_theme_site_overrides WHERE user_id = ?').get(userId)).n;
        if (n >= MAX_OVERRIDES) return res.status(429).json({ error: `You have ${n} site overrides; at most ${MAX_OVERRIDES} are kept`, code: 'theme.too_many_overrides' });
    }

    // Keep what this change replaces for that site, as every other theme change does, with the service recorded.
    const replaced = existing || (await db.prepare('SELECT theme_id, custom_theme_variables FROM user_preferences WHERE user_id = ?').get(userId));
    if (replaced && replaced.theme_id) await recordHistory(db, userId, { theme_id: replaced.theme_id, custom: existing ? existing.custom_variables : replaced.custom_theme_variables }, service);

    await db.prepare(`INSERT INTO user_theme_site_overrides (user_id, service, theme_id, custom_variables, updated_at)
        VALUES (?, ?, ?, ?::jsonb, ov_now())
        ON CONFLICT(user_id, service) DO UPDATE SET theme_id = excluded.theme_id, custom_variables = excluded.custom_variables, updated_at = ov_now()`)
        .run(userId, service, theme_id, vars ? JSON.stringify(vars) : null);
    res.json({ success: true, service, theme_id, custom_variables: vars, override: true });
});

// Remove one site's override: that site falls back to the person's global theme again.
router.delete('/me/overrides/:service', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const service = serviceId(req.params.service);
    if (!service) return res.status(400).json({ error: 'service must be a service id like live or games', code: 'theme.bad_service' });
    const existing = await db.prepare('SELECT theme_id, custom_variables FROM user_theme_site_overrides WHERE user_id = ? AND service = ?').get(userId, service);
    if (!existing) return res.status(404).json({ error: 'No override for that service', code: 'theme.override_not_found' });
    // The override that is gone is kept in the history, with the service recorded, like any other theme change.
    await recordHistory(db, userId, { theme_id: existing.theme_id, custom: existing.custom_variables }, service);
    await db.prepare('DELETE FROM user_theme_site_overrides WHERE user_id = ? AND service = ?').run(userId, service);
    res.json({ success: true, service, deleted: true });
});

// ── History and rollback (plan 2026-10-28 §5.2) ───────────────
// Every change through PUT /me keeps the setting it replaced (the last 50 per person); a restore is itself a change, so
// it can be undone the same way. Nothing here is public: a person reads only their own history.
const HISTORY_KEEP = 50;
/** Keep the last HISTORY_KEEP changes of one person. */
async function trimHistory(db, userId) {
    await db.prepare(`DELETE FROM user_theme_history WHERE user_id = ? AND id NOT IN (
        SELECT id FROM user_theme_history WHERE user_id = ? ORDER BY id DESC LIMIT ${HISTORY_KEEP})`).run(userId, userId);
}
/** Keep the current setting before `next` replaces it ({ theme_id (null: unchanged), custom }); nothing when nothing changes. */
async function keepHistory(db, userId, source, next) {
    const cur = await db.prepare('SELECT theme_id, custom_theme_variables FROM user_preferences WHERE user_id = ?').get(userId);
    if (!cur || !cur.theme_id) return;
    if ((next.theme_id || cur.theme_id) === cur.theme_id && (next.custom || null) === (cur.custom_theme_variables || null)) return;
    const src = typeof source === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(source) ? source : null;
    await db.prepare('INSERT INTO user_theme_history (user_id, theme_id, custom_theme_variables, source) VALUES (?, ?, ?, ?)').run(userId, cur.theme_id, cur.custom_theme_variables || null, src);
    await trimHistory(db, userId);
}
/** Keep what a change replaces in the history, with the service it applies to as the source (a site override). */
async function recordHistory(db, userId, { theme_id, custom }, source) {
    if (!theme_id) return;
    const vars = custom == null ? null : (typeof custom === 'string' ? custom : JSON.stringify(custom));
    await db.prepare('INSERT INTO user_theme_history (user_id, theme_id, custom_theme_variables, source) VALUES (?, ?, ?, ?)').run(userId, theme_id, vars, source);
    await trimHistory(db, userId);
}
const historyRow = (r, names) => {
    let vars = null;
    try { vars = r.custom_theme_variables ? JSON.parse(r.custom_theme_variables) : null; } catch { vars = null; }
    return { id: Number(r.id), theme_id: r.theme_id, theme_name: names.get(r.theme_id) || null, custom_variables: vars, source: r.source || null, created_at: r.created_at };
};

router.get('/me/history', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const rows = await db.prepare(`SELECT id, theme_id, custom_theme_variables, source, created_at FROM user_theme_history WHERE user_id = ? ORDER BY id DESC LIMIT ${HISTORY_KEEP}`).all(userId);
    const ids = [...new Set(rows.map((r) => r.theme_id))];
    const names = new Map();
    for (const id of ids) { const t = await db.prepare('SELECT name FROM themes WHERE id = ?').get(id); if (t) names.set(id, t.name); }
    res.set('Cache-Control', 'private, no-store').json({ history: rows.map((r) => historyRow(r, names)) });
});

router.post('/me/history/:id/restore', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const userId = req.user.sub || req.user.id;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id < 1) return res.status(400).json({ error: 'Bad history id', code: 'theme.bad_history' });
    const row = await db.prepare('SELECT theme_id, custom_theme_variables FROM user_theme_history WHERE id = ? AND user_id = ?').get(id, userId);
    if (!row) return res.status(404).json({ error: 'No such change in your history', code: 'theme.history_not_found' });
    const theme = await db.prepare('SELECT id, author_id, is_public, review_status FROM themes WHERE id = ?').get(row.theme_id);
    if (!visibleTo(theme, userId)) return res.status(409).json({ error: 'That theme is no longer available', code: 'theme.gone' });
    await keepHistory(db, userId, 'restore', { theme_id: row.theme_id, custom: row.custom_theme_variables || null });
    await db.prepare(`INSERT INTO user_preferences (user_id, theme_id, custom_theme_variables, updated_at) VALUES (?, ?, ?, ov_now())
        ON CONFLICT(user_id) DO UPDATE SET theme_id = ?, custom_theme_variables = ?, updated_at = ov_now()`)
        .run(userId, row.theme_id, row.custom_theme_variables || null, row.theme_id, row.custom_theme_variables || null);
    let vars = null; try { vars = row.custom_theme_variables ? JSON.parse(row.custom_theme_variables) : null; } catch { vars = null; }
    res.json({ success: true, theme_id: row.theme_id, custom_variables: vars });
});

// ── Submit a community theme (pending review) ─────────────────
async function submitTheme(db, userId, body) {
    ensureReview(db);
    const { name, slug, description, mode, variables, tags } = body || {};
    if (!name || !slug || !variables) return [400, { error: 'name, slug, and variables required' }];
    if (typeof name !== 'string' || name.trim().length < 2 || name.length > 60) return [400, { error: 'name is 2 to 60 characters' }];
    if (typeof slug !== 'string' || !/^[a-z0-9-]{2,48}$/.test(slug)) return [400, { error: 'slug must be lowercase alphanumeric with hyphens' }];
    if (mode && mode !== 'dark' && mode !== 'light') return [400, { error: 'mode is dark or light' }];
    const v = cleanVariables(variables);
    if (!v.ok) return [422, { error: 'Theme rejected', code: 'theme.invalid_variables', errors: v.errors }];
    const cleanTags = Array.isArray(tags) ? tags.filter((t) => typeof t === 'string' && /^[a-z0-9-]{1,24}$/.test(t)).slice(0, 8) : [];
    if (await db.prepare('SELECT id FROM themes WHERE slug = ?').get(slug)) return [409, { error: 'A theme with that slug already exists' }];
    const pending = (await db.prepare("SELECT COUNT(*) AS n FROM themes WHERE author_id = ? AND created_at::timestamptz >= NOW() - interval '1 day'").get(userId)).n;
    if (pending >= MAX_PENDING) return [429, { error: `You have ${pending} themes submitted today; try tomorrow`, code: 'theme.too_many_pending' }];
    const id = `community-${slug}`;
    await db.prepare(`INSERT INTO themes (id, name, slug, author_id, description, mode, variables, is_builtin, is_public, tags, review_status, reviewed_at, review_note)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1, ?, 'approved', ov_now(), 'Checked automatically: allowed theme values')`)
        .run(id, name.trim(), slug, userId, String(description || '').slice(0, 300), mode || 'dark', JSON.stringify(v.variables), JSON.stringify(cleanTags));
    return [201, { theme: parseTheme(await db.prepare('SELECT * FROM themes WHERE id = ?').get(id)), review: 'approved', note: 'Checked automatically and available in community themes.' }];
}

router.post('/', requireAuth, async (req, res) => {
    const [status, body] = await submitTheme(await getDb(req), req.user.sub || req.user.id, req.body);
    res.status(status).json(body);
});

// ── Import a theme file (openvibe-theme@1, as /:id/export writes it): a submission like any other ──
router.post('/import', requireAuth, async (req, res) => {
    const file = req.body || {};
    if (file.format !== EXPORT_FORMAT) return res.status(400).json({ error: `Not an ${EXPORT_FORMAT} file`, code: 'theme.bad_format' });
    const [status, body] = await submitTheme(await getDb(req), req.user.sub || req.user.id, file);
    res.status(status).json(body);
});

// ── Review queue (admins; mounted at /api/admin/themes behind requireAuth + requireAdmin) ──
// The list and the decision are the theme source's own: the admin tab and the shared review inbox
// (/admin/review, server/admin/review-queue.js) both call these, so a decision is written one way.
const REVIEW_PAGE = 200;   // themes per page of the review list; the rest are reached with the next page's cursor
const REVIEW_STATUSES = ['pending', 'approved', 'rejected'];

/**
 * One page of themes in a review status, oldest first (created_at, then id), the total in that status and the
 * cursor of the next page: { themes, total, next }. `after` is the id of the last theme of the page before; an
 * unknown cursor starts from the oldest. A list longer than a page is never cut silently.
 */
async function checkPendingThemes(db) {
    const rows = await db.prepare("SELECT id, variables, mode, name, slug FROM themes WHERE review_status = 'pending' AND is_builtin = 0").all();
    for (const row of rows) {
        let values; try { values = JSON.parse(row.variables); } catch { values = null; }
        const valid = values && cleanVariables(values).ok && ['dark', 'light'].includes(row.mode)
            && typeof row.name === 'string' && row.name.trim().length >= 2 && row.name.length <= 60 && /^[a-z0-9-]{2,48}$/.test(row.slug);
        await db.prepare(`UPDATE themes SET review_status = ?, is_public = ?, reviewed_by = NULL,
            reviewed_at = ov_now(), review_note = ?, updated_at = ov_now() WHERE id = ? AND review_status = 'pending'`)
            .run(valid ? 'approved' : 'rejected', valid ? 1 : 0, valid ? 'Checked automatically: allowed theme values' : 'Automatic check failed: invalid theme values or metadata. Submit a corrected theme.', row.id);
    }
}

async function listForReview(db, status = 'pending', { after = null, limit = REVIEW_PAGE } = {}) {
    ensureReview(db);
    await checkPendingThemes(db);
    const st = REVIEW_STATUSES.includes(status) ? status : 'pending';
    const size = Math.max(1, Math.min(REVIEW_PAGE, Number(limit) || REVIEW_PAGE));
    const from = after ? await db.prepare('SELECT id, COALESCE(created_at, \'\') AS at FROM themes WHERE id = ? AND is_builtin = 0').get(String(after)) : null;
    const keyset = from ? ' AND (COALESCE(t.created_at, \'\') > ? OR (COALESCE(t.created_at, \'\') = ? AND t.id > ?))' : '';
    const args = from ? [st, from.at, from.at, from.id] : [st];
    const rows = await db.prepare(`SELECT t.id, t.name, t.slug, t.description, t.mode, t.variables, t.tags, t.review_status, t.review_note, t.reviewed_at, t.created_at, u.username AS author
        FROM themes t LEFT JOIN users u ON u.id = t.author_id WHERE t.is_builtin = 0 AND t.review_status = ?${keyset}
        ORDER BY COALESCE(t.created_at, '') ASC, t.id ASC LIMIT ${size + 1}`).all(...args);
    const total = Number((await db.prepare('SELECT COUNT(*) AS n FROM themes WHERE is_builtin = 0 AND review_status = ?').get(st)).n);
    const themes = rows.slice(0, size).map(parseTheme);
    return { themes, total, next: rows.length > size ? themes[themes.length - 1].id : null };
}

/**
 * Decide a community theme that is in the status the reviewer saw (`from`, 'pending' unless said otherwise). The
 * first decision stands: a stale form, a second tab or a retry on a theme that is no longer in that status changes
 * nothing (409) and keeps the first outcome, its reviewer, time and note. Taking an approved theme down again (or
 * approving a rejected one) is a deliberate act: the admin API says `from: 'approved'` (or 'rejected'); the review
 * inbox never does. A rejection needs a reason with words in it; a blank one is refused.
 */
async function reviewTheme(db, reviewerId, id, decision, rawNote, { from = 'pending' } = {}) {
    ensureReview(db);
    if (!['approve', 'reject'].includes(decision)) return [400, { error: 'decision is approve or reject' }];
    const was = from == null ? 'pending' : from;
    if (!REVIEW_STATUSES.includes(was)) return [400, { error: 'from is pending, approved or rejected' }];
    const note = String(rawNote == null ? '' : rawNote).trim().slice(0, 300) || null;
    if (decision === 'reject' && !note) return [400, { error: 'Say why it is rejected (note)', code: 'theme.note_required' }];
    const t = await db.prepare('SELECT id, is_builtin, review_status FROM themes WHERE id = ?').get(id);
    if (!t || t.is_builtin) return [404, { error: 'No such community theme' }];
    const settled = (status) => [409, { error: `This theme was already ${status === 'approved' ? 'approved' : status === 'rejected' ? 'rejected' : 'decided'}; nothing changed`, code: 'theme.already_decided', review_status: status }];
    const to = decision === 'approve' ? 'approved' : 'rejected';
    if (t.review_status !== was || to === was) return settled(t.review_status);
    const done = await db.prepare('UPDATE themes SET review_status = ?, is_public = ?, reviewed_by = ?, reviewed_at = ov_now(), review_note = ?, updated_at = ov_now() WHERE id = ? AND review_status = ?')
        .run(to, decision === 'approve' ? 1 : 0, reviewerId, note, t.id, was);
    if (Number(done.changes) !== 1) {
        // Decided by someone else between the read and the write: theirs stands.
        const now = await db.prepare('SELECT review_status FROM themes WHERE id = ?').get(t.id);
        return settled(now && now.review_status);
    }
    return [200, { theme: parseTheme(await db.prepare('SELECT * FROM themes WHERE id = ?').get(t.id)) }];
}

function reviewRouter() {
    const r = express.Router();
    r.get('/', async (req, res) => {
        const status = REVIEW_STATUSES.includes(req.query.status) ? req.query.status : 'pending';
        const after = typeof req.query.after === 'string' && req.query.after ? req.query.after.slice(0, 200) : null;
        const { themes, total, next } = await listForReview(await getDb(req), status, { after });
        res.set('Cache-Control', cache.htmlHeaders({ private: true })).json({ status, themes, total, next });
    });
    r.post('/:id/review', async (req, res) => {
        const [status, body] = await reviewTheme(await getDb(req), req.user.id || req.user.sub, req.params.id, req.body && req.body.decision, req.body && req.body.note, { from: req.body && req.body.from });
        res.status(status).json(body);
    });
    return r;
}

module.exports = router;
module.exports.reviewRouter = reviewRouter;
module.exports.submitTheme = submitTheme;
module.exports.listForReview = listForReview;
module.exports.reviewTheme = reviewTheme;

module.exports.checkPendingThemes = checkPendingThemes;
