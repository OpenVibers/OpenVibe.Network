'use strict';

// ═══════════════════════════════════════════════════════════════
// openvibe.network — Internal Server-to-Server API (loopback only)
// First-party services resolve identities, move OpenCoins, push notifications and read
// shared data here. Every route checks the one capability it performs on a service token
// (identity/principals.js guard), and nothing else is accepted.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const router = express.Router();
const urlRegistry = require('../url-registry');
const wallet = require('../coins/wallet');

function getDb(req) { return req.app.locals.db; }
function getConfig(req) { return req.app.locals.config; }

// Set before a guard, so a refusal is not cached either.
const noStore = (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };

// ── The gate ────────────────────────────────────────────────
// Every route below checks the one capability it performs on a service token (principals.guard); nothing
// else gets in.
function requireServiceToken(req, res, next) {
    // Express mounts are case-insensitive, nginx locations are not: /INTERNAL/... would skip the
    // proxy's loopback-only `location /internal/` rule. Only the exact spelling is served.
    if (req.baseUrl !== '/internal') return res.status(404).json({ error: 'Not found' });
    if (!String(req.headers.authorization || '').startsWith('Bearer ')) {
        return require('openvibe-contracts').http.sendProblem(res, 401, 'token.missing', { detail: 'a service token is required' });
    }
    return next();
}
const principals = require('../identity/principals');
const forApp = (req) => (req.body && req.body.app_id !== undefined ? String(req.body.app_id) : undefined);
const forService = (req) => (req.body && req.body.service !== undefined ? String(req.body.service) : undefined);

// A service token may only map ids of its own system (svc:live -> source_system 'live').
function ownSourceSystem(req, res, next) {
    const p = req.principal;
    if (!p) return require('openvibe-contracts').http.sendProblem(res, 401, 'token.missing', { detail: 'a service token is required' });
    const self = String(p.sub).replace(/^svc:/, '');
    const entries = req.body && Array.isArray(req.body.entries) ? req.body.entries : [];
    if (entries.some(e => !e || String(e.source_system) !== self)) {
        return require('openvibe-contracts').http.sendProblem(res, 403, 'capability.owner_denied', { detail: `${p.sub} may only map ids whose source_system is '${self}'` });
    }
    next();
}

router.use(requireServiceToken);
require('../levels/routes').internalRoutes(router, principals);
router.use('/chat-app-links', principals.guard('identity.subject.resolve'), require('../chat-apps/links').internalRouter());
// Identity lookups accept a service token with identity.subject.resolve (or the key, as before).
router.get('/identity/resolve', principals.guard('identity.subject.resolve'));
router.post('/identity/resolve-batch', principals.guard('identity.subject.resolve'));
router.get('/identity/test-subjects', principals.guard('identity.subject.resolve'));
// Writing the legacy map is part of identity resolution (ADR-001; identity.subject.resolve takes
// identity.legacy-identity-map@1). TODO(contracts): a narrower identity.legacy_map.write capability.
router.post('/identity/legacy-map', principals.guard('identity.subject.resolve'), ownSourceSystem);
// The Exchange remake's uncensored tier: AI asks whether an account confirmed it is 18+ (server/identity/adult.js).
router.get('/identity/adult', principals.guard('identity.subject.resolve'), require('../identity/adult').internalAdult);
router.use('/identity', require('../identity/internal-routes'));

// ── Subject assertions (ADR-003, the 2026-11-06 amendment; plan H1) ───────────────────
// A first-party service hands over the person's own access token and gets back a 60-second
// Network-signed assertion naming the person, the service it was minted for and the audience it is
// for. Without the person's token nothing is signed: a service that knows a person's id cannot say
// the person allowed anything (that is the H1 narrowing of "the service vouches for its person").
router.post('/subject-assertions',
    express.json({ limit: '16kb' }),
    ...require('../identity/subject-assertions').subjectAssertionRouter());

