'use strict';
/**
 * One-time confirmations (the owner 12-12: "a one time confirmation upon opening something 18+ which saves to your
 * account and local device … modular and reusable across sites and sdk/api enabled … for all sorts of things").
 *
 * openvibe-shared's ov-gate.js asks once ("Are you 18 or older?", "Flashing lights ahead", a site's own) and keeps
 * the answer on the device; signed in, it is kept here too, so one answer counts on every site and device.
 *
 *   GET    /api/v1/me/confirmations           (session or Bearer) → { confirmations: { <kind>: { confirmed_at, version } } }
 *   PUT    /api/v1/me/confirmations/:kind     { confirm: true, site?, version? } → { kind, confirmed: true, confirmed_at }
 *   DELETE /api/v1/me/confirmations/:kind     → { kind, confirmed: false }
 *
 * 'adult' is the account's own 18+ flag (users.adult_confirmed_at, identity/adult.js: the one OpenVibe.AI reads), so
 * confirming it here is the same act as PUT /api/v1/me/adult, audited the same way, and an anonymous account cannot
 * confirm it. Every other kind is a row of person_confirmations (migration 0095). A kind is lower-case letters, digits
 * and dashes, optionally a dot and a part of its own (quest.rules); a person keeps at most 200.
 */
const express = require('express');
const adult = require('./adult');

const KIND_RE = /^[a-z][a-z0-9-]{1,31}(\.[a-z0-9-]{1,40})?$/;
const MAX_KINDS = 200;
const SITE_RE = /^[a-z0-9.-]{1,80}$/;

async function list(db, user) {
    const out = {};
    const a = await adult.readByUser(db, user.id);
    if (a.adult) out.adult = { confirmed_at: a.confirmed_at, version: adult.CONFIRMATION_VERSION };
    const rows = await db.prepare('SELECT kind, confirmed_at, version FROM person_confirmations WHERE user_id = ? ORDER BY kind').all(user.id);
    for (const r of rows) out[r.kind] = { confirmed_at: r.confirmed_at instanceof Date ? r.confirmed_at.toISOString() : String(r.confirmed_at), version: Number(r.version) || 1 };
    return out;
}

async function audit(db, user, action, detail) {
    try { await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(user.id, action, JSON.stringify(detail)); }
    catch { /* the row is the record; a failed audit line never undoes it */ }
}

function router({ requireAuth, now = () => new Date().toISOString() }) {
    const r = express.Router();
    const bad = (res, status, error) => res.status(status).set('Cache-Control', 'no-store').json({ error });
    const kindOf = (req) => String(req.params.kind || '').toLowerCase();

    r.get('/', requireAuth, async (req, res) => {
        res.set('Cache-Control', 'no-store').json({ confirmations: await list(req.app.locals.db, req.user) });
    });

    r.put('/:kind', requireAuth, async (req, res) => {
        const db = req.app.locals.db;
        const kind = kindOf(req);
        if (!KIND_RE.test(kind)) return bad(res, 400, 'A kind is lower-case letters, digits and dashes (and one optional dot part).');
        const b = req.body && typeof req.body === 'object' ? req.body : {};
        if (b.confirm !== true) return bad(res, 400, 'Send { "confirm": true }: this records that you confirmed it.');
        const site = typeof b.site === 'string' && SITE_RE.test(b.site.toLowerCase()) ? b.site.toLowerCase() : null;
        const at = now();
        if (kind === 'adult') {
            if (req.user.is_anon) return bad(res, 403, 'Anonymous accounts cannot confirm an age; sign in to a full account first.');
            await db.prepare('UPDATE users SET adult_confirmed_at = ?, updated_at = ? WHERE id = ?').run(at, at, req.user.id);
            await audit(db, req.user, 'adult.confirmed', { confirmation_version: adult.CONFIRMATION_VERSION, confirmed_at: at, via: 'confirmations', site });
            return res.set('Cache-Control', 'no-store').json({ kind, confirmed: true, confirmed_at: at });
        }
        const version = Number.isInteger(b.version) && b.version > 0 && b.version < 1000 ? b.version : 1;
        const had = await db.prepare('SELECT 1 FROM person_confirmations WHERE user_id = ? AND kind = ?').get(req.user.id, kind);
        if (!had) {
            const n = await db.prepare('SELECT COUNT(*) AS n FROM person_confirmations WHERE user_id = ?').get(req.user.id);
            if (Number(n && n.n) >= MAX_KINDS) return bad(res, 409, `A person keeps at most ${MAX_KINDS} confirmations; withdraw one first.`);
        }
        await db.prepare(`INSERT INTO person_confirmations (user_id, kind, confirmed_at, version, site) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (user_id, kind) DO UPDATE SET confirmed_at = EXCLUDED.confirmed_at, version = EXCLUDED.version, site = EXCLUDED.site`).run(req.user.id, kind, at, version, site);
        await audit(db, req.user, 'confirmation.confirmed', { kind, version, site });
        res.set('Cache-Control', 'no-store').json({ kind, confirmed: true, confirmed_at: at });
    });

    r.delete('/:kind', requireAuth, async (req, res) => {
        const db = req.app.locals.db;
        const kind = kindOf(req);
        if (!KIND_RE.test(kind)) return bad(res, 400, 'No such kind.');
        if (kind === 'adult') {
            await db.prepare('UPDATE users SET adult_confirmed_at = NULL, updated_at = ? WHERE id = ?').run(now(), req.user.id);
            await audit(db, req.user, 'adult.withdrawn', { via: 'confirmations' });
        } else {
            await db.prepare('DELETE FROM person_confirmations WHERE user_id = ? AND kind = ?').run(req.user.id, kind);
            await audit(db, req.user, 'confirmation.withdrawn', { kind });
        }
        res.set('Cache-Control', 'no-store').json({ kind, confirmed: false });
    });
    return r;
}

module.exports = { router, list, KIND_RE, MAX_KINDS };
