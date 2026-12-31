'use strict';
const cache = require('openvibe-shared/cache-policy');

// ═══════════════════════════════════════════════════════════════
// Admin Panel — API Routes
// Mounted at /api/admin. Requires admin role.
// Manages email config, site settings, user management, bulk
// notifications, and system health.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const childProcess = require('child_process');
const urlRegistry = require('../url-registry');
const { URL_DEFINITIONS } = require('openvibe-shared/url-resolver');
const { isOwner, protectedOwner, requireOwner, isSensitiveSettingKey, maskSecret } = require('../auth/owner-guard');
const secrets = require('../secrets');
const { issueResetToken } = require('../auth/reset-tokens');
const { checkAdminLimit, recordAdminAction } = require('../auth/admin-limits');
const revocation = require('../auth/revocation');
const staffActor = (u) => (u && /^usr_/.test(String(u.subject_id || '')) ? { type: 'user', id: u.subject_id } : { type: 'system', id: 'network' });

const LOCAL_REFRESH_SERVICES = new Set(['network']);

function getServiceRefreshInfo(req, serviceName) {
    const servicesCfg = req.app.locals.config?.services || {};
    const serviceCfg = servicesCfg[serviceName];

    if (serviceName === 'network') {
        return {
            service: serviceName,
            configured: true,
            mode: 'local',
            target: null,
            description: 'Local OpenVibe.Network registry refresh',
        };
    }

    if (!serviceCfg || !serviceCfg.internalUrl) {
        return {
            service: serviceName,
            configured: false,
            mode: 'not_configured',
            target: null,
            description: 'Service is not configured for refresh',
        };
    }

    return {
        service: serviceName,
        configured: true,
        mode: 'remote',
        target: serviceCfg.internalUrl.replace(/\/?$/, '') + '/internal/url-registry/refresh',
        description: `Remote refresh target for ${serviceName}`,
    };
}

function applyResolvedRegistryToConfig(config, resolved) {
    if (!resolved || typeof resolved !== 'object') return;
    if (resolved.OV_NETWORK_URL?.value) {
        config.networkUrl = resolved.OV_NETWORK_URL.value;
        config.jwt.issuer = resolved.OV_NETWORK_URL.value;
        if (!process.env.BASE_URL) config.baseUrl = resolved.OV_NETWORK_URL.value;
    }
    if (resolved.OV_NETWORK_LOGIN_URL?.value) {
        config.loginUrl = resolved.OV_NETWORK_LOGIN_URL.value;
    }
    if (resolved.OV_NETWORK_INTERNAL_URL?.value) {
        config.internalUrl = resolved.OV_NETWORK_INTERNAL_URL.value;
    }
    if (resolved.OV_LIVE_INTERNAL_URL?.value && config.services.live) config.services.live.internalUrl = resolved.OV_LIVE_INTERNAL_URL.value;
    if (resolved.OV_TOOLS_INTERNAL_URL?.value && config.services.tools) config.services.tools.internalUrl = resolved.OV_TOOLS_INTERNAL_URL.value;
    if (resolved.OV_GAMES_INTERNAL_URL?.value && config.services.games) config.services.games.internalUrl = resolved.OV_GAMES_INTERNAL_URL.value;
    if (resolved.OV_MEDIA_INTERNAL_URL?.value && config.services.media) config.services.media.internalUrl = resolved.OV_MEDIA_INTERNAL_URL.value;
}

async function refreshService(req, serviceName) {
    const info = getServiceRefreshInfo(req, serviceName);
    if (info.mode === 'local') {
        try {
            const db = req.app.locals.db;
            const config = req.app.locals.config;
            const resolved = await urlRegistry.getResolvedRegistry(db, process.env);
            req.app.locals.urlRegistry = resolved;
            applyResolvedRegistryToConfig(config, resolved);
            return {
                ok: true,
                service: serviceName,
                mode: 'local',
                status: 200,
                target: null,
                message: 'Local registry refresh completed',
            };
        } catch (err) {
            return {
                ok: false,
                service: serviceName,
                mode: 'local',
                status: 500,
                target: null,
                error: err.message,
            };
        }
    }

    if (info.mode === 'not_configured') {
        return {
            ok: false,
            service: serviceName,
            mode: 'not_configured',
            status: null,
            target: null,
            error: 'Service is not configured for refresh',
        };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
        // A service's refresh takes <service>.url_registry.refresh (Live's is the one that exists).
        const t = req.app.locals.selfToken ? req.app.locals.selfToken(`openvibe.${serviceName}`, [`${serviceName}.url_registry.refresh`]) : null;
        const r = await fetch(info.target, {
            method: 'POST',
            headers: t ? { Authorization: `Bearer ${t}` } : {},
            signal: controller.signal,
        });
        const baseResult = {
            ok: r.ok,
            service: serviceName,
            mode: 'remote',
            status: r.status,
            target: info.target,
        };
        if (r.ok) return baseResult;
        if (r.status === 404) {
            return {
                ...baseResult,
                ok: false,
                mode: 'unsupported',
                error: 'Refresh endpoint not supported',
            };
        }
        return {
            ...baseResult,
            ok: false,
            error: `Refresh failed with status ${r.status}`,
        };
    } catch (err) {
        return {
            ok: false,
            service: serviceName,
            mode: 'failed',
            status: null,
            target: info.target,
            error: err.message,
        };
    } finally {
        clearTimeout(timer);
    }
}

async function refreshServiceByKey(req, key) {
    const def = URL_DEFINITIONS[key];
    const serviceName = def?.service;
    if (!serviceName) {
        return { ok: false, service: null, mode: 'unknown', error: `No service defined for key ${key}` };
    }
    return await refreshService(req, serviceName);
}