// ── Project secrets (ADR-056) ────────────────────────────────
// A service the project granted a secret to signs with it (the value never leaves) or receives it for an origin the
// grant lists. network.secret.use is the door; the secret's own grant decides, and anything refused is 404.
router.post('/secrets/use', principals.guard('network.secret.use'), express.json({ limit: '1100kb' }), async (req, res) => {
    const { http } = require('openvibe-contracts');
    const secrets = require('../developer/secrets');
    res.set('Cache-Control', 'no-store');
    try {
        res.json(await secrets.use(getDb(req), req.principal, req.body || {}, { ctx: req.ov, config: getConfig(req) }));
    } catch (err) {
        if (err && err.status && err.code) return http.sendProblem(res, err.status, err.code, { detail: err.detail, ctx: req.ov });
        console.error('[secrets] use failed:', err && err.message ? err.message.slice(0, 200) : err);
        return http.sendProblem(res, 500, 'internal.error', { detail: 'unexpected error', ctx: req.ov });
    }
});

// ── Sync Linked Account ──────────────────────────────────────
// When a user connects their OpenVibe.Live or OpenVibe.Games account,
// the service reports the link here.
// A service token may only report links for its own service (svc:live -> service 'live').
router.post('/link-account', principals.guard('identity.subject.resolve', { ownApp: forService }), async (req, res) => {
    const { user_id, service, service_user_id, service_username, avatar_url } = req.body;
    if (!user_id || !service || !service_user_id) {
        return res.status(400).json({ error: 'user_id, service, and service_user_id required' });
    }

    const db = await getDb(req);
    await db.prepare(`
        INSERT INTO linked_accounts (user_id, service, service_user_id, service_username, linked_at)
        VALUES (?, ?, ?, ?, ov_now())
        ON CONFLICT(user_id, service) DO UPDATE SET
            service_user_id = ?,
            service_username = ?,
            linked_at = ov_now()
    `).run(user_id, service, service_user_id, service_username || null, service_user_id, service_username || null);

    // The site told us its own id for this account: record it against the canonical subject too, so
    // other services can resolve "<service> user N" without asking that site (Wave 1 legacy map).
    if (!String(service_user_id).startsWith('network:')) {
        try {
            const r = await require('../identity/subjects').upsertLegacy(db, [{ network_user_id: user_id, source_system: String(service), source_type: 'user', source_id: String(service_user_id), verified: true }]);
            if (r.conflicts.length) console.warn(`[Identity] ${service} user ${service_user_id} is already mapped to another subject; not repointed`);
        } catch (err) { console.warn('[Identity] legacy map from link-account failed:', err.message); }
    }

    // People set their picture on the site they use (usually Live). When the network account has none, adopt it,
    // so every other site shows the same face. Never overwrites a picture or name the user set here, and only
    // accepts https URLs on our own sites.
    try {
        const me = await db.prepare('SELECT avatar_url, display_name, username FROM users WHERE id = ?').get(user_id);
        if (me) {
            const svc = req.app.locals.avatarService;
            if (svc && avatar_url && !me.avatar_url) await svc.fromSite({ user_id, avatar_url, origin: service });
            // A linked service may contribute a picture, never rewrite Network's username capitalization.
        }
    } catch (err) { console.warn('[Internal] profile adopt failed:', err.message); }

    res.json({ success: true });
});

// ── A site changed someone's avatar (Live's avatar picker) ───
router.post('/user-avatar', principals.guard('network.avatar.write'), async (req, res) => {
    const svc = req.app.locals.avatarService;
    if (!svc) return res.status(503).json({ error: 'avatar service unavailable' });
    const r = await svc.fromSite(req.body || {});
    // avatar_url: the copied avatar object's address, so the site stores its own object rather than the source.
    res.status(r.status).json(r.error ? { error: r.error } : { ok: true, changed: r.changed, avatar_url: r.avatar_url || null });
});

// Service URLs only (no secrets). Secret-typed entries (DEPLOY_CLOUDFLARE_TOKEN) are left out: they are the
// owner's, not the services'.
router.get('/url-registry/resolved', principals.guard('network.registry.read'), async (req, res) => {
    try {
        const db = await getDb(req);
        const { URL_DEFINITIONS } = require('openvibe-shared/url-resolver');
        const { isSensitiveSettingKey } = require('../auth/owner-guard');
        const resolved = Object.fromEntries(Object.entries(await urlRegistry.getResolvedRegistry(db, process.env))
            .filter(([key]) => !((URL_DEFINITIONS[key] || {}).type === 'secret' || isSensitiveSettingKey(key))));
        res.json({ ok: true, registry: resolved });
    } catch (err) {
        res.status(500).json({ ok: false, error: err.message });
    }
});

