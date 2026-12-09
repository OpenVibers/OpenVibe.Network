'use strict';
/**
 * Saved, across the network (plan 10.1, 2026-12-09; UI note #290: News had no Save on a brief and no Saved place).
 * One list per person on Network. Every site's Save button (openvibe-shared ov-save.js) reads and writes it, through
 * /api/frame/saved/… (the frame relays it with the person's token, or their Network cookie, like the wallet).
 *
 *   GET    /api/v1/me/saved?limit=&before=        → { items: [{ site, kind, id, title, url, saved_at }], next }
 *   GET    /api/v1/me/saved/state?keys=a,b,…       → { saved: [key, …] }   a key is "site|kind|id", at most 100
 *   PUT    /api/v1/me/saved  { site, kind, id, title, url } → { item, saved: true }   saving again keeps its place
 *   DELETE /api/v1/me/saved?site=&kind=&id=        → { removed: true|false }
 *
 * site is an OpenVibe address (news.openvibe… or openvibe.news), kind and id are the site's own (brief, 1234), the
 * address is https and on that same site, so a saved link always opens where it was saved. At most MAX per person.
 */
const express = require('express');

const MAX = 5000;
const SITE = /^(?=.{3,80}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const KIND = /^[a-z][a-z0-9_-]{0,39}$/;
const ID = /^[^\s|<>"'`\\]{1,200}$/;

class SavedError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** The site's own address, lower-case, or a refusal. */
function siteOf(v) {
    const s = String(v == null ? '' : v).trim().toLowerCase().replace(/^www\./, '');
    if (!SITE.test(s)) throw new SavedError(400, 'saved.site', 'site: the OpenVibe address the item is on, e.g. openvibe.news');
    return s;
}

/** An https address on the item's own site (or a subdomain of it), at most 2000 characters. */
function urlOn(site, v) {
    let u;
    try { u = new URL(String(v || '')); } catch { throw new SavedError(400, 'saved.url', 'url: the https address of the item'); }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (u.protocol !== 'https:' || u.username || u.password || String(v).length > 2000) throw new SavedError(400, 'saved.url', 'url: the https address of the item');
    if (host !== site && !host.endsWith(`.${site}`)) throw new SavedError(400, 'saved.url_site', 'url: an address on the item\'s own site');
    return u.href;
}

function item(body) {
    const b = body && typeof body === 'object' ? body : {};
    const site = siteOf(b.site);
    const kind = String(b.kind || '').trim().toLowerCase();
    if (!KIND.test(kind)) throw new SavedError(400, 'saved.kind', 'kind: what the item is on its site, e.g. brief');
    const id = String(b.id == null ? '' : b.id).trim();
    if (!ID.test(id)) throw new SavedError(400, 'saved.id', 'id: the item\'s own id on its site');
    const title = String(b.title == null ? '' : b.title).replace(/\s+/g, ' ').trim().slice(0, 200);
    return { site, kind, id, title, url: urlOn(site, b.url) };
}

const view = (r) => ({ site: r.site, kind: r.kind, id: r.item_id, title: r.title, url: r.url, saved_at: new Date(r.saved_at).toISOString() });
const keyOf = (site, kind, id) => `${site}|${kind}|${id}`;

/** The list for one person, newest first: { items, next } (next is the cursor for the page after, or null). */
async function list(db, userId, { limit = 50, before = null } = {}) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 100);
    const cursor = /^\d{1,18}$/.test(String(before || '')) ? Number(before) : null;
    const rows = await db.prepare(`SELECT * FROM saved_items WHERE user_id = ?${cursor ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ?`)
        .all(...[userId, ...(cursor ? [cursor] : []), n + 1]);
    return { items: rows.slice(0, n).map(view), next: rows.length > n ? String(rows[n - 1].id) : null };
}

async function save(db, userId, body) {
    const it = item(body);
    const had = await db.prepare('SELECT id FROM saved_items WHERE user_id = ? AND site = ? AND kind = ? AND item_id = ?').get(userId, it.site, it.kind, it.id);
    if (!had) {
        const n = (await db.prepare('SELECT COUNT(*) AS n FROM saved_items WHERE user_id = ?').get(userId)).n;
        if (Number(n) >= MAX) throw new SavedError(409, 'saved.full', `Saved holds ${MAX} items: remove some first.`);
    }
    const row = await db.prepare(`INSERT INTO saved_items (user_id, site, kind, item_id, title, url) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, site, kind, item_id) DO UPDATE SET title = EXCLUDED.title, url = EXCLUDED.url RETURNING *`)
        .get(userId, it.site, it.kind, it.id, it.title, it.url);
    return view(row);
}

async function remove(db, userId, q) {
    const site = siteOf(q.site);
    const kind = String(q.kind || '').trim().toLowerCase();
    const id = String(q.id == null ? '' : q.id).trim();
    if (!KIND.test(kind) || !ID.test(id)) throw new SavedError(400, 'saved.item', 'site, kind and id name the saved item');
    const r = await db.prepare('DELETE FROM saved_items WHERE user_id = ? AND site = ? AND kind = ? AND item_id = ?').run(userId, site, kind, id);
    return r.changes > 0;
}

/** Which of these keys ("site|kind|id") the person has saved. */
async function state(db, userId, keys) {
    const want = [...new Set(String(keys || '').split(',').map((k) => k.trim()).filter(Boolean))].slice(0, 100);
    const parsed = want.map((k) => k.split('|')).filter((p) => p.length === 3 && SITE.test(p[0]) && KIND.test(p[1]) && ID.test(p[2]));
    if (!parsed.length) return [];
    const sites = [...new Set(parsed.map((p) => p[0]))];
    const rows = await db.prepare(`SELECT site, kind, item_id FROM saved_items WHERE user_id = ? AND site IN (${sites.map(() => '?').join(',')})`).all(userId, ...sites);
    const have = new Set(rows.map((r) => keyOf(r.site, r.kind, r.item_id)));
    return parsed.map((p) => keyOf(...p)).filter((k) => have.has(k));
}

function router({ requireAuth } = {}) {
    const r = express.Router();
    r.use(express.json({ limit: '8kb' }));
    const run = (fn) => [requireAuth, async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!req.user || req.user.is_anon) return res.status(401).json({ error: 'sign in to save', code: 'saved.signed_out' });
        try { res.json(await fn(req.app.locals.db, req.user.id, req)); } catch (e) {
            if (e instanceof SavedError) return res.status(e.status).json({ error: e.message, code: e.code });
            throw e;
        }
    }];
    r.get('/', ...run((db, uid, req) => list(db, uid, { limit: req.query.limit, before: req.query.before })));
    r.get('/state', ...run(async (db, uid, req) => ({ saved: await state(db, uid, req.query.keys) })));
    r.put('/', ...run(async (db, uid, req) => ({ item: await save(db, uid, req.body), saved: true })));
    r.delete('/', ...run(async (db, uid, req) => ({ removed: await remove(db, uid, req.query) })));
    return r;
}

module.exports = { router, list, save, remove, state, item, SavedError, MAX };