/** One setup-grants instance per process: the owner's routes here and Actor's save route (server/index.js) share it. */
let setupGrants = null;
function setupGrantsOf(db, notificationService) {
    if (!setupGrants) {
        const proxyMod = require('./ai-config-proxy');
        setupGrants = require('./setup-grants').createSetupGrants({
            db, proxy: proxyMod.createAiConfigProxy({ db, notificationService }), isFresh: proxyMod.isFresh,
            actorUrl: (() => { try { const c = require('../config'); return (c.services && c.services.actor && c.services.actor.internalUrl) || ''; } catch { return ''; } })(),
        });
    }
    return setupGrants;
}

function createAdminRoutes(db, notificationService, emailService, requireAuth) {
    const siteConfig = require('./site-config');

    async function getEmailMetrics() {
        // Each row counts once: a send Resend accepted and later reported bounced, complained, failed or suppressed is
        // a failure, not "accepted"; its effective status is the reported outcome when there is one.
        const FAILED = "(status = 'failed' OR COALESCE(outcome, '') IN ('bounced', 'complained', 'failed', 'suppressed'))";
        const ACCEPTED = `(status = 'sent' AND NOT ${FAILED})`;
        // When it failed: a send Resend refused failed when its row was written; a later bounce, complaint, failure or
        // suppression failed when Network received that report, days after the send perhaps. Same UTC text as created_at.
        const FAILED_AT = "(CASE WHEN status = 'failed' THEN created_at ELSE COALESCE(outcome_received_at, created_at) END)";
        const summary = {
            total: (await db.prepare('SELECT COUNT(*) AS count FROM email_delivery_log').get()).count,
            sent: (await db.prepare(`SELECT COUNT(*) AS count FROM email_delivery_log WHERE ${ACCEPTED}`).get()).count,
            failed: (await db.prepare(`SELECT COUNT(*) AS count FROM email_delivery_log WHERE ${FAILED}`).get()).count,
            sent_24h: (await db.prepare(`SELECT COUNT(*) AS count FROM email_delivery_log WHERE ${ACCEPTED} AND created_at >= datetime('now', '-1 day')`).get()).count,
            failed_24h: (await db.prepare(`SELECT COUNT(*) AS count FROM email_delivery_log WHERE ${FAILED} AND ${FAILED_AT} >= datetime('now', '-1 day')`).get()).count,
            // One address tried again and again is one person's trouble, not hundreds (12-31: 713 of 728 were one).
            failed_24h_people: (await db.prepare(`SELECT COUNT(DISTINCT LOWER(recipient)) AS count FROM email_delivery_log WHERE ${FAILED} AND ${FAILED_AT} >= datetime('now', '-1 day')`).get()).count,
            password_resets_24h: (await db.prepare("SELECT COUNT(*) AS count FROM email_delivery_log WHERE email_type = 'password_reset' AND created_at >= datetime('now', '-1 day')").get()).count,
            notifications_24h: (await db.prepare("SELECT COUNT(*) AS count FROM email_delivery_log WHERE email_type LIKE 'notification:%' AND created_at >= datetime('now', '-1 day')").get()).count,
            tests_24h: (await db.prepare("SELECT COUNT(*) AS count FROM email_delivery_log WHERE email_type = 'test' AND created_at >= datetime('now', '-1 day')").get()).count,
            last_sent_at: (await db.prepare(`SELECT created_at FROM email_delivery_log WHERE ${ACCEPTED} ORDER BY created_at DESC LIMIT 1`).get())?.created_at || null,
            last_failed_at: (await db.prepare(`SELECT MAX(${FAILED_AT}) AS failed_at FROM email_delivery_log WHERE ${FAILED}`).get())?.failed_at || null,
        };

        const byType = await db.prepare(`
            SELECT email_type, COALESCE(outcome, status) AS status, COUNT(*) AS count
            FROM email_delivery_log
            WHERE created_at >= datetime('now', '-30 day')
            GROUP BY email_type, COALESCE(outcome, status)
            ORDER BY count DESC, email_type ASC
            LIMIT 20
        `).all();

        const recent = await db.prepare(`
            SELECT id, email_type, recipient, subject, status, error_message, created_at, outcome, outcome_at, outcome_reason
            FROM email_delivery_log
            ORDER BY created_at DESC
            LIMIT 20
        `).all();

        return { summary, by_type: byType, recent };
    }

    // ─── Admin middleware ──────────────────────────────────
    function requireAdmin(req, res, next) {
        if (!req.user || req.user.role !== 'admin') {
            return res.status(403).json({ ok: false, error: 'Admin access required' });
        }
        next();
    }

    async function notifyServiceRefresh(req, key) {
        return await refreshServiceByKey(req, key);
    }

    // A role change reaches Live (and every other consumer) as network.user.updated: the users trigger records
    // it in this request's transaction and server/identity/profile-events.js relays it (WS-B task 2). The
    // key-only push to Live's /internal/user-role that used to follow it is retired (register C-54/C-55).

    router.use(requireAuth, requireAdmin);

    // ═══════════════════════════════════════════════════════
    // Email Configuration (Resend)
    // ═══════════════════════════════════════════════════════

    // GET /api/admin/email — the delivery numbers for every admin; the configuration (key metadata), the recent messages
    // (they carry addresses) and the right to change anything are the owner's (2026-11-13, the owner: "admin should only
    // be able to view the basic stats on this page, no editing, while owner can edit").
    router.get('/email', async (req, res) => {
        try {
            const metrics = await getEmailMetrics();
            if (!isOwner(req.user)) {
                const status = await emailService.getStatus();
                return res.json({ ok: true, can_edit: false, email: { enabled: !!(status && status.enabled) }, metrics: { summary: metrics.summary || {}, by_type: metrics.by_type || [] } });
            }
            const status = await emailService.getStatus();
            res.json({ ok: true, can_edit: true, email: status, metrics });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // PUT /api/admin/email — update email config (owner-only: writes resend_api_key)
    router.put('/email', requireOwner, async (req, res) => {
        try {
            const { enabled, api_key, from_email, from_name,
                    from_email_openvibelive, from_email_openvibegames, from_email_openvibenetwork } = req.body;
            // One revision of network.site_settings (./site-config.js): who, why, history, rollback.
            const changes = { set: {}, types: {} };
            const setSetting = { run: (k, v, type) => { changes.set[k] = v; changes.types[k] = type; } };
            const skipped = [];

            const collect = async () => {
                if (enabled !== undefined) setSetting.run('email_enabled', String(enabled), 'boolean');
                // The Resend API key is environment-only (RESEND_API_KEY, server/secrets.js): never stored here.
                if (api_key && !/\u2022/.test(api_key)) skipped.push('resend_api_key');
                if (from_email) setSetting.run('email_from_address', from_email, 'string');
                if (from_name !== undefined) setSetting.run('email_from_name', from_name || 'OpenVibe', 'string');
                // Per-service from addresses
                if (from_email_openvibelive !== undefined) setSetting.run('email_from_openvibelive', from_email_openvibelive, 'string');
                if (from_email_openvibegames !== undefined) setSetting.run('email_from_openvibegames', from_email_openvibegames, 'string');
                if (from_email_openvibenetwork !== undefined) setSetting.run('email_from_openvibenetwork', from_email_openvibenetwork, 'string');
            };
            await collect();
            if (Object.keys(changes.set).length) await (await siteConfig.forDb(db)).change(changes, { actor: siteConfig.actorOf(req.user), reason: String(req.body.reason || 'email settings').slice(0, 300) });

            await emailService.reload();

            // Audit
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'email_config_update', JSON.stringify({ from_email })
            );

            res.json({ ok: true, email: await emailService.getStatus(), ...(skipped.length ? { skipped, note: 'set in the environment; not saved to the database' } : {}) });
        } catch (err) {
            if (err && err.status && err.code) return res.status(err.status).json({ ok: false, error: err.message, code: err.code, errors: err.errors });
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // POST /api/admin/email/test — send test email (owner-only, part of email config)
    router.post('/email/test', requireOwner, async (req, res) => {
        try {
            const { email } = req.body;
            if (!email) return res.status(400).json({ ok: false, error: 'Email required' });
            await emailService.sendTestEmail(email);
            res.json({ ok: true, sent: true });
        } catch (err) {
            // sendTestEmail throws with descriptive errors — surface them
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // Site Settings
    // ═══════════════════════════════════════════════════════

    // Where each provider secret comes from (server/secrets.js): names and sources, never values.
    router.get('/secrets', requireOwner, async (req, res) => {
        res.json({ ok: true, secrets: await secrets.report(db) });
    });

    // Core site settings are owner-only (off-limits to admins).
    router.get('/settings', requireOwner, async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));   // the owner sees secrets in clear here
        try {
            const rows = await db.prepare('SELECT * FROM site_settings').all();
            const settings = {};
            // Keys managed exclusively by the Email tab — hide from generic settings
            const EMAIL_MANAGED_KEYS = new Set([
                'ses_enabled', 'ses_region', 'ses_access_key_id', 'ses_secret_access_key',
                'ses_from_email', 'ses_from_name',
                'ses_from_email_openvibelive', 'ses_from_email_openvibegames', 'ses_from_email_openvibenetwork',
                'email_enabled', 'resend_api_key', 'email_from_address', 'email_from_name',
                'email_from_openvibelive', 'email_from_openvibegames', 'email_from_openvibenetwork',
            ]);
            const owner = isOwner(req.user);
            const journal = (await siteConfig.forDb(db)).store;
            for (const r of rows) {
                if (EMAIL_MANAGED_KEYS.has(r.key)) continue;
                // Provider secrets are environment-only (server/secrets.js): a database row is never used or
                // shown; the UI says which variable provides it, or that it is not set.
                if (secrets.isSecret(r.key)) {
                    settings[r.key] = { value: '', type: r.type, source: await secrets.source(db, r.key), env: secrets.envName(r.key), redacted: true, secret: true };
                    continue;
                }
                if (secrets.isManaged(r.key)) {
                    const src = await secrets.source(db, r.key);
                    if (src === 'env') { settings[r.key] = { value: '', type: r.type, source: 'env', env: secrets.envName(r.key), redacted: true }; continue; }
                    if (!owner) { settings[r.key] = { value: maskSecret(r.value), type: r.type, source: src, env: secrets.envName(r.key), redacted: true }; continue; }
                    settings[r.key] = { value: r.value, type: r.type, source: src, env: secrets.envName(r.key), secret: secrets.isSecret(r.key) };
                    continue;
                }
                // A non-provider secret-class value lives in the configuration journal (D11); the legacy row
                // may be a blank slot after the boot migration. Secrets stay owner-only — mask for admins.
                const stored = (r.type === 'secret' || isSensitiveSettingKey(r.key) || siteConfig.isSecret(r.key))
                    ? journal.get(r.key) : undefined;
                const value = stored !== undefined ? stored : r.value;
                if (!owner && (r.type === 'secret' || isSensitiveSettingKey(r.key))) {
                    settings[r.key] = { value: maskSecret(value), type: r.type, redacted: true };
                } else {
                    settings[r.key] = { value, type: r.type };
                }
            }
            res.json({ ok: true, settings });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/settings', requireOwner, async (req, res) => {
        try {
            const { key, value, type } = req.body;
            if (!key) return res.status(400).json({ ok: false, error: 'Key required' });
            // Secrets are owner-only — an admin cannot create or overwrite them.
            if ((type === 'secret' || isSensitiveSettingKey(key)) && !isOwner(req.user)) {
                return res.status(403).json({ ok: false, error: 'Owner access required to change this setting' });
            }
            // Prevent overwriting secrets with masked values
            if (typeof value === 'string' && /^••••/.test(value)) {
                return res.json({ ok: true, skipped: true });
            }
            // A provider secret is environment-only: never saved into the database.
            if (secrets.isSecret(key)) {
                return res.status(400).json({ ok: false, code: 'settings.secret_env_only', env: secrets.envName(key), error: `${key} is read from the environment only: set ${secrets.envName(key)} in /etc/openvibe/network.env and restart Network` });
            }
            // A companion the environment provides is not saved either.
            if (secrets.isManaged(key) && await secrets.source(db, key) === 'env') {
                return res.json({ ok: true, skipped: true, source: 'env', env: secrets.envName(key), note: `set in the environment (${secrets.envName(key)}); not saved to the database` });
            }
            let revision = null;
            if (siteConfig.isConfigKey(key)) {
                revision = (await (await siteConfig.forDb(db)).change({ set: { [key]: String(value) }, types: { [key]: type || 'string' } }, { actor: siteConfig.actorOf(req.user), reason: String(req.body.reason || `setting ${key}`).slice(0, 300) })).revision;
            } else {
                await db.prepare('INSERT INTO site_settings (key, value, type) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, type = excluded.type').run(key, String(value), type || 'string');
            }
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'setting_update', JSON.stringify({ key })
            );
            res.json({ ok: true, ...(revision ? { revision } : {}) });
        } catch (err) {
            if (err && err.status && err.code) return res.status(err.status).json({ ok: false, error: err.message, code: err.code, errors: err.errors });
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ── Configuration history (openvibe-shared/config, namespace network.site_settings), owner only ──
    // GET /config, /config/:namespace, /config/:namespace/history; POST /config/:namespace/rollback { to?, reason }
    // (the rollback first records rows changed outside the journal, so it only undoes configuration changes).
    let configRoutes = null;
    const configHandlers = async () => configRoutes || (configRoutes = require('openvibe-shared/config').adminRoutes([(await siteConfig.forDb(db)).store], {
        requireAdmin: (_q, _s, next) => next(), basePath: '/config', actor: (q) => siteConfig.actorOf(q.user),
    }));
    router.get('/config', requireOwner, async (req, res, next) => (await configHandlers()).list(req, res, next));
    router.get('/config/:namespace', requireOwner, async (req, res, next) => (await configHandlers()).get(req, res, next));
    router.get('/config/:namespace/history', requireOwner, async (req, res, next) => (await configHandlers()).history(req, res, next));
    router.post('/config/:namespace/rollback', requireOwner, async (req, res) => {
        try {
            if (req.params.namespace !== 'network.site_settings') return res.status(404).json({ ok: false, error: 'No such configuration namespace' });
            const to = req.body && req.body.to != null ? Number(req.body.to) : undefined;
            const snap = await (await siteConfig.forDb(db)).rollback({ actor: siteConfig.actorOf(req.user), reason: String((req.body && req.body.reason) || 'rollback').slice(0, 300), to });
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'setting_rollback', JSON.stringify({ revision: snap.revision }));
            res.json(snap);
        } catch (err) {
            if (err && err.status && err.code) return res.status(err.status).json({ ok: false, error: err.message, code: err.code });
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════════════════════
    // URL Registry

    router.get('/url-registry', async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));   // the owner sees secret-typed values in clear here
        try {
            let entries = await urlRegistry.getAllRegistryEntries(db);
            // Mask secret-typed registry values (e.g. DEPLOY_CLOUDFLARE_TOKEN) for non-owners.
            if (!isOwner(req.user) && Array.isArray(entries)) {
                entries = entries.map((e) => {
                    if (e && (e.type === 'secret' || isSensitiveSettingKey(e.key))) {
                        return { ...e, value: maskSecret(e.value), redacted: true };
                    }
                    return e;
                });
            }
            res.json({ ok: true, entries });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Reject secret-registry writes/clears from non-owners (Cloudflare token, etc.).
    function guardRegistryKey(req, res, key) {
        if (isSensitiveSettingKey(key) && !isOwner(req.user)) {
            res.status(403).json({ ok: false, error: 'Owner access required to change this key' });
            return false;
        }
        return true;
    }

    router.put('/url-registry', async (req, res) => {
        try {
            const { key, value } = req.body;
            if (!key) return res.status(400).json({ ok: false, error: 'Key required' });
            if (value === undefined || value === null) return res.status(400).json({ ok: false, error: 'Value required' });
            if (!guardRegistryKey(req, res, key)) return;
            const entry = await urlRegistry.setRegistryEntry(db, key, value, req.user.id);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_update', JSON.stringify({ key })
            );

            const refreshResult = await notifyServiceRefresh(req, key);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_refresh_request', JSON.stringify(refreshResult)
            );
            res.json({ ok: true, entry, refresh: refreshResult });
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    router.put('/url-registry/:key', async (req, res) => {
        try {
            const { key } = req.params;
            const { value } = req.body;
            if (!key) return res.status(400).json({ ok: false, error: 'Key required' });
            if (value === undefined || value === null) return res.status(400).json({ ok: false, error: 'Value required' });
            if (!guardRegistryKey(req, res, key)) return;
            const entry = await urlRegistry.setRegistryEntry(db, key, value, req.user.id);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_update', JSON.stringify({ key })
            );

            const refreshResult = await notifyServiceRefresh(req, key);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_refresh_request', JSON.stringify(refreshResult)
            );
            res.json({ ok: true, entry, refresh: refreshResult });
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    router.delete('/url-registry/:key', async (req, res) => {
        try {
            const { key } = req.params;
            if (!key) return res.status(400).json({ ok: false, error: 'Key required' });
            if (!guardRegistryKey(req, res, key)) return;
            await urlRegistry.resetRegistryEntry(db, key);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_reset', JSON.stringify({ key })
            );
            res.json({ ok: true, key });
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    router.post('/url-registry/refresh-all', async (req, res) => {
        try {
            const uniqueServices = new Set(Object.values(URL_DEFINITIONS)
                .filter(def => !!def.service)
                .map(def => def.service)
            );
            const refreshResults = [];
            for (const serviceName of uniqueServices) {
                const result = await refreshService(req, serviceName);
                refreshResults.push({ service: serviceName, results: [result] });
            }
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_refresh_all', JSON.stringify(refreshResults)
            );
            res.json({ ok: true, refreshResults });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/url-registry/:key/reset', async (req, res) => {
        try {
            const { key } = req.params;
            if (!key) return res.status(400).json({ ok: false, error: 'Key required' });
            if (!guardRegistryKey(req, res, key)) return;
            await urlRegistry.resetRegistryEntry(db, key);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'url_registry_reset', JSON.stringify({ key })
            );
            res.json({ ok: true, key });
        } catch (err) {
            res.status(400).json({ ok: false, error: err.message });
        }
    });

    router.post('/reset-db', requireOwner, async (req, res) => {
        try {
            const serviceRoot = path.resolve(__dirname, '..');
            const scriptPath = path.join(serviceRoot, 'server', 'reset-db.js');
            if (!fs.existsSync(scriptPath)) {
                return res.status(404).json({ ok: false, error: 'Reset script not found' });
            }
            const result = childProcess.spawnSync(process.execPath, [scriptPath], {
                cwd: serviceRoot,
                env: process.env,
                encoding: 'utf8',
                timeout: 30000,
            });
            if (result.error) throw result.error;
            if (result.status !== 0) {
                return res.status(500).json({ ok: false, error: result.stderr || result.stdout || `Exit code ${result.status}` });
            }
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
                .run(req.user.id, 'reset_db', JSON.stringify({ output: result.stdout.trim() }));
            res.json({ ok: true, message: result.stdout.trim() });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Only the owner may grant admin — otherwise an admin could self-escalate here,
    // bypassing the owner gate on PUT /users/:id/role.
    router.post('/users/grant-admin', requireOwner, async (req, res) => {
        try {
            const { id, subject_id } = req.body || {};
            if ((!id && !subject_id) || (id != null && subject_id != null) || req.body.username != null || req.body.email != null) {
                return res.status(400).json({ ok: false, error: 'Select an account by id or subject_id, not by a mutable name or email.' });
            }
            const user = await require('./grant').grantAdmin(db, { id, subject_id }, req.user.id);
            if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
            res.json({ ok: true, user: { id: user.id, username: user.username, email: user.email, role: 'admin' } });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // User Management
    // ═══════════════════════════════════════════════════════

    // The Users tab is the owner's only (plan §K.12, the owner 11-13: "admins don't search people or see their details"):
    // listing and searching people (with their emails) answers 403 to other admins. Roles and bans stay with staff.
    // Names for the usr_ ids a setting holds, or the id of one @username (UI note #495, 12-11: Admin → AI showed raw ids in
    // "Charge Credits for these people first" and "Try Balance first"). Owner only; at most 50; a name, never an email.
    router.get('/people', requireOwner, async (req, res) => {
        try {
            const ids = String(req.query.subjects || '').split(',').map((s) => s.trim())
                .filter((s) => /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(s)).slice(0, 50);
            const name = typeof req.query.username === 'string' ? req.query.username.replace(/^@/, '') : '';
            let rows = [];
            if (ids.length) rows = await db.prepare(`SELECT subject_id, username, display_name FROM users WHERE subject_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
            else if (require('../identity/username-policy').canonical(name)) rows = await db.prepare('SELECT subject_id, username, display_name FROM users WHERE LOWER(username) = LOWER(?) AND deleted_at IS NULL AND merged_into IS NULL LIMIT 1').all(name);
            res.json({ ok: true, people: rows.filter((r) => r.subject_id).map((r) => ({ subject_id: r.subject_id, username: r.username, display_name: r.display_name || null })) });
        } catch (err) {
            res.status(500).json({ ok: false, error: 'The names could not be read.' });
        }
    });

    router.get('/users', requireOwner, async (req, res) => {
        try {
            const limit = Math.min(parseInt(req.query.limit) || 50, 200);
            const offset = parseInt(req.query.offset) || 0;
            // 12-19 (review of #1528): one search value only; a repeated parameter arrives as an array and is refused
            if (req.query.search != null && typeof req.query.search !== 'string') {
                return res.status(400).json({ ok: false, error: 'search must be given once, as text' });
            }
            const search = (req.query.search || '').trim();

            // 12-19 (review of #1528): the person card's "In admin" searches by account. A whole account id is an exact
            // lookup (that one person, never mixed with fuzzy name matches); anything else stays the fuzzy name search.
            // The total counts what the search matches, so the pages and the "N results" line agree with the list.
            let where = '', args = [];
            if (/^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(search)) {
                where = 'WHERE subject_id = ?'; args = [search];
            } else if (search) {
                where = 'WHERE username ILIKE ? OR display_name ILIKE ? OR email ILIKE ?'; args = [`%${search}%`, `%${search}%`, `%${search}%`];
            }
            const users = await db.prepare(`
                SELECT id, username, display_name, email, role, is_banned, is_test, created_at, last_seen
                FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?
            `).all(...args, limit, offset);
            const total = Number((await db.prepare(`SELECT COUNT(*) as cnt FROM users ${where}`).get(...args)).cnt);
            res.json({ ok: true, users, total });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ── Owner-only account recovery ──────────────────────────────────────────
    // Editing an email and issuing a password reset are account-TAKEOVER primitives:
    // whoever controls the address controls the account. So both are requireOwner, not
    // requireAdmin, matching how the admin role itself is gated below.

    router.put('/users/:id/email', requireOwner, async (req, res) => {
        try {
            const userId = parseInt(req.params.id, 10);
            if (!Number.isFinite(userId)) return res.status(400).json({ ok: false, error: 'Invalid user id' });

            const raw = String(req.body?.email ?? '').trim();
            // Allow clearing an address, but anything non-empty must look like an email.
            const email = raw === '' ? null : raw;
            // The length first: the pattern walks back over a long dotted string for minutes, on the thread that
            // answers every sign-in (test/admin-user-email-length-first.test.js).
            if (email && email.length > 254) {
                return res.status(400).json({ ok: false, error: 'Email address is too long' });
            }
            if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
                return res.status(400).json({ ok: false, error: 'That does not look like a valid email address' });
            }

            const target = await db.prepare('SELECT id, username, email FROM users WHERE id = ?').get(userId);
            if (!target) return res.status(404).json({ ok: false, error: 'User not found' });

            // users.email is UNIQUE, so a collision would throw a raw database error —
            // check first and return something the admin can actually act on.
            if (email) {
                const clash = await db.prepare('SELECT id, username FROM users WHERE LOWER(email) = LOWER(?) AND id != ?').get(email, userId);
                if (clash) {
                    return res.status(409).json({ ok: false, error: `That email is already used by @${clash.username}` });
                }
            }

            await db.prepare('UPDATE users SET email = ?, updated_at = ov_now() WHERE id = ?').run(email, userId);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'user_email_change',
                // Record both sides: this is the audit trail for a takeover-capable action.
                JSON.stringify({ targetId: userId, targetUsername: target.username, from: target.email || null, to: email })
            );
            res.json({ ok: true, email });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/users/:id/send-reset', requireOwner, async (req, res) => {
        try {
            const userId = parseInt(req.params.id, 10);
            if (!Number.isFinite(userId)) return res.status(400).json({ ok: false, error: 'Invalid user id' });

            const target = await db.prepare('SELECT id, username, display_name, email FROM users WHERE id = ?').get(userId);
            if (!target) return res.status(404).json({ ok: false, error: 'User not found' });
            if (!target.email) return res.status(400).json({ ok: false, error: 'That account has no email address set' });

            const emailService = req.app.locals.emailService;
            if (!emailService?.isEnabled) {
                return res.status(503).json({ ok: false, error: 'Email delivery is not configured' });
            }

            // Same minting path as the self-service flow, so a link issued here behaves
            // identically — hashed at rest, one live token per user, same TTL.
            const { resetUrl, expiresMinutes } = await issueResetToken(db, req, userId);
            const sent = await emailService.sendPasswordResetEmail({
                to: target.email,
                username: target.display_name || target.username,
                resetUrl,
                expiresMinutes,
            });
            if (!sent) {
                // The token was already written; leave it — it simply goes unused and
                // expires. Better than reporting success on an email that never left.
                //
                // sendPasswordResetEmail only returns a boolean, but _sendEmail records the
                // provider's reason in email_delivery_log. Read it back so the admin sees
                // what actually went wrong instead of a generic failure — the first real use
                // of this button hit "the openvibe.network domain is not verified" and the
                // generic message gave no way to know that without reading server logs.
                let reason = null;
                try {
                    const row = await db.prepare(`
                        SELECT error_message FROM email_delivery_log
                        WHERE recipient = ? AND status = 'failed'
                        ORDER BY id DESC LIMIT 1
                    `).get(target.email);
                    reason = row && row.error_message ? String(row.error_message) : null;
                } catch { /* best effort */ }
                return res.status(502).json({
                    ok: false,
                    error: reason ? `Email service failed: ${reason}` : 'Email service failed to send the reset link',
                });
            }

            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'user_password_reset_sent',
                JSON.stringify({ targetId: userId, targetUsername: target.username, to: target.email })
            );
            // Deliberately NOT returning the link: it goes to the account holder's inbox,
            // which is what makes this a recovery tool rather than a takeover tool.
            res.json({ ok: true, sentTo: target.email, expiresMinutes });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/users/:id/role', async (req, res) => {
        try {
            const { role } = req.body;
            const validRoles = ['user', 'streamer', 'global_mod', 'admin'];
            if (!validRoles.includes(role)) return res.status(400).json({ ok: false, error: 'Invalid role' });
            // Only the network owner may grant/revoke the ADMIN role. Regular admins can
            // still manage streamers / global mods / users, but not other admins.
            const result = await db.tx(async () => {
                const target = await db.prepare('SELECT id, role, subject_id, is_banned, is_anon FROM users WHERE id = ? AND deleted_at IS NULL AND merged_into IS NULL FOR UPDATE').get(req.params.id);
                if (!target) return 404;
                if ((role === 'admin' && (target.is_banned || target.is_anon)) ||
                    (!isOwner(req.user) && (role === 'admin' || target.role === 'admin')) ||
                    (protectedOwner(target) && role !== 'admin')) return 403;
                await db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, target.id);
                await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                    req.user.id, 'user_role_change', JSON.stringify({ targetId: target.id, role })
                );
                return 200;
            });
            if (result === 404) return res.status(404).json({ ok: false, error: 'User not found' });
            if (result === 403) return res.status(403).json({ ok: false, error: 'Only the owner can change an admin role. Transfer ownership first to demote the owner.' });
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/users/:id/ban', async (req, res) => {
        try {
            const { banned, reason } = req.body;
            // Lifting a network-wide ban and banning an admin are the owner's alone (the owner, 2026-11-13; the role
            // route above and Live's site-wide unban in service-proxies.js say the same). The owner is read again and
            // the target locked, so a role or ban changed while this waited is the one decided on.
            const result = await db.tx(async (t) => {
                const target = await t.prepare('SELECT id, subject_id, role FROM users WHERE id = ? FOR UPDATE').get(req.params.id);
                if (!target) return 404;
                if (protectedOwner(target)) return 'owner';
                if (!banned || target.role === 'admin') {
                    const actor = await t.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
                    if (!isOwner(actor)) return banned ? 'admin' : 'unban';
                }
                await t.prepare('UPDATE users SET is_banned = ?, ban_reason = ? WHERE id = ?').run(banned ? 1 : 0, reason || null, target.id);
                await t.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                    req.user.id, banned ? 'user_ban' : 'user_unban', JSON.stringify({ targetId: req.params.id, reason })
                );
                // A ban ends the person's tokens on every site at once (network.user.token_valid_after), in the same commit.
                if (banned) await revocation.revokeTokens(t, target.id, { reason: 'banned', actor: staffActor(req.user) });
                return 200;
            });
            if (result === 404) return res.status(404).json({ ok: false, error: 'User not found' });
            if (result === 'owner') return res.status(403).json({ ok: false, error: 'Transfer ownership before moderating this account' });
            if (result === 'unban') return res.status(403).json({ ok: false, error: 'Only the owner can lift a network-wide ban', code: 'owner_only' });
            if (result === 'admin') return res.status(403).json({ ok: false, error: 'Only the owner can ban an admin', code: 'owner_only' });
            if (banned) revocation.kick(db);

            // Notify the user
            if (banned) {
                await notificationService.create({
                    user_id: parseInt(req.params.id),
                    type: 'BAN',
                    title: 'Account Suspended',
                    message: reason ? `Reason: ${reason}` : 'Your account has been suspended.',
                    priority: 'critical',
                    category: 'moderation',
                });
            }

            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // Staff + fresh sign-in + reason; mutations revalidate the administrator under row locks.
    require('../identity/username-routes').staff(router);

    // End someone's sessions on every device and site (a stolen token, a shared computer).
    router.post('/users/:id/sign-out', async (req, res) => {
        try {
            const target = await db.prepare('SELECT id, username, role, subject_id FROM users WHERE id = ?').get(req.params.id);
            if (!target) return res.status(404).json({ ok: false, error: 'No such user' });
            if (protectedOwner(target) && !isOwner(req.user)) return res.status(403).json({ ok: false, error: "Only the owner ends the owner's sessions" });
            const { validAfter } = await revocation.revokeTokens(db, target.id, { reason: 'staff_revoked', actor: staffActor(req.user) });
            revocation.kick(db);
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'user_sign_out', JSON.stringify({ targetId: target.id, valid_after: validAfter }));
            res.json({ ok: true, valid_after: validAfter });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // Broadcast Notifications
    // ═══════════════════════════════════════════════════════

    // A message to every person on the network is the owner's to send (2026-11-13).
    router.post('/broadcast', requireOwner, async (req, res) => {
        try {
            const { title, message, icon, url, priority, category } = req.body;
            if (!title) return res.status(400).json({ ok: false, error: 'Title required' });

            // Abusable at volume — admins get one global notification per 6h; owners are exempt.
            const limit = await checkAdminLimit(db, req.user, 'broadcast');
            if (!limit.ok) {
                return res.status(429).json({
                    ok: false,
                    error: `Rate limited — you can send another global notification in ${limit.retryHuman}.`,
                    retryMs: limit.retryMs,
                });
            }

            // Get all non-banned user IDs
            const userIds = (await db.prepare('SELECT id FROM users WHERE is_banned = 0').all()).map(u => u.id);
            const results = await notificationService.createBulk(userIds, {
                type: 'ADMIN_BROADCAST',
                title,
                message,
                icon: icon || '📢',
                url,
                priority: priority || 'normal',
                category: category || 'admin',
                sender_id: req.user.id,
                sender_name: req.user.display_name || req.user.username,
                service: 'network',
            });

            await recordAdminAction(db, req.user, 'broadcast');
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'broadcast_notification', JSON.stringify({ title, recipients: results.length })
            );

            res.json({ ok: true, sent: results.length });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // System Health
    // ═══════════════════════════════════════════════════════

    router.get('/health', async (req, res) => {
        try {
            const userCount = (await db.prepare('SELECT COUNT(*) as cnt FROM users').get()).cnt;
            const notifCount = (await db.prepare('SELECT COUNT(*) as cnt FROM notifications').get()).cnt;
            const unreadCount = (await db.prepare('SELECT COUNT(*) as cnt FROM notifications WHERE is_read = 0').get()).cnt;
            const anonCount = (await db.prepare('SELECT COUNT(*) as cnt FROM anon_users').get()).cnt;
            const sessionCount = (await db.prepare('SELECT COUNT(*) as cnt FROM user_sessions WHERE is_active = 1').get()).cnt;
            const emailStatus = await emailService.getStatus();
            const helpQueue = await db.prepare('SELECT needs_reply, oldest_waiting_at, tickets, updated_at FROM help_queue_status WHERE id = 1').get();

            res.json({
                ok: true,
                health: {
                    users: userCount,
                    anon_users: anonCount,
                    active_sessions: sessionCount,
                    total_notifications: notifCount,
                    unread_notifications: unreadCount,
                    help_queue: helpQueue ? { needs_reply: helpQueue.needs_reply, oldest_waiting_at: helpQueue.oldest_waiting_at,
                        tickets: JSON.parse(helpQueue.tickets), updated_at: helpQueue.updated_at } : null,
                    email_enabled: emailStatus.enabled,
                    uptime: process.uptime(),
                    memory: process.memoryUsage(),
                },
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // Audit Log
    // ═══════════════════════════════════════════════════════

    router.get('/audit', async (req, res) => {
        try {
            const limit = Math.min(parseInt(req.query.limit) || 50, 500);
            const offset = parseInt(req.query.offset) || 0;
            // Sign-ins are most of the log (12,549 of ~12,700 rows on 11-29) and hid every change: ?signins=0 leaves
            // them out, so a page of 50 is 50 changes (plan §K.2, readable activity).
            const quiet = req.query.signins === '0';
            const rows = await db.prepare(`
                SELECT a.*, u.username FROM audit_log a
                LEFT JOIN users u ON u.id = a.user_id
                ${quiet ? "WHERE a.action NOT IN ('signin_started', 'signin')" : ''}
                ORDER BY a.created_at DESC LIMIT ? OFFSET ?
            `).all(limit, offset);
            // Historical rows may hold secret values in `details` (older registry/
            // config writes logged the raw value). Scrub those for non-owners.
            if (!isOwner(req.user)) {
                const SECRET_ACTIONS = /(registry|setting|config|email|discord|net_|deploy)/i;
                for (const r of rows) {
                    if (r.details && SECRET_ACTIONS.test(r.action || '')) r.details = '"[redacted]"';
                }
            }
            res.json({ ok: true, entries: rows });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ═══════════════════════════════════════════════════════
    // Net.OpenVibe — Network Tools Config
    // ═══════════════════════════════════════════════════════

    const NET_SETTING_KEYS = [
        'net.ipinfo_token',          // ipinfo.io API token (optional, 50k/month free)
        'net.globalping_token',      // Globalping API token (optional, 100 credits/hr free)
    ];

    router.get('/net-config', requireOwner, async (req, res) => {
        try {
            const journal = (await siteConfig.forDb(db)).store;
            const config = {};
            for (const key of NET_SETTING_KEYS) {
                const value = journal.get(key);
                config[key] = value == null ? '' : String(value);
            }
            // Mask tokens for display
            for (const key of NET_SETTING_KEYS) {
                if (config[key] && config[key].length > 4) {
                    config[key] = '••••' + config[key].slice(-4);
                }
            }
            res.json({ ok: true, config, keys: NET_SETTING_KEYS });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.put('/net-config', requireOwner, async (req, res) => {
        try {
            const { key, value } = req.body;
            if (!key || !NET_SETTING_KEYS.includes(key)) {
                return res.status(400).json({ ok: false, error: 'Invalid setting key' });
            }
            // Skip if masked
            if (value?.startsWith('••••')) return res.json({ ok: true, skipped: true });
            // D11: the token is a secret-class value; it lives in the sealed configuration journal, never in
            // site_settings. The legacy row stays a blank slot.
            await (await siteConfig.forDb(db)).change({ set: { [key]: String(value) }, types: { [key]: 'secret' } },
                { actor: siteConfig.actorOf(req.user), reason: String(req.body.reason || `net config ${key}`).slice(0, 300) });
            await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(
                req.user.id, 'net_config_update', JSON.stringify({ key })
            );
            res.json({ ok: true });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    // ── The owner's platform settings (AI Exchange D11 S3) ────────────────────────────────────────────────
    // /api/admin/ai/config: every service's openvibe-shared/config namespaces and AI's provider registry, as the
    // owner (server/admin/ai-config-proxy.js). Owner only on every route; the proxy re-checks, and a write carries the
    // owner in X-OV-Subject, with a fresh sign-in for keys and x-danger money settings.
    router.use('/ai/config', requireOwner, require('./ai-config-proxy').createAiConfigProxy({ db, notificationService }));
    // The guided AI setup page (/admin/ai/setup): every task kind's key, route, test and monthly cap, through
    // OpenVibe.AI's own setup API. Owner only; Network keeps no key and the request body is dropped here.
    router.use('/ai/setup', requireOwner, require('./ai-setup').createAiSetup());
    // The guided setup's progress (server/admin/guide.js): the steps the owner skipped or saw.
    router.use('/guide', requireOwner, express.json({ limit: '16kb' }), require('./guide').createGuideRoutes());
    // The owner's Setup tab (server/admin/setup.js): every key and account only the owner can give, from every service's
    // config namespaces, plus Network's own to-dos. Owner only; saving goes through the proxy above.
    // Setup done by your agent (plan §AB.44, server/admin/setup-grants.js): the owner's one-time grants for one row.
    router.use('/setup/grants', requireOwner, setupGrantsOf(db, notificationService).ownerRouter());
    router.use('/setup', requireOwner, require('./setup').createSetupRoutes({ db }));

    return router;
};

module.exports = createAdminRoutes;
module.exports.setupGrantsOf = setupGrantsOf;
module.exports._getServiceRefreshInfo = getServiceRefreshInfo;
module.exports._refreshService = refreshService;
module.exports._refreshServiceByKey = refreshServiceByKey;