// ═══════════════════════════════════════════════════════════════
// OpenCoins Wallet (server-to-server)
// Atomic database transactions with idempotency_key dedupe.
// Repeating a key returns the original result (no double-apply).
// user_id is ALWAYS the Network (SSO) user id.
// ═══════════════════════════════════════════════════════════════

function handleWalletError(res, err) {
    if (err instanceof wallet.WalletError) {
        return res.status(err.status).json(err.body);
    }
    console.error('[Internal] Wallet error:', err);
    return res.status(500).json({ error: 'wallet_internal_error' });
}

// ── GET /internal/coins/stats ────────────────────────────────
// Site-wide OpenCoins totals for public stat displays (OpenVibe.Live's home hero).
// Summing the whole ledger is cheap at our size but pointless to repeat per pageview,
// so the answer is held for a minute.
let _coinStats = { at: 0, data: null };
// Guarded by the ledger capability its caller (Live's home hero) holds. TODO(contracts): network.coins.read.
router.get('/coins/stats', principals.guard('network.coins.read'), async (req, res) => {
    try {
        if (_coinStats.data && Date.now() - _coinStats.at < 60_000) return res.json(_coinStats.data);
        const db = await getDb(req);
        const one = async (sql) => { try { const row = await db.prepare(sql).get(); return Number(row?.n ?? 0); } catch { return 0; } };
        const data = {
            earned: await one('SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0'),
            spent: await one('SELECT COALESCE(-SUM(delta), 0) AS n FROM coin_transactions WHERE delta < 0'),
            circulating: await one('SELECT COALESCE(SUM(balance), 0) AS n FROM wallets'),
            holders: await one('SELECT COUNT(*) AS n FROM wallets WHERE balance > 0'),
            transactions: await one('SELECT COUNT(*) AS n FROM coin_transactions'),
            // Rolling windows so the display can say whether the economy is speeding up. Same
            // shape the Live stats use: this seven days, and the seven before it.
            recent: {
                earned: {
                    w: await one("SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0 AND created_at >= datetime('now','-7 days')"),
                    pw: await one("SELECT COALESCE(SUM(delta), 0) AS n FROM coin_transactions WHERE delta > 0 AND created_at >= datetime('now','-14 days') AND created_at < datetime('now','-7 days')"),
                },
                spent: {
                    w: await one("SELECT COALESCE(-SUM(delta), 0) AS n FROM coin_transactions WHERE delta < 0 AND created_at >= datetime('now','-7 days')"),
                    pw: await one("SELECT COALESCE(-SUM(delta), 0) AS n FROM coin_transactions WHERE delta < 0 AND created_at >= datetime('now','-14 days') AND created_at < datetime('now','-7 days')"),
                },
                holders: {
                    w: await one("SELECT COUNT(DISTINCT user_id) AS n FROM coin_transactions WHERE created_at >= datetime('now','-7 days')"),
                    pw: await one("SELECT COUNT(DISTINCT user_id) AS n FROM coin_transactions WHERE created_at >= datetime('now','-14 days') AND created_at < datetime('now','-7 days')"),
                },
            },
        };
        _coinStats = { at: Date.now(), data };
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: String(err.message || err) });
    }
});

// ── POST /internal/coins/credit ──────────────────────────────
// Body: { user_id, app_id, amount (positive int), reason, ref?, idempotency_key }
// → { balance }
// User modules for services (token only; server/identity/modules.js).
require('../identity/modules').serviceRoutes(router, principals);

router.post('/coins/credit', principals.guard('network.coins.credit', { ownApp: forApp }), async (req, res) => {
    try {
        const { user_id, app_id, amount, reason, ref, idempotency_key } = req.body || {};
        const result = await wallet.credit(await getDb(req), { user_id, app_id, amount, reason, ref, idempotency_key });
        res.json({ balance: result.balance });
    } catch (err) {
        handleWalletError(res, err);
    }
});

