'use strict';
/**
 * /internal/identity/* — subject resolution for first-party services (behind a service token,
 * mounted by server/internal/routes.js). Errors are RFC 9457 problems (errors.problem@1).
 *
 *   GET  /internal/identity/resolve?subject_id=usr_...
 *   GET  /internal/identity/resolve?system=live&type=user&id=123
 *   GET  /internal/identity/resolve?username=alex      (a person's current name, any case: an owner adding @alex)
 *   GET  /internal/identity/resolve?legacy_username=alex (a previously issued bare link only; never combine selectors)
 *   …&trust=1                                          adds privacy-limited account or guest `trust` signals
 *   POST /internal/identity/legacy-map   { entries: [{ network_user_id | subject_id, source_system, source_type, source_id, verified? }] }
 */
const express = require('express');
const { http, ids } = require('openvibe-contracts');
const subjects = require('./subjects');
const { resolveLegacyLink } = require('./usernames');
const { trustSignals } = require('./trust');

const router = express.Router();
router.use(http.middleware());
const MAX_ENTRIES = 1000;
const couponsQa = (req) => req.principal?.sub === 'svc:coupons';

router.get('/resolve', async (req, res) => {
    const db = req.app.locals.db;
    const q = req.query;
    if (Object.hasOwn(q, 'legacy_username')) {
        res.set('Cache-Control', 'no-store');
        if (Object.keys(q).length !== 1 || typeof q.legacy_username !== 'string') {
            return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'pass only one legacy_username', ctx: req.ov });
        }
        try {
            const link = await resolveLegacyLink(db, q.legacy_username);
            if (link) return res.json(link);
            return http.sendProblem(res, 404, 'identity.subject_not_found', { detail: 'no subject for that id', ctx: req.ov });
        } catch {
            // Old schema or unavailable authority: never retry as a fresh username.
            return http.sendProblem(res, 503, 'identity.unavailable', { detail: 'identity unavailable', ctx: req.ov });
        }
    }
    if (!q.subject_id && !(q.system && q.id) && !q.username) {
        return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'pass subject_id, username, or system + id (+ type, default user)', ctx: req.ov });
    }
    const out = q.username
        ? await subjects.resolveUsername(db, String(q.username))
        : await subjects.resolve(db, { subject_id: q.subject_id, source_system: q.system, source_type: q.type || 'user', source_id: q.id });
    if (!out) return http.sendProblem(res, 404, 'identity.subject_not_found', { detail: 'no subject for that id', ctx: req.ov });
    // Plan E5: account and guest trust facts, only when asked. Existing projections stay unchanged by default.
    if (String(q.trust || '') === '1' && out.subject && ['user', 'guest'].includes(out.subject.type)) {
        out.trust = await trustSignals(db, out.subject.id);
    }
    res.set('Cache-Control', 'no-store').json(out);
});

/**
 * POST /internal/identity/resolve-batch
 *   { subject_ids: [...] }  or  { system, type = 'user', ids: [...] }   (max 500)
 *   -> { results: { <subject_id | id>: projection | null } }
 * Used by services that show authors (Community pastes) and by importers mapping legacy ids.
 */
/**
 * GET /internal/identity/test-subjects
 *   -> { subjects: [identity.subject-projection@1] }
 * The probe and test accounts (users.is_test), so a service can leave them out of a public member list, feed or
 * leaderboard without asking about everyone. Small by design; services cache it and refresh on a timer.
 */
router.get('/test-subjects', async (req, res) => {
    const db = req.app.locals.db;
    if (couponsQa(req)) return res.set('Cache-Control', 'no-store').json({ subjects: await subjects.qaProjections(db) });
    res.json({ subjects: await subjects.testProjections(db) });
});

router.post('/resolve-batch', express.json({ limit: '256kb' }), async (req, res) => {
    const db = req.app.locals.db;
    const b = req.body || {};
    const bySubject = Array.isArray(b.subject_ids);
    const list = bySubject ? b.subject_ids : Array.isArray(b.ids) ? b.ids : null;
    if (!list || !list.length) return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'subject_ids or system + ids required', ctx: req.ov });
    if (list.length > 500) return http.sendProblem(res, 413, 'identity.too_many_entries', { detail: 'at most 500 per call', ctx: req.ov });
    if (couponsQa(req)) {
        res.set('Cache-Control', 'no-store');
        if (!bySubject || !list.every((id) => ids.isSubjectId('user', id))) {
            return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'pass user subject_ids for QA classification', ctx: req.ov });
        }
        const projections = new Map((await subjects.qaProjections(db, list)).map((p) => [p.subject.id, p]));
        return res.json({ results: Object.fromEntries(list.map((id) => [id, projections.get(id) || null])) });
    }
    if (!bySubject && typeof b.system !== 'string') return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'system is required with ids', ctx: req.ov });
    const results = await subjects.resolveBatch(db, bySubject
        ? { subject_ids: list }
        : { source_system: b.system, source_type: String(b.type || 'user'), source_ids: list });
    res.set('Cache-Control', 'no-store');
    res.json({ results });
});

router.post('/legacy-map', express.json({ limit: '512kb' }), async (req, res) => {
    const entries = req.body && req.body.entries;
    if (!Array.isArray(entries) || !entries.length) {
        return http.sendProblem(res, 400, 'identity.bad_request', { detail: 'entries must be a non-empty array', ctx: req.ov });
    }
    if (entries.length > MAX_ENTRIES) {
        return http.sendProblem(res, 413, 'identity.too_many_entries', { detail: `at most ${MAX_ENTRIES} entries per call`, ctx: req.ov });
    }
    res.json(await subjects.upsertLegacy(req.app.locals.db, entries));
});

module.exports = router;
