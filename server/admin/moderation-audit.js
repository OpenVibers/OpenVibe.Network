'use strict';
const cache = require('openvibe-shared/cache-policy');
/**
 * The network's moderation audit log (ADR-022): every staff action any service reports as an event,
 * in one place staff can read. Enforcement stays with each owner; this only records.
 *
 *   chat.moderation.action       chat moderation (Chat, and Live's chat bridge)
 *   live.moderation.action       Live's staff actions outside chat: bans, force-ended streams, admin deletions
 *   community.moderation.action  staff actions on other people's content in Community
 *   space.moderation.action      staff actions on forum threads and posts in Space
 *   tips.interaction.moderated   a paid message filtered, held, hidden or restored
 *   billing.staff.action         a staff money action in the Billing console
 *   <service>.moderation.action  common.moderation-action@1 (Contracts 0.53.0) from tools, games, wiki,
 *                                blog, news, reviews, deals, coupons, trade and services: a staff or
 *                                moderator action on someone else's content there; the service is the
 *                                event's prefix
 *
 * Rows are written by the Events consumer (server/notifications/events-consumer.js) inside its inbox
 * transaction, so a redelivery records nothing twice. GET /api/v1/staff/moderation-audit lists them for
 * staff holding staff.moderation.logs (global moderators and admins), newest first, filtered by
 * service, action, actor, target and a since/until range, paged by `before` (the last row's id);
 * `format=csv` exports up to 5,000 matching rows.
 */
const express = require('express');
const { staff } = require('openvibe-contracts');
const { staffClaims } = require('../auth/staff-claims');

// Producers whose event is common.moderation-action@1 (action, target { type, id, owner_subject }, actor_subject, reason, details).
const COMMON_SERVICES = Object.freeze(['media', 'tools', 'games', 'wiki', 'blog', 'news', 'reviews', 'deals', 'coupons', 'trade', 'services']);
const TOPICS = Object.freeze(['chat.moderation.action', 'live.moderation.action', 'community.moderation.action', 'space.moderation.action', 'tips.interaction.moderated', 'billing.staff.action',
    ...COMMON_SERVICES.map((svc) => `${svc}.moderation.action`)]);
const str = (v, n) => (v == null || v === '' ? null : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, n));
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const json = (v) => { const s = JSON.stringify(obj(v)); return s.length > 4000 ? JSON.stringify({ truncated: true }) : s; };

function ensure(db) { /* the schema is migrations/NNNN_*.sql (plan T2); nothing is created at runtime */ }

/** One envelope → one audit row (or null when it is not an audit event). No I/O. */
function rowOf(event) {
    const p = obj(event && event.payload);
    const actor = obj(event && event.actor);
    const actorId = actor.type === 'user' ? actor.id : null;
    const base = { event_id: event.event_id, occurred_at: str(event.occurred_at || event.timestamp, 40) || new Date().toISOString() };
    switch (event.event_type) {
        case 'chat.moderation.action':
        case 'live.moderation.action': {
            const d = obj(p.details);
            return { ...base, service: event.event_type === 'live.moderation.action' ? 'live' : 'chat', action: str(p.action_type, 64) || 'unknown', actor_subject: str(p.actor_subject || actorId, 64),
                target_type: p.target_subject || p.target_user_id ? 'user' : null, target_id: str(p.target_subject || p.target_user_id, 128), target_subject: str(p.target_subject, 64),
                scope: str(`${p.scope_type || 'site'}${p.scope_id != null ? `:${p.scope_id}` : ''}`, 128), reason: str(d.reason, 500), details: json(d) };
        }
        case 'community.moderation.action':
        case 'space.moderation.action': {
            const t = obj(p.target);
            return { ...base, service: event.event_type.split('.')[0], action: str(p.action, 64) || 'unknown', actor_subject: str(p.actor_subject || actorId, 64),
                target_type: str(t.type, 32), target_id: str(t.id, 200), target_subject: str(t.owner_subject, 64), scope: null, reason: str(p.reason, 500), details: json(p.details) };
        }
        case 'tips.interaction.moderated': {
            const c = obj(p.creator);
            return { ...base, service: 'tips', action: `interaction.${str(p.action, 32) || 'unknown'}`, actor_subject: null,
                target_type: 'interaction', target_id: str(p.interaction_id, 64), target_subject: str(c.id, 64), scope: str(`by:${p.by || 'unknown'}`, 64), reason: null,
                details: json({ moderation_state: p.moderation_state, cancelled_effects: p.cancelled_effects }) };
        }
        case 'media.moderation.action':
        case 'tools.moderation.action':
        case 'games.moderation.action':
        case 'wiki.moderation.action':
        case 'blog.moderation.action':
        case 'news.moderation.action':
        case 'reviews.moderation.action':
        case 'deals.moderation.action':
        case 'coupons.moderation.action':
        case 'trade.moderation.action':
        case 'services.moderation.action': {
            const t = obj(p.target);
            return { ...base, service: event.event_type.split('.')[0], action: str(p.action, 64) || 'unknown', actor_subject: str(p.actor_subject || actorId, 64),
                target_type: str(t.type, 40), target_id: str(t.id, 200), target_subject: str(t.owner_subject, 64), scope: null, reason: str(p.reason, 500), details: json(p.details) };
        }
        case 'billing.staff.action': {
            const t = obj(p.target);
            return { ...base, service: 'billing', action: str(p.action, 64) || 'unknown', actor_subject: str(actorId, 64),
                target_type: str(t.type, 32), target_id: str(t.id, 200), target_subject: null, scope: null, reason: str(p.reason, 500), details: json(p.detail) };
        }
        default: return null;
    }
}

