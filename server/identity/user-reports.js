'use strict';
/**
 * User reports (ask 287): "Report" on the user card. A signed-in person reports another
 * person with a reason; staff read the queue. Reports never resolve themselves — a staff
 * decision lives in the moderation audit log (server/admin/moderation-audit.js), and the
 * report's status only records whether staff have looked.
 *
 * user_reports holds one row per filing (reporter, target, reason, detail, status). Filing
 * twice about the same person while the first is still open returns the open one instead
 * of a duplicate. Nobody reports themselves, and guests report nothing.
 *
 *   POST   /api/v1/me/reports                   file (201 new, 200 already open)
 *                                               { target, reason, detail } about a person, or
 *                                               { site, reason, detail, page_url, help_ticket }
 *                                               about an OpenVibe site (plan 110, only when
 *                                               NETWORK_SITE_SAFETY_REPORTS is on)
 *   GET    /api/v1/staff/user-reports           the queue for staff holding
 *                                               staff.moderation.logs (newest first,
 *                                               ?status=open&target=usr_…&kind=person|site&limit=)
 *   GET    /api/v1/staff/user-reports/names     the same staff: the usernames of the people
 *                                               in reports (?subjects=usr_…,usr_…), for the
 *                                               admin panel's User reports tab
 *
 * A site report (plan 110) is the footer's "Report a problem" on a safety matter: OpenVibe.Help
 * sends it on with the person's own token, so it lands in this same queue and the same
 * anonymous intake count the public transparency counts read. It names a site instead of a
 * person; the page URL is kept as text and never fetched.
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { http, staff } = require('openvibe-contracts');
const { staffClaims } = require('../auth/staff-claims');
const { findTarget } = require('./blocks');
const { OWNED_ZONES, MANIFEST_HOSTS } = require('../auth/sso-owned');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const REASONS = new Set(['spam', 'harassment', 'impersonation', 'explicit', 'scam', 'other']);
const STATUSES = new Set(['open', 'reviewed', 'dismissed']);
const MAX_DETAIL = 2000;
const KINDS = new Set(['person', 'site']);
const TICKET_RE = /^tkt_[0-9A-HJKMNP-TV-Z]{26}$/;
const MAX_PAGE_URL = 500;

/** Site reports (plan 110) are taken only when NETWORK_SITE_SAFETY_REPORTS is on. Off by default. */
const siteReportsEnabled = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env.NETWORK_SITE_SAFETY_REPORTS || ''));

class ReportError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}

function ensureSchema(db) { /* the schema is migrations/NNNN_*.sql (plan T2); nothing is created at runtime */ }

/** The person a value names, with report-shaped errors (blocks.findTarget raises blocks.*). */
async function target(db, key) {
    try {
        return await findTarget(db, key);
    } catch (err) {
        if (err && err.code === 'blocks.guest') throw new ReportError(400, 'user_reports.guest', 'guests cannot be reported');
        throw err;
    }
}

/** The signed-in person as a reporter, or a ReportError. */
async function meOf(db, user) {
    if (!user || user.is_anon) throw new ReportError(403, 'user_reports.guest', 'sign in with an account to report people');
    const sid = await require('./subjects').ensureUserSubject(db, user);
    if (!SUBJECT_RE.test(String(sid || ''))) throw new ReportError(403, 'user_reports.guest', 'sign in with an account to report people');
    return sid;
}

/**
 * A JSON field as text, or a 400 under `code`: an object or array is refused here instead of reaching String(), where
 * {"toString":1} threw and the filing answered 500.
 */
const textOf = (value, code, what) => {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    throw new ReportError(400, code, `${what} must be text`);
};

const cleanReason = (value) => {
    const r = textOf(value, 'user_reports.reason', 'reason').trim().toLowerCase();
    if (!REASONS.has(r)) throw new ReportError(400, 'user_reports.reason', `reason must be one of ${[...REASONS].join(', ')}`);
    return r;
};
const cleanDetail = (value) => {
    // PostgreSQL text holds no NUL: it is dropped here instead of failing the insert with a 500.
    const d = textOf(value, 'user_reports.detail', 'detail').replace(/\u0000/g, '').trim().slice(0, MAX_DETAIL);
    return d;
};

/**
 * An OpenVibe site's host ('openvibe.live'), or a ReportError: an owned zone itself or a host a service's manifest
 * lists, exactly. Never a tenant's site, any other host, or a made-up subdomain of an owned zone: one open report per
 * person and site holds only while the sites are a fixed list, so prefixing 'a1.', 'a2.'… cannot open report after
 * report, each counted in the public counts.
 */