// ── POST /internal/coins/debit ───────────────────────────────
// Same body → { balance }; insufficient funds → 409 { error: 'insufficient_funds', balance }
router.post('/coins/debit', principals.guard('network.coins.debit', { ownApp: forApp }), async (req, res) => {
    try {
        const { user_id, app_id, amount, reason, ref, idempotency_key } = req.body || {};
        const result = await wallet.debit(await getDb(req), { user_id, app_id, amount, reason, ref, idempotency_key });
        res.json({ balance: result.balance });
    } catch (err) {
        handleWalletError(res, err);
    }
});

// ── POST /internal/coins/transfer ────────────────────────────
// Body: { from_user_id, to_user_id, app_id, amount, reason, ref?, idempotency_key }
// → { from_balance, to_balance } (atomic)
router.post('/coins/transfer', principals.guard('network.coins.transfer', { ownApp: forApp }), async (req, res) => {
    try {
        const { from_user_id, to_user_id, app_id, amount, reason, ref, idempotency_key } = req.body || {};
        const result = await wallet.transfer(await getDb(req), { from_user_id, to_user_id, app_id, amount, reason, ref, idempotency_key });
        res.json({ from_balance: result.from_balance, to_balance: result.to_balance });
    } catch (err) {
        handleWalletError(res, err);
    }
});

// ═══════════════════════════════════════════════════════════════
// Cross-Service Notification Push
// Services call these to create notifications for users without
// needing direct DB access.
// ═══════════════════════════════════════════════════════════════

// ── Push Single Notification ─────────────────────────────────
// POST /internal/notifications/push
// Body: { user_id | subject, type, title, message, icon, sender_id, sender_name, sender_avatar, service, url, priority, category, rich_content, expires_at }
// A service that knows the person's canonical subject (usr_…) may name it instead of the numeric Network user id; the
// notification still belongs to that account. F1's consent request and Cam's event alerts use this.
router.post('/notifications/push', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });

    const { user_id, subject, ...data } = req.body;
    let recipient = user_id;
    if (recipient == null && subject != null) {
        const row = await getDb(req).prepare('SELECT id FROM users WHERE subject_id = ?').get(String(subject));
        if (!row) return res.status(404).json({ error: 'no such person' });
        recipient = row.id;
    }
    if (recipient == null) return res.status(400).json({ error: 'user_id or subject required' });

    try {
        const notification = await notifService.create({ user_id: recipient, ...data });
        if (!notification) return res.json({ ok: true, skipped: true, reason: 'User has category disabled' });
        res.json({ ok: true, notification });
    } catch (err) {
        console.error('[Internal] Notification push error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Push Bulk Notifications ──────────────────────────────────
// POST /internal/notifications/push-bulk
// Body: { user_ids: [] | subjects: [], type, title, message, ... }
// Keyed upsert/resolve (M28, network.notification-upsert-request@1): the same (recipient, key)
// is one row that updates in place. Same guard and namespace ownership as push.
function checkUpsertContract(res, body) {
    try {
        const v = require('openvibe-contracts').validate('network.notification-upsert-request@1', body);
        if (!v.valid) { res.status(400).json({ ok: false, error: 'invalid_request', detail: (v.errors || []).slice(0, 5) }); return false; }
        return true;
    } catch { return true; }   // the pinned contracts do not know the shape yet: service-side checks still apply
}

async function resolveRecipient(req, res) {
    const b = req.body || {};
    if (b.user_id != null) return Number(b.user_id);
    if (b.subject) {
        const u = await getDb(req).prepare('SELECT id FROM users WHERE subject_id = ?').get(String(b.subject));
        if (!u) { res.status(404).json({ ok: false, error: 'unknown_subject' }); return null; }
        return u.id;
    }
    res.status(400).json({ ok: false, error: 'user_id or subject is required' });
    return null;
}

router.post('/notifications/upsert', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });
    try {
        const recipient = await resolveRecipient(req, res);
        if (recipient == null) return;
        if (!checkUpsertContract(res, req.body || {})) return;
        const out = await notifService.upsert({ ...(req.body || {}), user_id: recipient });
        if (!out) return res.status(200).json({ ok: true, skipped: 'unavailable' });
        if (out.muted) return res.status(200).json({ ok: true, skipped: 'muted', key: req.body?.key });
        res.status(out.created ? 201 : 200).json({ ok: true, notification: out.notification, created: out.created });
    } catch (err) {
        if (err && err.status === 400) return res.status(400).json({ ok: false, error: 'bad_request', detail: err.message });
        console.error('[internal] POST /notifications/upsert error:', err);
        res.status(500).json({ ok: false, error: 'internal' });
    }
});

