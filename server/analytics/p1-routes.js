'use strict';
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { capabilities } = require('openvibe-contracts');
const store = require('./p1-store');
const INGEST_CAP = 'network.analytics.ingest';
const MOUNT = '/api/v1/analytics';

// Deployment configuration approves exact principals and hostnames, not token/body namespaces,
// wildcards, request Host headers or bearer credentials. The route cannot enable before Contracts
// registers its dedicated privilege; an operator still has to issue narrow first-party grants.
function parseSourceSites(value) {
    if (typeof value !== 'string' || !value || value.length > 16384) return new Map();
    const obj = JSON.parse(value);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('analytics source sites must be an object');
    const out = new Map(), owned = new Set();
    for (const [source, sites] of Object.entries(obj)) {
        if (!/^svc:[a-z][a-z0-9-]{1,39}$/.test(source) || !Array.isArray(sites) || !sites.length) {
            throw new Error('analytics source must be a first-party service with explicit sites');
        }
        const own = new Set();
        for (const site of sites) {
            if (!store.hostOf(site) || owned.has(site)) throw new Error('analytics site must have exactly one canonical service owner');
            own.add(site); owned.add(site);
        }
        out.set(source, own);
        if (owned.size > 96) throw new Error('analytics source sites exceed P1 bound');
    }
    return out;
}

function routes({ guard, sources, ready = () => false, clock = Date.now, publicSummary = false, accountEnabled = false }) {
    const r = express.Router({ caseSensitive: true, strict: true });
    const noStore = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    const unavailable = (res) => res.status(503).json({ error: 'analytics.unavailable' });
    const body = express.json({ limit: store.MAX_BODY, inflate: false });
    const json = (req, res, next) => {
        if (!req.is('application/json')) return res.status(415).json({ error: 'analytics.json_required' });
        body(req, res, (err) => {
            if (!err) return next();
            const status = err.status === 413 || err.status === 415 ? err.status : 400;
            return res.status(status).json({ error: status === 413 ? 'analytics.batch_too_large' : 'analytics.invalid_batch' });
        });
    };
    const requireBearer = (req, res, next) => /^Bearer [^\s]+$/.test(req.get('Authorization') || '')
        ? next() : res.status(401).json({ error: 'analytics.service_token_required' });
    const sourceOnly = (req, res, next) => {
        const source = req.principal?.sub;
        if (!sources.has(source)) return res.status(403).json({ error: 'analytics.source_denied' });
        return next();
    };
    const limit = rateLimit({ windowMs: 60000, limit: 300, keyGenerator: (req) => req.principal.sub, standardHeaders: 'draft-7',
        legacyHeaders: false, handler: (_req, res) => res.status(429).json({ error: 'analytics.rate_limited' }) });
    r.post('/ingest', noStore, requireBearer, guard, sourceOnly, limit, json, async (req, res) => {
        if (!ready()) return unavailable(res);
        const source = req.principal.sub;
        const events = store.validateBatch(req.body, sources.get(source), clock());
        if (events === null) return res.status(400).json({ error: 'analytics.invalid_batch' });
        if (events === false) return res.status(403).json({ error: 'analytics.site_denied' });
        try {
            const eligible = accountEnabled ? events : events.map((e) => e.account ? { ...e, account: null } : e);
            return res.status(202).json(await store.ingest(req.app.locals.db, source, eligible));
        } catch (err) {
            console.warn('[Analytics P1] insert failed:', err.code || 'db_error');
            return unavailable(res);
        }
    });
    const sites = new Set([...sources.values()].flatMap((s) => [...s]).sort());
    if (publicSummary) r.get('/summary', noStore, rateLimit({
        windowMs: 60000, limit: 120, standardHeaders: 'draft-7', legacyHeaders: false,
    }), async (req, res) => {
        if (!ready()) return unavailable(res);
        const q = req.query;
        const grain = q.granularity === undefined ? 'day' : q.granularity;
        const days = q.days === undefined ? grain === 'hour' ? 1 : 7 : typeof q.days === 'string' && /^[1-9]\d?$/.test(q.days) ? Number(q.days) : NaN;
        if (Object.keys(q).some((k) => k !== 'days' && k !== 'granularity') || (grain !== 'hour' && grain !== 'day')
            || !Number.isInteger(days) || days < 1 || days > (grain === 'hour' ? 2 : 30)) {
            return res.status(400).json({ error: 'analytics.invalid_window' });
        }
        try {
            const result = await store.summary(req.app.locals.db, sites, { days, grain, now: clock() });
            return res.set('Cache-Control', 'public, max-age=30').set('Access-Control-Allow-Origin', '*').json(result);
        } catch (err) {
            console.warn('[Analytics P1] summary failed:', err.code || 'db_error');
            return unavailable(res);
        }
    });
    return r;
}

function configure(env, config, { makeGuard, ready }) {
    if (env.NETWORK_ANALYTICS_P1 !== '1') return null;
    if (!capabilities.get(INGEST_CAP) || !config.db.directUrl) {
        console.warn('[Analytics P1] disabled: registered capability and direct DB maintenance are required');
        return null;
    }
    let sources;
    try { sources = parseSourceSites(env.NETWORK_ANALYTICS_P1_SOURCES); }
    catch { console.warn('[Analytics P1] disabled: invalid explicit source/site configuration'); return null; }
    if (!sources.size) return null;
    return routes({ guard: makeGuard(INGEST_CAP), sources, ready, publicSummary: env.NETWORK_ANALYTICS_P1_PUBLIC === '1',
        accountEnabled: env.NETWORK_ANALYTICS_P1_ACCOUNTS === '1' });
}

function maintenance({ db, directUrl, createDb, active }) {
    if (!directUrl) return null;
    let ready = false, working = null;
    const run = () => {
        if (!working) working = (async () => {
            // Switching collection off must not leave yesterday's personal rows unpruned. A never-activated
            // installation has no partition children and needn't open the owner connection for a no-op.
            if (!active() && !await db.prepare(`SELECT 1 FROM pg_inherits
                WHERE inhparent = to_regclass('analytics_p1_events') OR inhparent = to_regclass('analytics_p1_visitors')
                UNION ALL SELECT 1 FROM analytics_p1_receipts LIMIT 1`).get()) return;
            const owner = createDb({ url: directUrl, service: 'network-analytics-maintain', max: 1 });
            try { await store.rotate(owner, Date.now(), { create: active() }); ready = true; }
            finally { await owner.close(); }
        })().catch((err) => {
            ready = false;
            console.warn('[Analytics P1] maintenance failed:', err.code || 'db_error');
        }).finally(() => { working = null; });
        return working;
    };
    return { run, ready: () => ready };
}

module.exports = { INGEST_CAP, MOUNT, parseSourceSites, routes, configure, maintenance };
