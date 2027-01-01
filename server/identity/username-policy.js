'use strict';

// One policy on Network. Individual sites consume its public projection, never grant a claim.
// The transport remains the existing 3–24 ASCII subset. Narrowing does not evict a current owner.
const contracts = require('openvibe-contracts');
const DAY = 86_400_000;
const NAME_RE = /^[A-Za-z0-9_]{3,24}$/;
// A signed-in account must not take a display name that looks like a guest label (Guest-7Q4KM), in any case and
// with the network username's underscore standing in for the dash.
const GUEST_LABEL_LIKE = /^guest[-_][a-z0-9]{5}$/;
const LEVELS = new Set(['STANDARD', 'EXTENDED_RESERVATION', 'INDEFINITE_RESERVATION', 'SYSTEM_RESERVED', 'MODERATION_RESTRICTED']);
const administrative = new Set(['SYSTEM_RESERVED', 'MODERATION_RESTRICTED']);
const special = [
    'admin', 'administrator', 'admins', 'moderator', 'moderation', 'root', 'system', 'staff',
    'support', 'security', 'official', 'helpdesk', 'live', 'openvibe', 'openvibers', 'openvibelivebot',
    'api', 'oauth', 'signin', 'signup', 'login', 'logout', 'register', 'settings', 'account', 'deleted',
    'accounts', 'anonymous', 'auth', 'my', 'me', 'www', 'robots', 'sitemap',
    ...contracts.services.manifests.flatMap(m => [m.id.replace(/-/g, ''), 'openvibe' + m.id.replace(/-/g, '')]),
];
// A provider's, a company's or a site's name, with any number behind it (google, google7, steam_2), is nobody's
// username from now on: a new one reads as that company's account. Accounts that already have one keep it (a refused
// spelling is checked at a claim or a rename, never at a sign-in or a lookup).
const BRANDS = new Set(['google', 'twitch', 'kick', 'discord', 'github', 'apple', 'youtube', 'microsoft', 'steam',
    'robotstreamer', 'openvibe', 'x', 'roblox', 'facebook', ...require('../auth/providers/presets').BY_ID.keys()].map(s => skeleton(s)));
