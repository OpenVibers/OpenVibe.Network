'use strict';

// Network owns publication. Pics reads these references; it never imports bytes
// or maintains another public/private flag. Neither names nor avatars are inferred
// from a private account. Community and Media keep the feed's existing ref.
const express = require('express');
const OBJECT = /^https:\/\/openvibe\.media\/o\/(med_[0-9A-Za-z]{26})$/;
const ACTIVE = `u.profile_public = 1 AND u.deleted_at IS NULL AND u.merged_into IS NULL
    AND COALESCE(u.is_banned, 0) = 0 AND COALESCE(u.is_anon, 0) = 0
    AND COALESCE(u.is_test, 0) = 0 AND u.avatar_url = f.picture_url`;
const PUBLIC = `f.source_service = 'network' AND f.source_type = 'avatar' AND f.visibility = 'public' AND ${ACTIVE}`;
const objectId = (url) => OBJECT.exec(String(url || ''))?.[1] || null;
const isAvatar = (r) => r.source_service === 'network' && r.source_type === 'avatar';

// Ask Media's public route at its configured origin, bypassing an edge's cached
// image after a takedown. No credential or new Media capability is involved.
const mediaFetch = (url, opts) => globalThis.fetch(`${require('../config').services.media.internalUrl.replace(/\/$/, '')}/o/${objectId(url)}`, opts);
// `checked` (a Map one request owns) keeps Media's answer per picture for that request: a feed answer reads the database
// again after its other awaits, but asks Media once per picture, so a slow Media costs one timeout, not two (review
// of 8d94a093, point 5). A new request asks again, so a takedown still shows on the next read.
function available(url, fetchImpl = mediaFetch, checked = null) {
    if (!checked) return ask(url, fetchImpl);
    if (!checked.has(url)) checked.set(url, ask(url, fetchImpl));
    return checked.get(url);
}
async function ask(url, fetchImpl) {
    if (!objectId(url)) return false;
    try {
        const r = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(1200) });
        if (r.status >= 500 || r.status === 429) return null;
        return r.ok && /^image\//i.test(r.headers.get('content-type') || '');
    } catch { return null; }
}

async function visible(db, row, fetchImpl = mediaFetch, checked = null) {
    if (!isAvatar(row)) return true;
    const live = await db.prepare(`SELECT f.id FROM feed_items f JOIN users u ON u.subject_id = f.actor_subject
        WHERE f.id = ? AND ${PUBLIC}`).get(row.id);
    if (!live) return false;
    // Legacy file avatars remain Network-only; native objects also obey Media's
    // current takedown state. A Media outage hides them, never serves stale data.
    if (objectId(row.picture_url) && !await available(row.picture_url, fetchImpl, checked)) return false;
    return !!await db.prepare(`SELECT f.id FROM feed_items f JOIN users u ON u.subject_id = f.actor_subject
        WHERE f.id = ? AND ${PUBLIC}`).get(row.id);
}

async function filterVisible(db, rows, fetchImpl, checked = null) {
    const keep = await Promise.all(rows.map((row) => visible(db, row, fetchImpl, checked)));
    return rows.filter((_, i) => keep[i]);
}

function createPictureRoutes({ db, requireAuth, fetchImpl = mediaFetch }) {
    const r = express.Router();
    // Reading is open to every site; a write keeps the allow-list's own answer (a `*` cannot go with a signed-in request).
    r.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (['GET', 'HEAD'].includes(req.method) && !res.get('Access-Control-Allow-Origin')) res.set('Access-Control-Allow-Origin', '*');
        next();
    });
    const select = `SELECT f.id, f.source_id, f.picture_url, f.actor_subject, f.occurred_at, u.display_name, u.username
        FROM feed_items f JOIN users u ON u.subject_id = f.actor_subject WHERE ${PUBLIC}
        AND u.profile_pics_share = true AND f.url LIKE 'https://openvibe.pics/faces/%'`;
    function shape(row) {
        const id = objectId(row.picture_url);
        return { object_id: id, url: row.picture_url, page: `https://openvibe.pics/faces/${id}`,
            name: row.display_name || row.username, subject: row.actor_subject, at: row.occurred_at,
            ref: { service: 'network', type: 'avatar', id: String(row.source_id) } };
    }
    const unavailable = (res) => res.status(503).json({ code: 'picture.unavailable', error: 'Public pictures could not be checked. Please try again.' });
    r.get('/', async (req, res, next) => {
        try {
            const by = String(req.query.by || '');
            if (by && !/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(by)) return res.status(400).json({ code: 'picture.by_invalid', error: 'Invalid public person' });
            const rows = await db.prepare(select + (by ? ' AND f.actor_subject = ?' : '') + ' ORDER BY f.occurred_at DESC, f.id DESC LIMIT 40').all(...(by ? [by] : []));
            const live = await Promise.all(rows.map(async (row) => {
                const state = await available(row.picture_url, fetchImpl);
                return state === null ? null : state && !!await db.prepare(select + ' AND f.id = ?').get(row.id);
            }));
            if (live.includes(null)) return unavailable(res);
            res.json({ pictures: rows.filter((_, i) => live[i]).map(shape) });
        } catch (err) { next(err); }
    });
    r.get('/:id', async (req, res, next) => {
        try {
            const row = /^med_[0-9A-Za-z]{26}$/.test(req.params.id) && await db.prepare(select + ' AND f.picture_url = ? LIMIT 1').get(`https://openvibe.media/o/${req.params.id}`);
            const state = row && await available(row.picture_url, fetchImpl);
            if (state === null) return unavailable(res);
            if (!row || !state || !await db.prepare(select + ' AND f.id = ?').get(row.id)) return res.status(404).json({ code: 'picture.not_found', error: 'No such public picture' });
            res.json(shape(row));
        } catch (err) { next(err); }
    });
    // This is the person's existing session, also when Pics forwards it. A service
    // token cannot withdraw a picture. Staff use the same existing account roles.
    r.delete('/:id', requireAuth, async (req, res, next) => {
        try {
            const staff = ['admin', 'global_mod'].includes(req.tokenClaims?.role) && ['admin', 'global_mod'].includes(req.user.role);
            const row = /^med_[0-9A-Za-z]{26}$/.test(req.params.id) && await db.prepare(`SELECT f.id, f.actor_subject FROM feed_items f
                WHERE f.source_service = 'network' AND f.source_type = 'avatar' AND f.picture_url = ?`).get(`https://openvibe.media/o/${req.params.id}`);
            if (!row || (row.actor_subject !== req.user.subject_id && !staff)) return res.status(404).json({ code: 'picture.not_found', error: 'No such picture' });
            await db.prepare("UPDATE feed_items SET visibility = 'withdrawn' WHERE id = ?").run(row.id);
            res.json({ ok: true });
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { objectId, isAvatar, available, visible, filterVisible, createPictureRoutes };
