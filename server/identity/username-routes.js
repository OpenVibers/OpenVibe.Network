'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const names = require('./usernames');
const { ensureUserSubject } = require('./subjects');
const p = names.policy();
const limit = (max, byUser = false, windowMs = 60000) => rateLimit({
    max, windowMs, standardHeaders: true, legacyHeaders: false,
    ...(byUser ? { keyGenerator: req => String(req.user.id) } : {}),
    message: { status: 429, code: 'username.rate_limited', error: 'Too many requests. Try again later.' },
});
const registerLimit = limit(p.registrations_per_hour, false, 3600000);

function guard(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    const claims = req.tokenClaims;
    if (!claims || claims.typ || claims.actor_type || (claims.client_id && claims.client_id !== 'my') ||
        req.user?.is_anon || req.user?.deleted_at || req.user?.merged_into) {
        return res.status(403).json({ status: 403, code: 'username.session', error: 'A personal Network session is required.' });
    }
    if (req.method !== 'GET') {
        if (!req.is('application/json') || !req.body || Array.isArray(req.body)) {
            return res.status(415).json({ status: 415, code: 'username.json', error: 'JSON required.' });
        }
        // Cookies can authorize only the issuer itself. The account hub sends a bearer, never a cross-site cookie.
        const bearer = /^Bearer [^\s]+$/.test(req.headers.authorization || '');
        const origin = req.headers.origin;
        const issuer = new URL(req.app.locals.config.jwt.issuer).origin;
        if ((!bearer && (!origin || req.headers['sec-fetch-site'] === 'cross-site')) ||
            (origin && origin !== issuer && !(bearer && origin === 'https://openvibe.my'))) {
            return res.status(403).json({ status: 403, code: 'username.origin', error: 'Open your account settings to make this change.' });
        }
    }
    next();
}
const route = fn => async (req, res) => {
    try { res.json(await fn(req, req.app.locals.db)); }
    catch (e) { names.handleError(e, res); }
};
// `visit`: the names dealt to this browser's visit are free for it (name-deal.js), also in a rename.
const visitOf = req => require('./name-deal').visitOf(req);
function options(req, mode) {
    return { actorId: req.user.id, claims: req.tokenClaims, body: req.body, mode, visit: visitOf(req) };
}
function personal(requireAuth) {
    const r = express.Router();
    // names_dealt: the sign-up form deals its cards (name-deal.js, switch on); absent, the form is exactly as before.
    r.get('/policy', async (req, res) => {
        let dealt = false;
        try { dealt = await require('./name-deal').mode(req.app.locals.db) === 'on'; } catch { /* the form as before */ }
        res.json(dealt ? { ...names.publicFields, names_dealt: true } : names.publicFields);
    });
    r.use(requireAuth, guard);
    r.get('/', route(async (req, db) => {
        await ensureUserSubject(db, req.user);
        const current = await names.status(db, req.user.id);
        const legacy = await db.prepare('SELECT legacy_value FROM username_legacy_display WHERE user_id = ? AND acknowledged_at IS NULL').get(req.user.id);
        return legacy ? { ...current, account_notice: { previous_display_name: legacy.legacy_value } } : current;
    }));
    r.get('/availability', limit(p.availability_per_minute * 2), limit(p.availability_per_minute, true),
        route((req, db) => names.availability(db, req.user, req.query.username, visitOf(req))));
    r.use(limit(p.writes_per_minute * 2), limit(p.writes_per_minute, true));
    r.post('/notice/dismiss', route(async (req, db) => {
        if (!req.user.subject_id || req.body.subject_id !== req.user.subject_id) {
            names.fail(409, 'account_mismatch', 'Your signed-in account changed.');
        }
        await db.prepare('UPDATE username_legacy_display SET acknowledged_at = ov_now() WHERE user_id = ? AND acknowledged_at IS NULL').run(req.user.id);
        return { ok: true, subject_id: req.user.subject_id };
    }));
    // The one-time made-up-name line on /my, pressed away (server/identity/made-up.js).
    r.post('/made-up/dismiss', route(async (req, db) => {
        if (!req.user.subject_id || req.body.subject_id !== req.user.subject_id) {
            names.fail(409, 'account_mismatch', 'Your signed-in account changed.');
        }
        return { ok: true, dismissed: await require('./made-up').dismiss(db, req.user.id), subject_id: req.user.subject_id };
    }));
    r.post('/', route(async (req, db) => {
        const done = await names.change(db, req.user.id, options(req, 'self'));
        // A name is chosen: the visit's other dealt names go back, and its first-sign-in cards are forgotten.
        await require('./name-deal').release(db, visitOf(req));
        return done;
    }));
    r.post('/recover', route((req, db) => names.change(db, req.user.id, options(req, 'recover'))));
    return r;
}
function staff(router) {
    const base = '/users/:id/username';
    const controls = [guard, limit(p.writes_per_minute, true), (req, res, next) => {
        if (!/^[1-9][0-9]{0,14}$/.test(req.params.id)) return res.status(400).json({ error: 'Invalid account.' });
        next();
    }];
    router.post(base + '/inspect', ...controls, route((req, db) => names.inspect(db, Number(req.params.id), {
        ...options(req, 'inspect'), reason: req.body.reason,
        before: Number.isSafeInteger(req.body.before) && req.body.before > 0 ? req.body.before : undefined,
    })));
    router.put(base, ...controls, route((req, db) => names.change(db, Number(req.params.id), options(req, 'admin'))));
    router.post(base + '/protection', ...controls, route((req, db) => names.change(db, Number(req.params.id), options(req, 'protection'))));
    router.post('/usernames/:name/restriction', guard, limit(p.writes_per_minute, true),
        route((req, db) => names.restrict(db, req.params.name, options(req, 'restriction'))));
}

module.exports = { personal, staff, guard, registerLimit };