const brandLike = (key, brands = BRANDS) => brands.has(skeleton(key.replace(/[0-9_]+$/, '')));
function list(text) { return String(text || '').split(',').map(s => s.trim()).filter(Boolean); }
// ASCII is not a complete anti-confusables strategy. Guard high-risk forms only; do not
// conflate ordinary users with each other (nor ever use a skeleton for lookup or login).
function skeleton(s) {
    return s.toLowerCase().replace(/_/g, '').replace(/[013457l]/g, c => ({ 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', l: 'i' })[c]);
}
// A requested flag is not an activation. Latch the attestation before serving;
// a late insert never turns on a running process.
let bootAttested = false;
let activationRequested = false;
const activationRefused = () => activationRequested && !bootAttested;
function enabled() {
    return bootAttested && process.env.NETWORK_USERNAME_ENABLED === '1';
}
async function initializeActivation(db, log = console) {
    bootAttested = false;
    activationRequested = process.env.NETWORK_USERNAME_ENABLED === '1';
    if (!activationRequested) return false;
    try {
        bootAttested = await db.tx(async t => {
            await t.exec("SET LOCAL statement_timeout = '2s'");
            return await t.prepare('SELECT reconciled FROM username_legacy_coverage WHERE reconciled').pluck().get() === true;
        });
    } catch {
        log.warn('[Username] Activation refused: could not verify legacy coverage. Username changes and reuse remain off.');
        return false;
    }
    if (!bootAttested) log.warn('[Username] Activation refused: legacy coverage is not attested. Username changes and reuse remain off.');
    return bootAttested;
}
function policy(explicitEnv) {
    const env = explicitEnv ?? process.env;
    const n = (key, fallback, min = 1, max = 10000) => {
        const raw = env['NETWORK_USERNAME_' + key];
        const v = raw === undefined ? fallback : Number(raw);
        if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error('Invalid NETWORK_USERNAME_' + key);
        return v;
    };
    const min_length = n('MIN_LENGTH', 3, 3, 24);
    const max_length = n('MAX_LENGTH', 24, min_length, 24);
    const cooldown_days = n('COOLDOWN_DAYS', 30, 1, 3650);
    const recovery_days = n('RECOVERY_DAYS', 14, 1, cooldown_days);
    const reservation_days = n('RESERVATION_DAYS', 90, recovery_days, 3650);
    const names = [...special, env.OWNER_USERNAME || 'alex', ...list(env.NETWORK_USERNAME_SYSTEM_NAMES)];
    return {
        min_length, max_length, cooldown_days, recovery_days, reservation_days,
        enabled: explicitEnv ? env.NETWORK_USERNAME_ENABLED === '1' : enabled(),
        extended_days: n('EXTENDED_DAYS', Math.max(365, reservation_days), reservation_days),
        case_per_minute: n('CASE_PER_MINUTE', 10),
        case_per_day: n('CASE_PER_DAY', 100),
        writes_per_minute: n('WRITES_PER_MINUTE', 60),
        availability_per_minute: n('AVAILABILITY_PER_MINUTE', 60),
        registrations_per_hour: n('REGISTRATIONS_PER_HOUR', 10),
        fresh_seconds: n('FRESH_SECONDS', 600, 1, 3600),
        receipt_days: n('RECEIPT_DAYS', 2, 1, 90),
        system: new Set(names.map(skeleton)),
        brands: BRANDS,
        restricted: new Set(list(env.NETWORK_USERNAME_RESTRICTED_NAMES).map(skeleton)),
        blocked: new Set(list(env.NETWORK_USERNAME_BLOCKED_SUBJECTS)),
        extended: new Set(list(env.NETWORK_USERNAME_EXTENDED_SUBJECTS)),
    };
}
function publicPolicy({ min_length, max_length, cooldown_days, recovery_days, reservation_days }) {
    return { min_length, max_length, cooldown_days, recovery_days, reservation_days };
}
function canonical(value, limits = { min_length: 3, max_length: 24 }) {
    // Compatibility for the installed Contracts release; newer releases own this primitive.
    if (contracts.usernames) return contracts.usernames.normalizeUsername(value, limits);
    if (typeof value !== 'string' || !NAME_RE.test(value) || /[^a-zA-Z0-9_]/.test(value) ||
        value.length < limits.min_length || value.length > limits.max_length) return null;
    return value.toLowerCase();
}
function validation(value, p = policy()) {
    const key = canonical(value, p);
    if (!key) return 'Use ' + p.min_length + '–' + p.max_length + ' letters, numbers or underscores.';
    if (key.startsWith('anon')) return 'Usernames cannot start with "anon".';
    if (GUEST_LABEL_LIKE.test(key)) return 'Usernames cannot look like a guest label.';
    const risk = skeleton(key);
    if (p.system.has(risk) || p.restricted.has(risk) || risk.startsWith('openvibe') || brandLike(key, p.brands)) return 'That username is unavailable.';
    return null;
}
function protection(row, user, p) {
    if (row.protection !== 'STANDARD') return row.protection;
    if (p.system.has(skeleton(row.canonical))) return 'SYSTEM_RESERVED';
    if (p.restricted.has(skeleton(row.canonical))) return 'MODERATION_RESTRICTED';
    return p.extended.has(user.subject_id) ? 'EXTENDED_RESERVATION' : 'STANDARD';
}
function deadline(level, at, p) {
    if (level === 'STANDARD') return at + p.reservation_days * DAY;
    if (level === 'EXTENDED_RESERVATION') return at + p.extended_days * DAY;
    return null;
}
// Database writers default to OFF (including an older binary or direct SQL).
// Only a writer transaction whose trusted config enables reuse can opt in.
async function setReuse(db, p = policy()) {
    await db.prepare("SELECT set_config('openvibe.username_reuse', CASE WHEN ? THEN pg_current_xact_id()::text ELSE '' END, true)")
        .get(p.enabled === true);
}
module.exports = { DAY, NAME_RE, LEVELS, administrative, brandLike, policy, enabled, initializeActivation, activationRefused, publicPolicy, canonical, validation, protection, deadline, setReuse };
