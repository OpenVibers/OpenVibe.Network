'use strict';
/**
 * Developer-project policy (roadmap Wave 20, ADR-014): which capabilities a third-party app may ever
 * hold, which audience a capability belongs to, and whether a receiver accepts a sandbox token.
 *
 * Grantability comes from the capability's `visibility` in openvibe-contracts:
 *   public       grantable to apps (may appear in a project's allowance, including a default one)
 *   partner      grantable only when staff put it in one project's allowance by hand, never through
 *                the default or the sandbox allowance
 *   first-party  never grantable to apps: only first-party service principals hold these
 *   internal     never grantable to apps
 * A capability must also be `active` (not planned, deprecated or retired) to be granted.
 */
const { capabilities } = require('openvibe-contracts');

const GRANTABLE_VISIBILITIES = new Set(['public', 'partner']);
const DEFAULT_ALLOWANCE_VISIBILITIES = new Set(['public']);
const ENVIRONMENTS = ['sandbox', 'production'];
const DEFAULT_AGENT_HOST_SERVICES = ['actor'];
const ENVIRONMENT_POLICIES = { sandbox: ['sandbox'], 'sandbox+production': ['sandbox', 'production'] };

/** { grantable, code, reason } for one capability id. */
function grantability(id) {
    const cap = capabilities.get(String(id || ''));
    if (!cap) return { grantable: false, code: 'grant.unknown_capability', reason: `no capability ${id} in the catalog` };
    if (!GRANTABLE_VISIBILITIES.has(cap.visibility)) return { grantable: false, code: 'grant.not_grantable', reason: `${id} is ${cap.visibility}; only public capabilities are granted to apps` };
    if (cap.status !== 'active') return { grantable: false, code: 'grant.not_grantable', reason: `${id} is ${cap.status}` };
    return { grantable: true, code: null, reason: null, capability: cap };
}

const isGrantable = (id) => grantability(id).grantable;

/** The audience a capability is invoked at: its owning service (openvibe.<owner>). */
function audienceOf(id) {
    const cap = capabilities.get(String(id || ''));
    return cap ? `openvibe.${cap.owner}` : null;
}

/**
 * Whether the installed catalog marks a capability sensitive (a consequential call: publish, delete, charge, …). Read
 * from the contract on every call and never guessed from the id, so a capability marked later counts at once. A
 * capability the catalog no longer knows is null ("unknown"), never false.
 */
function sensitivity(id) {
    const cap = capabilities.get(String(id || ''));
    return cap ? !!cap.sensitive : null;
}

/** Capabilities an app could ever be granted (the catalog view Codes shows). */
function grantableCatalog() {
    // What an app may ask for itself: public capabilities. Partner ones (e.g. tools.net.probe) are granted by staff only.
    return capabilities.manifests.filter(c => isGrantable(c.id) && c.visibility === 'public').map(c => ({
        id: c.id, owner: c.owner, audience: `openvibe.${c.owner}`, visibility: c.visibility, description: c.description || '',
        sensitive: sensitivity(c.id), resourceConstraints: c.resourceConstraints, quotaClass: c.quotaClass,
    }));
}

/**
 * Audiences that accept sandbox app tokens when DEV_SANDBOX_AUDIENCES is unset. Each of these keeps
 * sandbox traffic apart from real data: Media in a sandbox tenant, Events with env-marked events,
 * Tools with sandbox jobs, Codes with sandbox releases (an app managing its own, WS-N task 5), AI with
 * sandbox runs on free and local capacity only (ai.app.run, plan T6), Play with sandbox- titles of guests only,
 * never listed or counted (OpenVibe.Play's store), Billing with sandbox Vibes and sandbox Balance only (Vibes Pay
 * test charges, D12; real Vibes are never touched). openvibe.network is deliberately not one of them.
 */
const DEFAULT_SANDBOX_AUDIENCES = Object.freeze(['openvibe.media', 'openvibe.events', 'openvibe.tools', 'openvibe.services', 'openvibe.ai', 'openvibe.quest', 'openvibe.play', 'openvibe.billing']);

/**
 * Capabilities every project's SANDBOX apps may hold without a staff decision when
 * DEV_SANDBOX_ALLOWANCE is unset. Only public, active capabilities of the installed contracts
 * catalog count: an id the catalog does not know (events.app.* before openvibe-contracts
 * v0.28.0; media.object.list and media.object.delete, Media's list and delete verbs, before the
 * contracts release that adds them) is left out until it does. Production apps never get these:
 * their allowance is staff-set.
 */
const DEFAULT_SANDBOX_ALLOWANCE = Object.freeze([
    'media.object.upload', 'media.object.read', 'media.object.list', 'media.object.delete',
    'events.app.publish', 'events.app.read', 'events.app.subscribe',
    'tools.job.create', 'tools.job.read', 'tools.job.cancel', 'tools.tool.read', 'tools.tool.run',
    'services.release.manage',
    'ai.app.run',
    // App quests (contracts 0.193.0): a sandbox app may define its quests; Quest counts production events only.
    'quest.app_quest.manage',
    // Game services: any developer tries Play on sandbox- titles of its own (guests only, unlisted, at most 3).
    'play.title.manage', 'play.result.write', 'play.player.read',
]);

