'use strict';
/**
 * Network's own owner settings over the internal config protocol (openvibe-shared/config, plan §AB.20).
 *
 *   GET  /internal/config                     every namespace: network.signin here
 *   …    /internal/config/network.signin     the store's own routes (values, history, rollback, secrets, test)
 *
 * Network's admin proxy (server/admin/ai-config-proxy.js) reaches a *service* at its /internal/config; for Network's
 * own namespace the owner's panel needs no service token at all, because the panel and the store are one process. So
 * this mount is shape-only for the proxy contract, and the Setup tab reads Network's rows through
 * GET /api/admin/signin (server/admin/signin.js), which calls the same store directly.
 *
 * Everything here is owner only and loopback only: it holds Network's provider secrets' route surface.
 */
const express = require('express');
const configNs = require('./config');
const presets = require('./presets');
const health = require('./health');
const { requireOwner } = require('../owner-guard');

function createInternalConfig({ log = console } = {}) {
    const r = express.Router();
    // Loopback only: a proxied request (any x-forwarded-* header) is not this Network talking to itself.
    r.use((req, res, next) => {
        if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']) {
            return res.status(404).json({ code: 'config.not_found', error: 'no such route' });
        }
        next();
    });
    r.use(requireOwner);

    r.get('/', async (req, res) => {
        try {
            const db = req.app.locals.db;
            const base = String((req.app.locals.config || {}).baseUrl || 'https://openvibe.network');
            const store = await configNs.forDb(db, base);
            res.json({ namespaces: [await store.summary()] });
        } catch (err) {
            log.error(`[SignIn] /internal/config: ${String(err && err.message).slice(0, 160)}`);
            res.status(500).json({ code: 'config.internal', error: 'the configuration request failed' });
        }
    });

    r.get('/:namespace', async (req, res) => {
        try {
            const db = req.app.locals.db;
            const base = String((req.app.locals.config || {}).baseUrl || 'https://openvibe.network');
            const store = await configNs.forDb(db, base);
            if (req.params.namespace !== configNs.NAMESPACE) return res.status(404).json({ code: 'config.namespace_not_found', error: 'no such configuration namespace' });
            res.json(await store.summary());
        } catch (err) {
            log.error(`[SignIn] /internal/config: ${String(err && err.message).slice(0, 160)}`);
            res.status(500).json({ code: 'config.internal', error: 'the configuration request failed' });
        }
    });

    return r;
}

// The keys themselves, not only the service (12-06: a wrong id or secret still showed "passed", because the test only
// reached the sign-in page): a token request with a code that cannot exist. Providers check the client before the code,
// so "invalid_client" means the id or secret is wrong, and an answer about the code (invalid_grant, GitHub's
// bad_verification_code, Twitch's "Invalid authorization code") means they are right. Nothing is granted: there is no code.
const CLIENT_REFUSED = /invalid_client|incorrect_client_credentials|unauthorized_client|invalid client/i;
const CODE_REFUSED = /invalid_grant|bad_verification_code|authorization code|invalid code|invalid "code"|redirect_uri/i;

async function checkClient(fetchImpl, p, tokenEndpoint, values, baseUrl) {
    const clientId = String(values.client_id || '');
    const clientSecret = String(values.client_secret || '');
    if (!clientId || !clientSecret || !/^https:\/\//.test(String(tokenEndpoint || ''))) return null;
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: 'openvibe-setup-check-not-a-code', redirect_uri: `${baseUrl}/api/auth/connect/${p.id}/callback` });
    const headers = { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' };
    if (['client_secret_basic', 'basic_with_secret'].includes(p.authMethod || 'client_secret_post')) headers.authorization = require('./oauth2').basicAuth(clientId, clientSecret);
    else { form.set(p.clientIdParam || 'client_id', clientId); form.set('client_secret', clientSecret); }
    // A provider whose answer to a made-up code says nothing about the keys (Kick): an app token, which belongs to nobody and is thrown away.
    const appToken = p.keyCheck === 'client_credentials';
    if (appToken) { form.set('grant_type', 'client_credentials'); form.delete('code'); form.delete('redirect_uri'); }
    // A provider that requires PKCE answers a request without a verifier "Missing required parameter [code_verifier]",
    // whatever the keys (12-07 X: right keys showed "could not be confirmed"). With one, it judges the keys first.
    else if (p.pkce && p.pkce !== 'none') form.set('code_verifier', 'openvibe-setup-check-verifier-not-a-real-one-0000');
    const res = await fetchImpl(tokenEndpoint, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(8000), redirect: 'error' });
    const text = (await res.text().catch(() => '')).slice(0, 2000);
    let j = {};
    try { j = JSON.parse(text) || {}; } catch { j = {}; }
    const said = [j.error, j.error_description, j.message].filter((x) => typeof x === 'string').join(' ');
    const code = typeof j.error === 'string' ? ` (${j.error.slice(0, 40)})` : '';
    // A switched-off or deleted registration (Google's disabled_client/deleted_client) is not "wrong keys": the keys are
    // fine and the provider refuses them all the same, so the sign-in page must not offer it (plan new 31).
    const off = health.registrationOff(said);
    if (off) {
        const fix = off === 'deleted_client'
            ? `make a new app there, save its client id and secret here`
            : `turn the app back on in ${p.name}'s developer console`;
        return { ok: false, unavailable: off, message: `${p.name} says this app is ${off === 'deleted_client' ? 'deleted' : 'switched off'} (${off}). ${p.name} is hidden from the sign-in page until a Test passes: ${fix}, then press Test again.` };
    }
    if (CLIENT_REFUSED.test(said) || res.status === 401) return { ok: false, message: `${p.name} refused the client id or secret${code}.` };
    if (appToken && res.status === 200 && typeof j.access_token === 'string') return { ok: true, message: `${p.name} accepted the client id and secret.` };
    if (CODE_REFUSED.test(said)) return { ok: true, message: `${p.name} accepted the client id and secret (a test code was refused, as it should be).` };
    return { ok: false, message: `${p.name}'s token service answered HTTP ${res.status}${code}: the keys could not be confirmed.` };
}