router.post('/notifications/resolve', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });
    try {
        const recipient = await resolveRecipient(req, res);
        if (recipient == null) return;
        if (!checkUpsertContract(res, req.body || {})) return;
        const b = req.body || {};
        const row = await notifService.resolve(recipient, b.key, { expires_at: b.expires_at || null });
        if (!row) return res.status(404).json({ ok: false, error: 'not_found', detail: 'no notification with that key for this recipient' });
        res.status(200).json({ ok: true, notification: row });
    } catch (err) {
        if (err && err.status === 400) return res.status(400).json({ ok: false, error: 'bad_request', detail: err.message });
        console.error('[internal] POST /notifications/resolve error:', err);
        res.status(500).json({ ok: false, error: 'internal' });
    }
});

// ── Push Bulk Notifications ──────────────────────────────────
// POST /internal/notifications/push-bulk
// Body: { user_ids: [] | subjects: [], type, title, message, ... }
// Keyed upsert/resolve (M28, network.notification-upsert-request@1): the same (recipient, key)
// is one row that updates in place. Same guard and namespace ownership as push.
async function resolveRecipient(req, res) {
    const b = req.body || {};
    if (b.user_id != null) return Number(b.user_id);
    if (b.subject) {
        const u = await db.prepare('SELECT id FROM users WHERE subject_id = ?').get(String(b.subject));
        if (!u) { res.status(404).json({ ok: false, error: 'unknown_subject' }); return null; }
        return u.id;
    }
    res.status(400).json({ ok: false, error: 'user_id or subject is required' });
    return null;
}

router.post('/notifications/upsert', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    try {
        const b = req.body || {};
        const recipient = await resolveRecipient(req, res);
        if (recipient == null) return;
        const checked = checkContract('network.notification-upsert-request@1', b);
        if (checked && !checked.valid) return res.status(400).json({ ok: false, error: 'invalid_request', detail: checked.errors });
        const out = await notificationService.upsert({ ...b, user_id: recipient });
        if (!out) return res.status(200).json({ ok: true, skipped: 'unavailable' });
        if (out.muted) return res.status(200).json({ ok: true, skipped: 'muted', key: b.key });
        res.status(out.created ? 201 : 200).json({ ok: true, notification: out.notification, created: out.created });
    } catch (err) {
        if (err && err.status === 400) return res.status(400).json({ ok: false, error: 'bad_request', detail: err.message });
        console.error('[internal] POST /notifications/upsert error:', err);
        res.status(500).json({ ok: false, error: 'internal' });
    }
});

router.post('/notifications/resolve', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    try {
        const b = req.body || {};
        const recipient = await resolveRecipient(req, res);
        if (recipient == null) return;
        const checked = checkContract('network.notification-upsert-request@1', b);
        if (checked && !checked.valid) return res.status(400).json({ ok: false, error: 'invalid_request', detail: checked.errors });
        const row = await notificationService.resolve(recipient, b.key, { expires_at: b.expires_at || null });
        if (!row) return res.status(404).json({ ok: false, error: 'not_found', detail: 'no notification with that key for this recipient' });
        res.status(200).json({ ok: true, notification: row });
    } catch (err) {
        if (err && err.status === 400) return res.status(400).json({ ok: false, error: 'bad_request', detail: err.message });
        console.error('[internal] POST /notifications/resolve error:', err);
        res.status(500).json({ ok: false, error: 'internal' });
    }
});