const SITES = new Set([...OWNED_ZONES, ...MANIFEST_HOSTS]);
const cleanSite = (value) => {
    const h = textOf(value, 'user_reports.site', 'site').trim().toLowerCase();
    if (!/^[a-z0-9.-]{3,120}$/.test(h) || !SITES.has(h)) throw new ReportError(400, 'user_reports.site', 'site must be an OpenVibe site, for example openvibe.live');
    return h;
};
/** The page as typed, http(s) only, or null. Kept as text; this service never fetches it. */
const cleanPageUrl = (value) => {
    const s = textOf(value, 'user_reports.page_url', 'page_url').trim();
    if (!s) return null;
    let u = null;
    try { u = new URL(s); } catch { /* refused below */ }
    // Kept as typed, so a control character (a NUL fails the insert) is refused rather than stored.
    if (!u || !/^https?:$/.test(u.protocol) || s.length > MAX_PAGE_URL || /[\u0000-\u001f\u007f]/.test(s)) throw new ReportError(400, 'user_reports.page_url', `page_url must be an http(s) address of at most ${MAX_PAGE_URL} characters`);
    return s;
};
const cleanTicket = (value) => {
    if (value == null || value === '') return null;
    const t = textOf(value, 'user_reports.help_ticket', 'help_ticket');
    if (!TICKET_RE.test(t)) throw new ReportError(400, 'user_reports.help_ticket', 'help_ticket must be a tkt_ id');
    return t;
};

const view = (r) => ({
    id: r.id, kind: r.site ? 'site' : 'person', reporter: r.reporter_subject, target: r.target_subject || null, site: r.site || null,
    page_url: r.page_url || null, help_ticket: r.help_ticket || null,
    reason: r.reason, detail: r.detail || '', status: r.status, created_at: r.created_at, updated_at: r.updated_at,
});

/**
 * The anonymous intake count the public transparency counts read (plan 110): month and reason only, in the filing's
 * transaction, kept when an account is erased, so a finished month's published counts never move afterwards.
 */
const countIntake = (db, row) => db.prepare(`INSERT INTO user_report_intake (month, reason, n) VALUES (substr(?, 1, 7), ?, 1)
    ON CONFLICT (month, reason) DO UPDATE SET n = user_report_intake.n + 1`).run(row.created_at, row.reason);

/** File a report, or return the still-open one for the pair. → { report, created } */
async function file(db, reporter, targetSubject, reason, detail) {
    if (!SUBJECT_RE.test(String(reporter)) || !SUBJECT_RE.test(String(targetSubject))) throw new ReportError(400, 'user_reports.bad_subject', 'reports are between usr_ subjects');
    if (reporter === targetSubject) throw new ReportError(400, 'user_reports.self', 'you cannot report yourself');
    return await db.tx(async () => {
        const open = () => db.prepare(`SELECT * FROM user_reports WHERE reporter_subject = ? AND target_subject = ? AND status = 'open'
            ORDER BY id DESC LIMIT 1`).get(reporter, targetSubject);
        const found = await open();
        if (found) return { report: view(found), created: false };
        // The partial unique index turns a concurrent double filing into one row: the loser reads
        // the winner's report back instead of creating a duplicate.
        const row = await db.prepare(`INSERT INTO user_reports (reporter_subject, target_subject, reason, detail)
            VALUES (?, ?, ?, ?) ON CONFLICT (reporter_subject, target_subject) WHERE status = 'open' DO NOTHING RETURNING *`)
            .get(reporter, targetSubject, reason, detail);
        if (row) {
            await countIntake(db, row);
            return { report: view(row), created: true };
        }
        const raced = await open();
        return { report: view(raced), created: false };
    });
}

/**
 * File a safety report about an OpenVibe site into the same queue and intake count (plan 110), or return the
 * reporter's still-open one about that site. → { report, created }
 */
async function fileAboutSite(db, reporter, site, reason, detail, { pageUrl = null, helpTicket = null } = {}) {
    if (!SUBJECT_RE.test(String(reporter))) throw new ReportError(400, 'user_reports.bad_subject', 'reports are from usr_ subjects');
    return await db.tx(async () => {
        const open = () => db.prepare(`SELECT * FROM user_reports WHERE reporter_subject = ? AND site = ? AND status = 'open'
            ORDER BY id DESC LIMIT 1`).get(reporter, site);
        const found = await open();
        if (found) return { report: view(found), created: false };
        const row = await db.prepare(`INSERT INTO user_reports (reporter_subject, site, reason, detail, page_url, help_ticket)
            VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (reporter_subject, site) WHERE status = 'open' AND site IS NOT NULL DO NOTHING RETURNING *`)
            .get(reporter, site, reason, detail, pageUrl, helpTicket);
        if (row) {
            await countIntake(db, row);
            return { report: view(row), created: true };
        }
        return { report: view(await open()), created: false };
    });
}

/** Whether `reporter` has an open report about `targetSubject`. */
async function hasOpen(db, reporter, targetSubject) {
    return !!await db.prepare(`SELECT 1 FROM user_reports WHERE reporter_subject = ? AND target_subject = ? AND status = 'open' LIMIT 1`)
        .get(String(reporter), String(targetSubject));
}