function createModerationAudit(db) {
    ensure(db);
    const ins = db.prepare(`INSERT INTO moderation_audit (event_id, service, action, actor_subject, target_type, target_id, target_subject, scope, reason, details, occurred_at)
        VALUES (@event_id, @service, @action, @actor_subject, @target_type, @target_id, @target_subject, @scope, @reason, @details, @occurred_at) ON CONFLICT DO NOTHING`);

    /** Inside the consumer's inbox transaction: 'recorded' or an 'ignored:*' outcome. */
    async function record(event) {
        const row = rowOf(event);
        if (!row) return 'ignored:type';
        return (await ins.run(row)).changes ? 'recorded' : 'ignored:duplicate';
    }

    async function list({ service = null, action = null, actor = null, target = null, since = null, until = null, before = null, limit = 50, max = 200 } = {}) {
        const where = [];
        const args = [];
        const day = (v) => { const d = new Date(String(v || '')); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
        if (service) { where.push('service = ?'); args.push(String(service)); }
        if (action) { where.push('action = ?'); args.push(String(action).slice(0, 64)); }
        if (day(since)) { where.push('occurred_at >= ?'); args.push(day(since)); }
        if (day(until)) { where.push('occurred_at < ?'); args.push(day(until)); }
        if (actor) { where.push('actor_subject = ?'); args.push(String(actor)); }
        if (target) { where.push('(target_id = ? OR target_subject = ?)'); args.push(String(target), String(target)); }
        const b = parseInt(before, 10);
        if (Number.isFinite(b) && b > 0) { where.push('id < ?'); args.push(b); }
        const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), max);
        const rows = await db.prepare(`SELECT * FROM moderation_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).all(...args, n + 1);
        const more = rows.length > n;
        const items = rows.slice(0, n).map((r) => ({ ...r, details: (() => { try { return JSON.parse(r.details); } catch { return {}; } })() }));
        // Who did it and to whom, by name (plan §K.2, readable activity; 11-29: the log showed usr_… ids): the people
        // Network knows, in one lookup. An id that is not a person here keeps no name.
        const subjects = [...new Set(items.flatMap((r) => [r.actor_subject, r.target_subject]).filter((s) => /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(s || ''))))];
        const names = new Map();
        if (subjects.length) {
            const found = await db.prepare(`SELECT subject_id, username FROM users WHERE subject_id IN (${subjects.map(() => '?').join(', ')})`).all(...subjects);
            for (const u of found) names.set(u.subject_id, u.username);
        }
        for (const r of items) {
            r.actor_name = names.get(r.actor_subject) || null;
            r.target_name = names.get(r.target_subject) || null;
        }
        return { items, next: more && items.length ? items[items.length - 1].id : null };
    }

    /** Express router for GET /api/v1/staff/moderation-audit (mount behind requireAuth). */
    function router() {
        const r = express.Router();
        r.get('/', async (req, res) => {
            if (!req.user || !staff.can(staffClaims(req.user), 'staff.moderation.logs')) return res.status(403).json({ error: 'forbidden', detail: 'staff.moderation.logs required' });
            res.set('Cache-Control', cache.htmlHeaders({ private: true }));
            const filters = { service: req.query.service, action: req.query.action, actor: req.query.actor, target: req.query.target, since: req.query.since, until: req.query.until };
            if (req.query.format === 'csv') {
                const { items } = await list({ ...filters, limit: CSV_MAX, max: CSV_MAX });
                res.set('Content-Disposition', `attachment; filename="moderation-audit-${new Date().toISOString().slice(0, 10)}.csv"`);
                return res.type('text/csv').send(toCsv(items));
            }
            res.json(await list({ ...filters, before: req.query.before, limit: req.query.limit }));
        });
        return r;
    }

    return { record, list, router, TOPICS };
}

const CSV_MAX = 5000;
const CSV_COLUMNS = ['id', 'occurred_at', 'service', 'action', 'actor_subject', 'target_type', 'target_id', 'target_subject', 'scope', 'reason', 'details'];
// A cell starting with = + - @ is text, not a formula, when the file is opened in a spreadsheet.
const cell = (v) => {
    let s = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function toCsv(items) {
    return [CSV_COLUMNS.join(','), ...items.map((r) => CSV_COLUMNS.map((k) => cell(r[k])).join(','))].join('\r\n') + '\r\n';
}

module.exports = { createModerationAudit, rowOf, toCsv, TOPICS };