router.post('/notifications/push-bulk', principals.guard('network.notifications.push', { ownApp: forService }), async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });

    const { user_ids, subjects, ...data } = req.body;
    let recipients = user_ids;
    if (!Array.isArray(recipients) && Array.isArray(subjects)) {
        const lookup = getDb(req).prepare('SELECT id FROM users WHERE subject_id = ?');
        recipients = [];
        for (const subject of subjects.slice(0, 1000)) {
            const row = await lookup.get(String(subject));
            if (row) recipients.push(row.id);
        }
    }
    if (!Array.isArray(recipients) || recipients.length === 0) {
        return res.status(400).json({ error: 'user_ids or subjects array required' });
    }
    if (recipients.length > 1000) {
        return res.status(400).json({ error: 'Max 1000 user_ids per request' });
    }

    try {
        const results = await notifService.createBulk(recipients, data);
        res.json({ ok: true, sent: results.length, total: recipients.length });
    } catch (err) {
        console.error('[Internal] Bulk notification push error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ── Operator alerts (roadmap WS-H task 11) ───────────────────
// POST /internal/operator/alerts — network.operator-alerts-request@1 → network.operator-alerts-result@1.
// Host's relay (ovhost alerts relay) sends the complete set of alerts firing now; server/operator/alerts.js
// pages the owner when one opens, once a day while it stays open, and when it resolves. Token only.
router.post('/operator/alerts', principals.guard('network.operator.alert'), async (req, res) => {
    const contracts = require('openvibe-contracts');
    const v = contracts.validate('network.operator-alerts-request@1', req.body);
    if (!v.valid) return res.status(400).json({ error: 'The body does not match network.operator-alerts-request@1', details: (v.errors || []).slice(0, 5) });
    const notifService = req.app.locals.notificationService;
    const notify = notifService ? (userId, n) => notifService.create({ user_id: userId, ...n }) : null;
    const revise = notifService ? (userId, id, fields) => notifService.revise(id, userId, fields) : null;
    try {
        res.json(await require('../operator/alerts').receive(await getDb(req), req.body, { notify, revise }));
    } catch (err) {
        console.error('[Internal] Operator alerts error:', err.message);
        res.status(500).json({ error: 'Operator alerts failed' });
    }
});

// ── Mark Notifications Read by Type ──────────────────────────
// POST /internal/notifications/mark-read
// Body: { user_id, type, url_pattern? }
router.post('/notifications/mark-read', principals.guard('network.notifications.push'), async (req, res) => {
    const notifService = req.app.locals.notificationService;
    if (!notifService) return res.status(503).json({ error: 'Notification service unavailable' });

    const { user_id, type, url_pattern } = req.body;
    if (!user_id || !type) return res.status(400).json({ error: 'user_id and type required' });

    try {
        const changes = await notifService.markReadByType(parseInt(user_id), type, url_pattern || null);
        res.json({ ok: true, marked: changes });
    } catch (err) {
        console.error('[Internal] Mark read by type error:', err);
        res.status(500).json({ error: err.message });
    }
});

// ═══════════════════════════════════════════════════════════════
// Unified Anon Identity Resolution (cross-service)
// ═══════════════════════════════════════════════════════════════

// ── Resolve Anon by IP ───────────────────────────────────────
// POST /internal/resolve-anon
// Body: { ip }
// Called by first-party services to get or create a unified
// anon identity for a given IP address. Single source of truth.
router.post('/resolve-anon', principals.guard('identity.subject.resolve'), async (req, res) => {
    const { ip } = req.body;
    if (!ip) return res.status(400).json({ error: 'ip required' });

    const db = await getDb(req);
    const { v4: uuidv4 } = require('uuid');

    try {
        // Check if this IP already has an anon
        const byIpLog = await db.prepare(`
            SELECT a.* FROM anon_users a
            INNER JOIN anon_ip_log l ON l.anon_id = a.id
            WHERE l.ip = ?
            ORDER BY a.id ASC LIMIT 1
        `).get(ip);
        if (byIpLog) {
            await db.prepare('UPDATE anon_users SET last_seen = ov_now() WHERE id = ?').run(byIpLog.id);
            await db.prepare(`
                UPDATE anon_ip_log SET last_seen = ov_now()
                WHERE anon_id = ? AND ip = ?
            `).run(byIpLog.id, ip);
            return res.json({
                anon_number: byIpLog.anon_number,
                anon_id: `anon_${byIpLog.id}`,
                display_name: byIpLog.display_name || `Anonymous #${byIpLog.anon_number}`,
                username: `anon${byIpLog.anon_number}`,
                is_new: false,
            });
        }

        // Check by creating IP
        const byCreatingIp = await db.prepare('SELECT * FROM anon_users WHERE ip = ? ORDER BY id ASC LIMIT 1').get(ip);
        if (byCreatingIp) {
            await db.prepare('UPDATE anon_users SET last_seen = ov_now() WHERE id = ?').run(byCreatingIp.id);
            // Ensure IP log entry exists
            try {
                await db.prepare('INSERT INTO anon_ip_log (anon_id, ip) VALUES(?, ?) ON CONFLICT DO NOTHING').run(byCreatingIp.id, ip);
            } catch { /* ok */ }
            return res.json({
                anon_number: byCreatingIp.anon_number,
                anon_id: `anon_${byCreatingIp.id}`,
                display_name: byCreatingIp.display_name || `Anonymous #${byCreatingIp.anon_number}`,
                username: `anon${byCreatingIp.anon_number}`,
                is_new: false,
            });
        }

        // Create new anon
        const maxNum = (await db.prepare('SELECT MAX(anon_number) as max FROM anon_users').get()).max || 0;
        const anonNumber = maxNum + 1;
        const sessionToken = uuidv4();

        const result = await db.prepare(
            'INSERT INTO anon_users (anon_number, session_token, ip, subject_id) VALUES (?, ?, ?, ?) RETURNING id'
        ).run(anonNumber, sessionToken, ip, require('../identity/subjects').newGuestSubjectId());

        // Log IP
        try {
            await db.prepare('INSERT INTO anon_ip_log (anon_id, ip) VALUES (?, ?)').run(result.lastInsertRowid, ip);
        } catch { /* ok */ }

        console.log(`[Internal] New unified anon #${anonNumber} for IP ${ip}`);
        res.json({
            anon_number: anonNumber,
            anon_id: `anon_${result.lastInsertRowid}`,
            display_name: `Anonymous #${anonNumber}`,
            username: `anon${anonNumber}`,
            is_new: true,
        });
    } catch (err) {
        console.error('[Internal] resolve-anon error:', err);
        res.status(500).json({ error: 'Failed to resolve anon identity' });
    }
});

// ── The projects one person belongs to ───────────────────────
// Owning services that act for a person (Billing's Balance) find the projects they administer here with their own
// service token; the role is Network's, never the person token's claim. A malformed subject is refused before any read.
router.get('/projects', principals.guard('network.project.member.read'), async (req, res) => {
    const subject = String(req.query.subject || '');
    try {
        const projects = await require('../developer/store').internalProjectMemberships(getDb(req), subject);
        if (!projects) return require('openvibe-contracts').http.sendProblem(res, 422, 'project.invalid_subject', { detail: 'subject is a person subject id' });
        res.set('Cache-Control', 'no-store').json({ subject, projects });
    } catch (err) {
        console.error('[Internal] project memberships error:', err.message);
        require('openvibe-contracts').http.sendProblem(res, 500, 'internal.error', { detail: 'project memberships failed' });
    }
});

// ── Read a developer project ─────────────────────────────────
// Owning services key tenancy by project_id and enforce the quotas Network records (docs/developer-projects.md, ADR-014).
// The capability is first-party and never grantable to apps; the view carries no secrets and no members but the owner.
router.get('/projects/:project_id', principals.guard('network.project.read'), async (req, res) => {
    try {
        const out = await require('../developer/store').internalProjectView(getDb(req), req.params.project_id);
        if (!out) return require('openvibe-contracts').http.sendProblem(res, 404, 'project.not_found', { detail: 'no such project' });
        res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
        console.error('[Internal] project read error:', err.message);
        require('openvibe-contracts').http.sendProblem(res, 500, 'internal.error', { detail: 'project read failed' });
    }
});

// ── A project's monthly budget (plan G-P3) ───────────────────
// The project's own ceiling, in nano-USD (D1), read by the service that spends for it (OpenVibe.AI)
// with its service token. network.project.read is first-party and never grantable to apps.
router.get('/projects/:project_id/budget', noStore, principals.guard('network.project.read'), async (req, res) => {
    try {
        const out = await require('../developer/api-keys').internalBudget(getDb(req), req.params.project_id);
        if (!out) return require('openvibe-contracts').http.sendProblem(res, 404, 'project.not_found', { detail: 'no such project' });
        res.json(out);
    } catch (err) {
        console.error('[Internal] project budget read error:', err.message);
        require('openvibe-contracts').http.sendProblem(res, 500, 'internal.error', { detail: 'project budget read failed' });
    }
});

// ── Exchange a developer API key (plan G-P3) ─────────────────
// A developer shows their key to a service (OpenVibe.AI); the service sends it here with its own
// service token and Network, the identity authority, answers with the key's facts and a short-lived
// scoped token. A revoked or unknown key is refused at once; the key itself is never logged.
router.post('/api-keys/exchange', noStore, principals.guard('network.project.read'), express.json({ limit: '4kb' }), async (req, res) => {
    const { http } = require('openvibe-contracts');
    try {
        const out = await require('../developer/api-keys').exchange(getDb(req), (req.body || {}).api_key, {
            audience: (req.body || {}).audience, privateKey: req.app.locals.privateKey,
            issuer: getConfig(req).jwt.issuer, ctx: req.ov,
        });
        res.json(out);
    } catch (err) {
        if (err && err.status && err.code) return http.sendProblem(res, err.status, err.code, { detail: err.detail, ctx: req.ov });
        console.error('[Internal] api key exchange error:', err && err.message ? err.message.slice(0, 200) : err);
        return http.sendProblem(res, 500, 'internal.error', { detail: 'api key exchange failed' });
    }
});

// ── One person's membership of a project ─────────────────────
// Project delegation (ADR-003 amendment 2026-10-12): before doing a project's work for a person a first-party service
// names (X-OV-Subject + X-OV-Project), the receiver checks here that they are an admin or owner of the unarchived
// project. First-party only; a non-member and an unknown project are the same 404.
router.get('/projects/:project_id/members/:subject', principals.guard('network.project.member.read'), async (req, res) => {
    try {
        const out = await require('../developer/store').internalMemberView(getDb(req), req.params.project_id, req.params.subject);
        if (!out) return require('openvibe-contracts').http.sendProblem(res, 404, 'project.member_not_found', { detail: 'no such member' });
        res.set('Cache-Control', 'no-store').json(out);
    } catch (err) {
        console.error('[Internal] project member read error:', err.message);
        require('openvibe-contracts').http.sendProblem(res, 500, 'internal.error', { detail: 'project member read failed' });
    }
});

// ── Read an agent ────────────────────────────────────────────
// The owning service enforces an agent's delegated grants and budgets (plan T2 WS-Z2 slice 6,
// docs/t2-projects-and-grants.md section 4): only the grants at the caller's own audience, never another's.
router.get('/agents/:agent', noStore, principals.guard('network.project.read'), async (req, res) => {
    try {
        const audience = `openvibe.${String(req.principal.sub).replace(/^svc:/, '')}`;
        const out = await require('../developer/agents').internalAgentView(getDb(req), req.params.agent, audience);
        if (!out) return require('openvibe-contracts').http.sendProblem(res, 404, 'agent.not_found', { detail: 'no such agent' });
        res.json(out);
    } catch (err) {
        console.error('[Internal] agent read error:', err.message);
        require('openvibe-contracts').http.sendProblem(res, 500, 'internal.error', { detail: 'agent read failed' });
    }
});

// ── Confirmations, the owning service's side ─────────────────
// Ask an agent's owner to confirm one sensitive action and spend the approval once (slice 7,
// server/developer/confirmations.js). Each service sees only the confirmations it created.
router.use('/confirmations', noStore, principals.guard('network.confirmation.manage'), require('../developer/confirmations').internalRouter());

module.exports = router;