/** The staff queue, newest first: people and sites together. Filters: status (default open), target subject, kind. */
async function listForStaff(db, { status = 'open', target = null, kind = null, limit = 50 } = {}) {
    if (!STATUSES.has(status)) throw new ReportError(400, 'user_reports.status', `status must be one of ${[...STATUSES].join(', ')}`);
    if (target !== null && !SUBJECT_RE.test(String(target))) throw new ReportError(400, 'user_reports.bad_subject', 'target must be a usr_ subject id');
    const n = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const where = ['status = ?'];
    const args = [status];
    if (target !== null) { where.push('target_subject = ?'); args.push(String(target)); }
    if (kind !== null && !KINDS.has(kind)) throw new ReportError(400, 'user_reports.kind', 'kind must be person or site');
    if (kind === 'person') where.push('site IS NULL');
    if (kind === 'site') where.push('site IS NOT NULL');
    args.push(n);
    return (await db.prepare(`SELECT * FROM user_reports WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args)).map(view);
}

const MAX_NAMES = 200;

/**
 * The usernames of accounts that are a reporter or a target in some report, for the staff page. Only those: the page
 * may not become a lookup of any account. A deleted or merged account has no name here, so the page says it is gone.
 */
async function namesOf(db, subjects) {
    const list = [...new Set((Array.isArray(subjects) ? subjects : []).map(String))];
    if (list.length > MAX_NAMES) throw new ReportError(400, 'user_reports.too_many', `at most ${MAX_NAMES} subjects`);
    if (list.some((s) => !SUBJECT_RE.test(s))) throw new ReportError(400, 'user_reports.bad_subject', 'subjects must be usr_ subject ids');
    if (!list.length) return {};
    const marks = list.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT u.subject_id, u.username FROM users u
        WHERE u.subject_id IN (${marks}) AND u.deleted_at IS NULL AND u.merged_into IS NULL
        AND EXISTS (SELECT 1 FROM user_reports r WHERE r.reporter_subject = u.subject_id OR r.target_subject = u.subject_id)`).all(...list);
    const out = {};
    for (const r of rows) if (r.username) out[r.subject_id] = r.username;
    return out;
}

function userRouter(requireAuth, { siteReports = siteReportsEnabled() } = {}) {
    const router = express.Router();
    router.use(http.middleware());
    const send = async (req, res, fn) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        try { return await fn(req.app.locals.db); } catch (err) {
            if (err instanceof ReportError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            console.error('[UserReports]', err.message);
            return http.sendProblem(res, 500, 'user_reports.failed', { detail: 'the report could not be filed', ctx: req.ov });
        }
    };

    router.post('/', requireAuth, express.json({ limit: '16kb' }), async (req, res) => await send(req, res, async (db) => {
        const me = await meOf(db, req.user);
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        if (siteReports && body.site != null && body.target == null) {
            const out = await fileAboutSite(db, me, cleanSite(body.site), cleanReason(body.reason), cleanDetail(body.detail),
                { pageUrl: cleanPageUrl(body.page_url), helpTicket: cleanTicket(body.help_ticket) });
            return res.status(out.created ? 201 : 200).json({ created: out.created, report: out.report });
        }
        const u = await target(db, body.target);
        if (!u) throw new ReportError(404, 'user_reports.unknown_person', 'no such person');
        if (u.is_anon) throw new ReportError(400, 'user_reports.guest', 'guests cannot be reported');
        if (u.subject_id === me) throw new ReportError(400, 'user_reports.self', 'you cannot report yourself');
        const out = await file(db, me, u.subject_id, cleanReason(body.reason), cleanDetail(body.detail));
        res.status(out.created ? 201 : 200).json({ created: out.created, report: out.report });
    }));

    return router;
}

/** GET /api/v1/staff/user-reports[/names] (mount behind requireAuth; the capability check is inside, once for both). */
function staffRouter() {
    const router = express.Router();
    router.use(http.middleware());
    const staffOnly = (detail, fn) => async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        try {
            if (!req.user || !staff.can(staffClaims(req.user), 'staff.moderation.logs')) {
                return http.sendProblem(res, 403, 'user_reports.forbidden', { detail: 'staff.moderation.logs required', ctx: req.ov });
            }
            res.json(await fn(req, req.app.locals.db));
        } catch (err) {
            if (err instanceof ReportError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            console.error('[UserReports]', err.message);
            return http.sendProblem(res, 500, 'user_reports.failed', { detail, ctx: req.ov });
        }
    };
    router.get('/', staffOnly('the queue could not be read', async (req, db) => ({
        reports: await listForStaff(db, { status: req.query.status, target: req.query.target || null, kind: req.query.kind || null, limit: req.query.limit }),
    })));
    router.get('/names', staffOnly('the names could not be read', async (req, db) => ({
        names: await namesOf(db, String(req.query.subjects || '').split(',').filter(Boolean)),
    })));
    return router;
}

module.exports = { REASONS, STATUSES, ReportError, ensureSchema, file, fileAboutSite, siteReportsEnabled, hasOpen, listForStaff, namesOf, userRouter, staffRouter };