/** Public + grantable only (the rule for every allowance that is not set by staff by hand). */
const publicOnly = (ids) => [...new Set(ids)].filter(id => grantability(id).grantable && DEFAULT_ALLOWANCE_VISIBILITIES.has(capabilities.get(id).visibility)).sort();

/**
 * Developer settings with defaults (config.developer is optional so tests can omit it).
 * For DEV_SANDBOX_AUDIENCES and DEV_SANDBOX_ALLOWANCE, unset (undefined/null) means the code
 * default above; set to an empty string means none.
 */
function settings(config) {
    const d = (config && config.developer) || {};
    const list = (v) => (Array.isArray(v) ? v : String(v || '').split(',')).map(s => String(s).trim()).filter(Boolean);
    const orDefault = (v, dflt) => (v === undefined || v === null ? dflt : v);
    const num = (v, dflt, min, max) => { const n = Number(v); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : dflt; };
    return {
        sandboxAudiences: new Set(list(orDefault(d.sandboxAudiences, DEFAULT_SANDBOX_AUDIENCES))),
        sandboxAllowance: publicOnly(list(orDefault(d.sandboxAllowance, DEFAULT_SANDBOX_ALLOWANCE))),
        credentialOverlapS: num(d.credentialOverlapS, 86400, 0, 7 * 86400),
        defaultAllowance: publicOnly(list(d.defaultAllowance)),
        maxProjectsPerOwner: num(d.maxProjectsPerOwner, 10, 1, 1000),
        maxAppsPerProject: num(d.maxAppsPerProject, 20, 1, 1000),
        // First-party services that may host agents (OAuth client ids, AGENT_HOST_SERVICES). Unset = actor; empty = none.
        agentHostServices: new Set(list(orDefault(d.agentHostServices, DEFAULT_AGENT_HOST_SERVICES))),
        // A confirmation asked again resumes the live one (NETWORK_CONFIRMATION_RESUME=1; off unless exactly true).
        confirmationResume: d.confirmationResume === true,
    };
}

/**
 * The capabilities one app may hold: the project's staff-set allowance, plus the sandbox allowance
 * for a sandbox app. `settings` is settings(config).
 */
function allowanceFor(project, app, s) {
    const out = new Set(JSON.parse((project && project.allowance) || '[]'));
    if (app && app.environment === 'sandbox') for (const id of (s || settings()).sandboxAllowance) out.add(id);
    return out;
}

/**
 * Why a token minted now for this app gets no token at all, or null. The one rule /oauth/token (tokens.js usableApp)
 * and the grant views share: a revoked app, an archived project, or an environment the project's policy does not allow.
 */
function appHeldBack(app, project) {
    if (!app || app.revoked_at) return 'app.revoked';
    if (!project || project.archived_at) return 'project.archived';
    if (!(ENVIRONMENT_POLICIES[project.environment_policy] || []).includes(app.environment)) return 'project.environment_not_enabled';
    return null;
}

/** A sandbox app asking for an audience that has not opted in to sandbox tokens (DEV_SANDBOX_AUDIENCES). */
const sandboxAudienceOff = (app, audience, s) => !!app && app.environment === 'sandbox' && !(s || settings()).sandboxAudiences.has(audience);

/**
 * Why one approved grant is left out of the app's tokens for `audience`, or null when a token minted now carries it.
 * This is the filter tokens.js effectiveGrants applies at mint: still grantable in the installed catalog, still owned
 * by the audience it was granted at, and inside the app's allowance now.
 */
function capabilityHeldBack(capability, audience, project, app, s) {
    const g = grantability(capability);
    if (!g.grantable) return g.code;
    if (audienceOf(capability) !== audience) return 'grant.audience_changed';
    if (!allowanceFor(project, app, s).has(capability)) return 'grant.beyond_allowance';
    return null;
}

/**
 * Receiver-side environment check. Tokens without `env` (first-party service principals) and
 * `env: production` pass; `env: sandbox` passes only when this audience opted in.
 * Returns { ok } or { ok: false, code, reason } (code token.sandbox_refused -> 401).
 */
function environmentDecision(claims, { acceptSandbox = false } = {}) {
    const env = claims ? claims.env : undefined;
    if (env === undefined || env === 'production') return { ok: true };
    if (env === 'sandbox') return acceptSandbox ? { ok: true } : { ok: false, code: 'token.sandbox_refused', reason: 'sandbox tokens are not accepted by this audience' };
    return { ok: false, code: 'token.invalid_claims', reason: `unknown env ${env}` };
}

/** Claims of a JWT whose signature the caller already verified. */
function unverifiedClaims(token) {
    try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}

module.exports = {
    GRANTABLE_VISIBILITIES, ENVIRONMENTS, ENVIRONMENT_POLICIES, DEFAULT_SANDBOX_AUDIENCES, DEFAULT_SANDBOX_ALLOWANCE,
    grantability, isGrantable, audienceOf, grantableCatalog, settings, allowanceFor, environmentDecision, unverifiedClaims,
    sensitivity, appHeldBack, sandboxAudienceOff, capabilityHeldBack,
};