/** The provider's settings as this Test reads them, as a one-way digest (health.settingsOf). */
async function settingsDigest(db, baseUrl, providerId) {
    return health.settingsOf(await configNs.forDb(db, baseUrl), providerId);
}

/**
 * One line for the owner's Setup row: what the provider's own site answers with the stored keys. A registration the
 * provider calls switched off or deleted marks the provider unavailable (health.js); a key check that passes marks it
 * usable again; wrong keys leave that as it was. Every answer that checked the keys takes its place in line by when
 * its Test started (`ticket`, from Setup's proxy, or taken here), and is recorded only when it is about the settings in
 * use now and no newer Test is recorded. Otherwise, or when it cannot be saved, the answer is `unknown: true` and says
 * the page's state is unknown, never that it changed: Setup keeps its last confirmed answer (setup.js latestTests).
 */
async function testProvider(opts) {
    const at = Number.isSafeInteger(opts.ticket) && opts.ticket > 0 ? opts.ticket : health.ticket(typeof opts.now === 'function' ? opts.now() : Date.now());
    const p = presets.BY_ID.get(opts.providerId);
    let before = null;
    try { before = p ? await settingsDigest(opts.db, opts.baseUrl, opts.providerId) : null; } catch { /* runTest says why */ }
    const out = await runTest(opts);
    if (!out || !out.checked) return out ? { ok: out.ok, message: out.message } : out;
    // Only "off" and "accepted" are about the registration; wrong keys (or an answer that confirms nothing) only take
    // their place in line, so an older answer that finishes later cannot stand over them.
    const confirms = !!out.unavailable || out.ok;
    const unknown = (why) => ({ ok: false, unknown: true, message: `Unknown: ${why} This answer did not change whether ${p.name} is offered on the sign-in page. Press Test again.` });
    const changed = () => unknown(`${p.name}'s settings changed while this Test ran, so its answer is about keys no longer in use.`);
    try {
        if (!before || before !== await settingsDigest(opts.db, opts.baseUrl, opts.providerId)) return changed();
        if (!(await health.record(opts.db, opts.providerId, out.unavailable || null, at, before, { keep: !confirms }))) {
            return unknown('a newer Test of these settings is already recorded, so this older answer was not.');
        }
        // A save that landed while the answer was written: the row is about the old settings and counts for nothing.
        if (before !== await settingsDigest(opts.db, opts.baseUrl, opts.providerId)) return changed();
    } catch {
        return unknown(`${p.name} answered, but the answer could not be saved.`);
    }
    return { ok: out.ok, message: out.message };
}

async function runTest({ db, baseUrl, providerId, fetch: fetchImpl = globalThis.fetch }) {
    const p = presets.BY_ID.get(providerId);
    if (!p) return { ok: false, message: 'No such sign-in provider.' };
    const store = await configNs.forDb(db, baseUrl);
    if (!configNs.isEnabled(store, providerId)) {
        const missing = presets.fieldsOf(p).filter((f) => !(p.optionalFields || []).includes(f) && !(configNs.valuesOf(store, providerId)[f]));
        return { ok: false, message: missing.length ? `Not set up yet: still missing ${missing.map((f) => `${providerId}.${f}`).join(', ')}.` : `${p.name} is switched off.` };
    }
    try {
        if (p.kind === 'oidc' || p.kind === 'apple') {
            const res = await fetchImpl(`${p.issuer || p.discoveryIssuer}/.well-known/openid-configuration`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(6000), redirect: 'error' });
            if (!res.ok) return { ok: false, message: `${p.name}'s discovery document answered HTTP ${res.status}.` };
            if (p.kind === 'oidc' && !p.issuerTemplate) {
                // A discovery answer that is not its document (a page, junk, no https token endpoint) leaves the keys
                // unchecked: that is not working, never "reachable".
                const meta = await res.json().catch(() => null);
                const tokenEndpoint = meta && typeof meta.token_endpoint === 'string' ? meta.token_endpoint : '';
                if (!/^https:\/\//.test(tokenEndpoint)) return { ok: false, message: `${p.name}'s discovery document named no token endpoint, so the keys could not be checked.` };
                const checked = await checkClient(fetchImpl, p, tokenEndpoint, configNs.valuesOf(store, providerId), baseUrl);
                if (checked) return { ...checked, checked: true };
            }
            return { ok: true, message: `${p.name} answered: its sign-in service is reachable.` };
        }
        if (p.kind === 'oauth2') {
            const res = await fetchImpl(p.authorize, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(6000) });
            if (res.status >= 500) return { ok: false, message: `${p.name}'s sign-in page answered HTTP ${res.status}.` };
            const checked = p.token ? await checkClient(fetchImpl, p, p.token, configNs.valuesOf(store, providerId), baseUrl) : null;
            if (checked) return { ...checked, checked: true };
            return { ok: true, message: `${p.name}'s sign-in page answered HTTP ${res.status}.` };
        }
        const res = await fetchImpl(p.endpoint, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(6000) });
        return res.status < 500 ? { ok: true, message: `Steam's OpenID endpoint answered HTTP ${res.status}.` } : { ok: false, message: `Steam's OpenID endpoint answered HTTP ${res.status}.` };
    } catch (err) {
        return { ok: false, message: `${p.name} did not answer: ${String(err && err.message || 'no response').slice(0, 160)}` };
    }
}

module.exports = { createInternalConfig, testProvider, checkClient };
