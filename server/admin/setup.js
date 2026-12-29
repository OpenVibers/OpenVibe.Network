'use strict';
/**
 * The owner's Setup tab (OWNER-SETUP-AND-ADMIN-CLARITY-DESIGN, 2026-11-07, section 1): one checklist of everything
 * only the owner can give the network — keys, accounts, caps — and the few things to do elsewhere (legal
 * registrations, DNSSEC at the registrar, a provider top-up).
 *
 *   GET  /api/admin/setup                 every row, grouped, Needed first, with the counted summary
 *   GET  /api/admin/setup?service=<id>    the same, with that one service given its full time (its "Try again")
 *   GET  /api/admin/setup?kept=1          also the rows a service that does not answer now gave last time (kept_at)
 *   POST /api/admin/setup/tasks/:key      { done, evidence } marks one of Network's own to-dos done (or not done)
 *   POST /api/admin/setup/sign-in-check   "Check all now" under Sign-in apps: the sign-in key watch's check, right away
 *                                         (server/auth/providers/watch.js checkAll), one answer per switched-on app
 * The GET also carries email_limits: Network's daily email limits and which one applies (../notifications/email-limits.js).
 *
 * Owner only on every route. Setup holds no value: a key row is a field of the owning service's config namespace
 * that carries x-owner-input (openvibe-shared 4.125.0), read through the owner settings proxy's caller
 * (server/admin/ai-config-proxy.js) with Network's token and the owner in X-OV-Subject. Saving, removing and testing
 * a key go through that proxy's routes, with its fresh sign-in rule, vault, audit and alerts. The state of a row:
 *   Needed       unset, and x-required-for names what waits on it
 *   Not working  set, and its last test (an ai_config_test audit row for the value set now, from Test or Check all now) failed
 *   Not tested   set, and the service can test it, but no test has passed for the value set now: saved is not
 *                proof it works (plan 332), so it is not counted as connected until its first test passes. Only a
 *                test that ran against the value set now counts (its digest matches); one that could not tell
 *                (unverified) decides nothing, and a slow older test never replaces a newer one
 *   Connected    set, and not failing (tested and passed, or a value the service cannot test); a to-do marked done (a legal one with its proof)
 *   Optional     unset, and nothing waits on it
 * The to-dos are Network's own namespace, network.setup (openvibe-shared/config), so marking one done is a revision
 * with its actor, history and rollback like any other setting.
 * A legal to-do records its proof (plan new 332): who checked it, when, and a link or a note of what shows it is done
 * (NCMEC's confirmation, the Copyright Office's agent record, the Public Suffix List's merged change). Marking one done
 * without that proof is refused; one marked done before proof was asked for stays done, flagged proof_missing, so the
 * page asks for it, and is counted Needed (or Optional) as before its mark: adding the proof is still the owner's to do.
 * The proof text is kept in its own namespace, network.setup_proof, never in the audit row; network.setup keeps exactly
 * the { done_at, done_by } the previous release validates (its schema refuses any other member, so a proof kept there
 * would make every Mark done fail after a rollback). A proof names the done_at of the mark it was given with and counts
 * only for that mark.
 * Dependent steps are one owner action (plan new 381): the needed keys of one sign-up (the same service, namespace,
 * account and feature) and a to-do that can only follow another carry `after` and sit under the row that leads them;
 * counts.actions is how many things really wait on the owner's input: Needed rows, a dependent step counted once with
 * its lead. A key that is set but failing is never folded in and never an action: a provider error stays its own Not
 * working row, counted in counts.not_working only. One provider account asked for by two services (AI's Hetzner server
 * key, Host's read-only Hetzner token) is one action too: the groups of alternatives prefer the provider they share or
 * one the owner already has, and the second service's key carries after.why 'same_account' under the first. Needed
 * OAuth keys of two sign-ups made at one provider console share one owner sign-in record (sign_ins, each row's
 * sign_in) and count once.
 * A saved key not tested yet is never an action either: a Not tested row, counted in counts.untested only (plan 332).
 * A provider problem (plan new 381; setup-sweep-2026-12-08: "a provider-owned broken CAPTCHA isn't solved by asking
 * the owner to retry") is a dated note the owner keeps on a Needed or Not working row: the provider's CAPTCHA is
 * broken, it stopped issuing these, or it is deciding an access, billing or identity approval. The row is then
 *   Provider     what it waits on is the provider's, since the day noted: not an action, not an error
 * until the note is 30 days old: then the row is what it was again, with "look whether it still holds", since old
 * evidence is not current. A note is kept as a setup_problem audit row (newest wins, a clear is a row too), has no
 * account identifiers (an email or a long number is refused), and nothing here retries, signs in or buys anything.
 * When the notes cannot be read, that is not "no note": each row that could carry one says its note is not known
 * (problem.unknown, counts.unknown, problems_read false) and is not counted as one more thing that needs the owner.
 * Registrar access is one prerequisite row (plan new 381; owner-audit-1208: "registry/API provisioning differs between
 * sandbox and production, and funding or identity eligibility differs from usable capability"): the owner's three
 * answers about the registrar whose keys Domains holds (a real or a test (sandbox) key, money on the account, the
 * registrar's yes for real domains), bound to the keys saved when he answered. It is Connected, and so real capacity,
 * only when that registrar's keys are connected, answered by Domains now (never rows kept from an earlier answer), and
 * all three say yes for the keys saved now. The answers are kept in their own namespace, network.setup_registrar, so
 * network.setup stays exactly what the previous release validates.
 *
 *   POST /api/admin/setup/problems        { id, kind, note? } notes one (kind null clears it)
 *   POST /api/admin/setup/registrar       { registrar, basis, key, funded, eligible } keeps the registrar access answers
 *
 * test/admin-setup-registrar-access.test.js
 *
 * Service by service (setup-v2-plan.md:53): each service has SECTION_WAIT_MS to answer, so a slow one never holds the
 * page; it is named (services[].slow, retry) and ?service= tries it alone with the full time. A service that does not
 * answer keeps the rows it gave last time, with kept_at, unless a change to it was saved through the proxy since; only a
 * reader that asks for them (?kept=1) and says they are old gets them, so a page of the release before, or any reader that
 * does not know kept_at, never shows them as if the service had just said so.
 *
 * test/setup.test.js, test/setup-sections.test.js
 */
const crypto = require('crypto');
const express = require('express');
const config = require('openvibe-shared/config');
const { requireOwner } = require('../auth/owner-guard');
const siteConfig = require('./site-config');
const signinNs = require('../auth/providers/config');
const { createServiceCaller, SERVICES, label, triedDigest, testedDigest, testScope, testOutcome, TRIED_UNKNOWN, normaliseSummary, secretMarkers, changesTo } = require('./ai-config-proxy');
const emailLimits = require('../notifications/email-limits');

const NAMESPACE = 'network.setup';
const LIST_TIMEOUT_MS = 4000;
// How long the checklist waits for each service before it answers without it (it says which, and each can be tried again).
const SECTION_WAIT_MS = 1500;
const TESTS_READ = 1000;
const STATES = ['needed', 'provider', 'not_working', 'untested', 'connected', 'optional'];
const STATE_RANK = Object.fromEntries(STATES.map((s, i) => [s, i]));
// The groups and their order come with openvibe-shared (config.OWNER_INPUT_GROUPS, 4.125.0). The same list is here
// for a Network still pinned to an older release; a row with a group neither knows lands in "Other".
const GROUPS = config.OWNER_INPUT_GROUPS || Object.freeze({
    money: 'Money', 'ai-providers': 'AI providers', gpus: 'GPUs', voices: 'Voices', 'chat-apps': 'Chat apps',
    'sign-in-apps': 'Sign-in apps', 'data-sources': 'Data sources', 'design-publishing': 'Design and publishing',
    domains: 'Domains', email: 'Email', legal: 'Legal and registrations',
});
const GROUP_IDS = Object.keys(GROUPS);
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
// A to-do that can only be done after another one: CSAM scanning is turned on with the email NCMEC gives at registration.
const TASK_AFTER = Object.freeze({ csam_scanning: 'ncmec_registration' });
const REGISTRARS_NS = 'domains.registrars';
const ACCESS = 'registrar_access';
const ACCESS_WORDS = Object.freeze({
    key: { real: 'Real key', sandbox: 'Test (sandbox) key', unknown: 'Not answered' },
    funded: { yes: 'Yes, or it needs none', no: 'No', unknown: 'Not answered' },
    eligible: { yes: 'Yes', no: 'No, or still waiting', unknown: 'Not answered' },
});
const ACCESS_ANSWERS = Object.freeze(Object.fromEntries(Object.entries(ACCESS_WORDS).map(([k, w]) => [k, Object.keys(w)])));
const answer = (title, description, k) => ({
    type: 'string', enum: ACCESS_ANSWERS[k], title, description,
    'x-enum-labels': Object.fromEntries(Object.entries(ACCESS_WORDS[k]).map(([v, label]) => [v, { label }])),
});
// A to-do in this group is a legal or technical gate: done means proof is recorded, not just a click (plan new 332).
const PROOF_GROUP = 'legal';
const EVIDENCE_MAX = 500;

// What a provider problem can be, and why it is not the owner's to retry. The wording is the page's (js/admin/setup.js).
const PROBLEMS = Object.freeze({
    captcha_broken: 'Its CAPTCHA is broken',
    issuance_discontinued: 'It stopped giving these out',
    waiting_iam: 'Waiting on its access approval',
    waiting_billing: 'Waiting on its billing approval',
    waiting_identity: 'Waiting on its identity check',
});
const PROBLEM_STALE_DAYS = 30;
const PROBLEMS_READ = 500;
const ROW_ID_RE = /^[a-z][a-z0-9-]{0,40}\/[a-z][a-z0-9._-]{0,100}\/[A-Za-z0-9._-]{1,100}$/;
// No account identifiers in a note (cleanup-review: surface the step without keeping the owner's account ids): an email,
// or 7 or more digits, also written in groups ("1234-5678-9012", how AWS shows an account; "123.456.789"). A date is
// not an identifier ("Asked on 2026-12-08", "12/08/2026"), so dates are taken out before the digits are counted.
const IDENTIFIER_RE = /[^\s@]+@[^\s@]+\.[^\s@]+|\d(?:[ ._/-]?\d){6,}/;
const DATE_RE = /\b(?:\d{4}-(?:0?[1-9]|1[0-2])-(?:0?[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[./-](?:0?[1-9]|[12]\d|3[01])[./-](?:\d{4}|\d{2}))\b/g;
const hasIdentifier = (note) => IDENTIFIER_RE.test(String(note).replace(DATE_RE, ' '));
const isProblem = (kind) => typeof kind === 'string' && Object.hasOwn(PROBLEMS, kind);

const DONE = Object.freeze({
    type: ['object', 'null'],
    additionalProperties: false,
    properties: {
        done_at: { type: 'string', maxLength: 40, title: 'Done on', description: 'When the owner marked it done, as an ISO date and time.' },
        done_by: { type: 'string', maxLength: 80, title: 'Done by', description: 'The username of the person who marked it done (the owner).' },
    },
});
const task = (title, description, ownerInput, requiredFor) => ({
    ...DONE, title, description, 'x-owner-input': ownerInput, ...(requiredFor ? { 'x-required-for': requiredFor } : {}),
});

/**
 * Network's own to-dos: things only the owner can do, somewhere else, that have no key to store. Each value is
 * { done_at, done_by } once marked done.
 */
const TASKS_SCHEMA = Object.freeze({
    title: 'Owner to-dos',
    description: 'Things only the owner can do outside OpenVibe, with no key to keep: registrations, records at the registrar and top-ups. Mark one done when it is.',
    type: 'object',
    additionalProperties: false,
    properties: {
        provider_topup: task('Top up the prepaid AI balances',
            'Some AI providers run on a prepaid balance. When one runs out, OpenVibe pauses that provider and uses the next one. Mark it done after a top-up.',
            { group: 'money', unlocks: 'Keeps the AI providers that run on a prepaid balance answering.', get_it_at: 'https://openvibe.exchange/console/providers', get_it_how: 'Open Providers in the AI console, see which balance is low, and top it up on that provider\'s own site.' }),
        dnssec_records: task('Add the DNSSEC records at the registrar',
            'Signs OpenVibe\'s domains so nobody can answer for them with false addresses. Cloudflare makes one DS record per domain; it works once the registrar has it.',
            { group: 'domains', unlocks: 'Protects every OpenVibe domain from forged DNS answers.', get_it_at: 'https://developers.cloudflare.com/dns/dnssec/', get_it_how: 'Turn on DNSSEC for each domain in Cloudflare (DNS, then Settings), then copy its DS record to the registrar.' }),
        ncmec_registration: task('Register with NCMEC\'s CyberTipline',
            'Registers OpenVibe as a service that reports child sexual abuse material to NCMEC, which US law asks of any site people upload to. Mark it done once NCMEC confirms.',
            { group: 'legal', unlocks: 'Lets OpenVibe report child abuse imagery to the authorities, as the law requires.', get_it_at: 'https://www.missingkids.org/gethelpnow/cybertipline', get_it_how: 'Follow the link for electronic service providers and ask for an ESP account for OpenVibe.' },
            'Reporting abuse imagery as US law requires'),
        csam_scanning: task('Turn on CSAM scanning',
            'Cloudflare compares every image OpenVibe serves with known child abuse imagery and tells you when one matches. It needs the NCMEC registration; nothing changes for people.',
            { group: 'legal', unlocks: 'Finds known child abuse imagery among the pictures OpenVibe serves, so it can be removed and reported.', get_it_at: 'https://developers.cloudflare.com/cache/reference/csam-scanning/', get_it_how: 'In the Cloudflare dashboard open Caching, then Configuration, and turn on the CSAM Scanning Tool with the email NCMEC has.' },
            'Finding known abuse imagery'),
        dmca_agent: task('Name a DMCA agent',
            'Registers the person who receives copyright takedown notices with the US Copyright Office. Without it, OpenVibe can lose the protection the law gives it for what people upload.',
            { group: 'legal', unlocks: 'Keeps OpenVibe protected when someone uploads what they do not own.', get_it_at: 'https://dmca.copyright.gov/osp/', get_it_how: 'Make an account, register OpenVibe as a service provider and name the agent. It costs $6 and is renewed every three years.' },
            'Safe harbour for what people upload'),
        public_suffix_list: task('Add people\'s site domain to the Public Suffix List',
            'Tells browsers that each subdomain where a person\'s own site lives belongs to someone different, so one person\'s site can never read another\'s cookies.',
            { group: 'legal', unlocks: 'Keeps people\'s own sites from reading each other\'s cookies in every browser.', get_it_at: 'https://github.com/publicsuffix/list/wiki/Guidelines', get_it_how: 'Open a pull request to the list\'s private section and add the _psl TXT record it asks for at the registrar.' }),
    },
});

// The proof each legal to-do was marked done with (plan new 332), apart from network.setup (see the header).
const PROOF_NAMESPACE = 'network.setup_proof';
const PROOF = Object.freeze({
    type: ['object', 'null'],
    additionalProperties: false,
    properties: {
        done_at: { type: 'string', maxLength: 40, title: 'For the mark of', description: 'The done_at of the done mark this proof was given with; a later mark needs its own.' },
        evidence: { type: 'string', maxLength: EVIDENCE_MAX, title: 'Proof', description: 'How the person who checked it knows it is done: a link to the confirmation, or a short note such as the registration number.' },
    },
});
const PROOF_SCHEMA = Object.freeze({
    title: 'Proof of the owner to-dos',
    description: 'What shows each legal or registration to-do is done: a link to the confirmation, or a short note. Kept with the done mark it was given with.',
    type: 'object',
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(TASKS_SCHEMA.properties).filter(([, p]) => p['x-owner-input'].group === PROOF_GROUP)
        .map(([k, p]) => [k, { ...PROOF, title: `Proof: ${p.title}`, description: `What shows "${p.title}" is done.` }])),
});

// The owner's answers behind Setup's "Registrar access" row, in a namespace of their own (network.setup_registrar): not a
// to-do, and never a member of network.setup, whose schema the previous release validates whole on every Mark done.
// No account name or number is kept.
const REGISTRAR_NAMESPACE = 'network.setup_registrar';
const REGISTRAR_SCHEMA = Object.freeze({
    title: 'Registrar access',
    description: 'The owner\'s answers about the registrar account whose keys OpenVibe.Domains holds: a real or a test key, money on the account, the registrar\'s yes for real domains.',
    type: 'object',
    additionalProperties: false,
    properties: {
        [ACCESS]: {
            type: ['object', 'null'], additionalProperties: false, title: 'Registrar access',
            description: 'The owner\'s answers about the registrar account whose keys OpenVibe.Domains holds, kept with the keys they were given for.',
            properties: {
                registrar: { type: 'string', maxLength: 80, title: 'Registrar', description: 'The registrar the answers are about, as Setup names it (Namecheap domains).' },
                basis: { type: 'string', pattern: '^[0-9a-f]{16}$', title: 'For the keys', description: 'A digest of the keys saved when the owner answered: new keys make the answers old.' },
                key: answer('Key', 'A real key, or a test (sandbox) key that runs no real domain.', 'key'),
                funded: answer('Money on the account', 'Whether the account has the money or spend the registrar asks for before its API renews or buys.', 'funded'),
                eligible: answer('Allowed for real domains', 'Whether the registrar has said yes to this account running real domains through its API.', 'eligible'),
                at: { type: 'string', maxLength: 40, title: 'Answered on', description: 'When the owner answered, as an ISO date and time.' },
                by: { type: 'string', maxLength: 80, title: 'Answered by', description: 'The username of the person who answered (the owner).' },
            },
        },
    },
});

const byDb = new WeakMap();
const proofByDb = new WeakMap();
const registrarByDb = new WeakMap();
/** A config store of Network's own (openvibe-shared/config), one per database handle and namespace. */
async function ownStore(cache, db, log, namespace, schema) {
    if (cache.has(db)) return cache.get(db);
    const ready = config.createConfigStore({
        db, service: 'network', namespace, schema,
        log: { info: () => {}, warn: (m) => (log.warn || log.log || (() => {})).call(log, `[Setup] ${m}`), error: (m) => (log.error || log.warn || (() => {})).call(log, `[Setup] ${m}`) },
    });
    cache.set(db, ready);
    try { return await ready; } catch (err) { cache.delete(db); throw err; }
}
/** Network's own to-do store (namespace network.setup). */
const tasksStore = (db, log = console) => ownStore(byDb, db, log, NAMESPACE, TASKS_SCHEMA);
/** The proof of the legal to-dos (namespace network.setup_proof). */
const proofStore = (db, log = console) => ownStore(proofByDb, db, log, PROOF_NAMESPACE, PROOF_SCHEMA);
/** The owner's registrar access answers (namespace network.setup_registrar). */
const registrarStore = (db, log = console) => ownStore(registrarByDb, db, log, REGISTRAR_NAMESPACE, REGISTRAR_SCHEMA);

const isSet = (value, secret) => {
    if (secret) return !!(value && typeof value === 'object' && value.redacted === true && typeof value.fingerprint === 'string');
    if (value === undefined || value === null || value === '') return false;
    if (Array.isArray(value)) return value.length > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return true;
};
const groupOf = (g) => (GROUP_IDS.includes(g) ? g : 'other');
const groupLabel = (g) => (g === 'other' ? 'Other' : GROUPS[g]);
const text = (v, max = 500) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const httpsUrl = (v) => { try { const u = new URL(String(v)); return u.protocol === 'https:' ? u.href : null; } catch { return null; } };
const day = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : null; };

const OUTCOMES = new Set(['passed', 'failed', 'unverified']);
const when = (iso) => { const t = Date.parse(iso || ''); return Number.isFinite(t) ? t : -Infinity; };

/**
 * The tests of each key (ai_config_test audit rows), newest first by when each test began (plan 332): a slow test that
 * finishes after a newer one does not replace it. keyRow keeps only those that tried the value set now.
 * Every test row is read, a page of TESTS_READ at a time: with only the newest 1000, a key tested once and passed lost
 * its proof after 1000 tests of other keys and went back to Not tested. Per key and value tried, only what can still
 * decide or be shown is kept: its newest test and its newest passed or failed one; a row with no digest proves nothing.
 */
async function latestTests(db) {
    const keep = new Map();   // "service|namespace|key" → Map(tried → { top, decided })
    const newer = (a, b) => when(a.started) > when(b.started);   // read newest id first: a tie keeps the later-written
    let before = null;
    for (;;) {
        // A read that fails is an error, never "no tests": read as none, every key tested so far said "not tested yet:
        // press Test" and a failing one lost its Not working (and a failed later page dropped the older proofs only).
        const rows = before == null
            ? await db.prepare("SELECT id, details, created_at FROM audit_log WHERE action = 'ai_config_test' ORDER BY id DESC LIMIT ?").all(TESTS_READ)
            : await db.prepare("SELECT id, details, created_at FROM audit_log WHERE action = 'ai_config_test' AND id < ? ORDER BY id DESC LIMIT ?").all(before, TESTS_READ);
        for (const r of rows) {
            let d;
            try { d = JSON.parse(r.details); } catch { continue; }
            if (!d || typeof d !== 'object' || typeof d.tried !== 'string' || d.tried === TRIED_UNKNOWN) continue;
            const id = `${d.service}|${d.namespace}|${d.key}`;
            const at = text(d.tested_at, 40) || (r.created_at ? new Date(r.created_at).toISOString() : null);
            const t = {
                passed: d.passed === true,
                // A row from before outcomes were kept: its passed flag was the service's ok, and a timeout it recorded
                // (ok false, "The test did not finish in 15 seconds.") is unverified as the proxy now says, not a refusal.
                outcome: OUTCOMES.has(d.outcome) ? d.outcome : testOutcome(d.passed === true, d.message),
                message: text(d.message, 300), at, started: text(d.started_at, 40) || at,
                tried: d.tried,
            };
            if (!keep.has(id)) keep.set(id, new Map());
            const byValue = keep.get(id);
            const k = byValue.get(t.tried) || { top: null, decided: null };
            if (!k.top || newer(t, k.top)) k.top = t;
            if (t.outcome !== 'unverified' && (!k.decided || newer(t, k.decided))) k.decided = t;
            byValue.set(t.tried, k);
        }
        if (rows.length < TESTS_READ) break;
        const last = rows[rows.length - 1].id;
        if (last == null || (before != null && Number(last) >= Number(before))) break;
        before = last;
    }
    const out = new Map();
    for (const [id, byValue] of keep) {
        const list = [];
        for (const k of byValue.values()) { list.push(k.top); if (k.decided && k.decided !== k.top) list.push(k.decided); }
        list.sort((a, b) => when(b.started) - when(a.started) || 0);
        out.set(id, list);
    }
    return out;
}

/**
 * What a Test of this key tries with the settings saved now: the key's own digest, or for a sign-in provider's Test
 * (testScope) the digest of all of that provider's fields, so a change to any of them makes its answer stale.
 */
function triedNow(service, ns, key, value, marker) {
    const keys = Object.keys(ns.values || {}).concat(Object.keys(ns.secret_markers || {}));
    return testScope(service, ns.namespace, key, keys).length > 1
        ? testedDigest(service, ns.namespace, key, ns.values, ns.secret_markers)
        : triedDigest(service, ns.namespace, key, value, marker);
}

/**
 * The result that decides a key's state (plan 332): the newest test that ran against the value set now (its digest
 * matches; a test with no digest proves nothing) and that said passed or failed. A newer unverified one (the tester ran
 * out of time) is shown but decides nothing, so it never hides the last real answer.
 */
function testOf(tests, service, ns, key, value, marker) {
    const found = tests.get(`${service}|${ns.namespace}|${key}`);
    const list = Array.isArray(found) ? found : found ? [found] : [];
    const digest = triedNow(service, ns, key, value, marker);
    const mine = list.filter((t) => t && typeof t.tried === 'string' && t.tried === digest);
    const decided = mine.find((t) => t.outcome === 'passed' || t.outcome === 'failed') || null;
    const unsure = mine[0] && mine[0].outcome === 'unverified' ? mine[0] : null;
    return { decided, unsure };
}

/**
 * The newest provider problem note of each row (a setup_problem audit row); a cleared one is left out. null when the
 * notes could not be read: that is evidence missing, not evidence that there is no note (applyProblems).
 */
async function latestProblems(db, log = console) {
    const out = new Map();
    let rows;
    try {
        rows = await db.prepare("SELECT details FROM audit_log WHERE action = 'setup_problem' ORDER BY id DESC LIMIT ?").all(PROBLEMS_READ);
    } catch (err) {
        (log.warn || log.log || (() => {})).call(log, `[Setup] provider notes not read: ${err && err.message ? String(err.message).split('\n')[0].slice(0, 160) : 'failed'}`);
        return null;
    }
    const seen = new Set();
    for (const r of rows) {
        let d;
        try { d = JSON.parse(r.details); } catch { continue; }
        if (!d || typeof d.id !== 'string' || seen.has(d.id)) continue;
        seen.add(d.id);
        if (isProblem(d.kind) && day(d.noted_at)) out.set(d.id, { kind: d.kind, note: text(d.note, 160) || null, noted_at: d.noted_at });
    }
    return out;
}

/**
 * Put each noted provider problem on its row. Only a Needed or Not working row takes one: a connected row works, an
 * optional one asks nothing, and a to-do marked done without its proof asks for that proof. A note newer than
 * PROBLEM_STALE_DAYS makes the row Provider; an older one stays on the row (stale) and the row is what it was, so the
 * owner looks again instead of trusting old evidence. A test newer than the
 * note is newer evidence too: the key was saved or tried again since, so its failure is said, not hidden under the note.
 * problems null (the notes could not be read): every row that could carry a note gets problem { unknown: true } and
 * keeps its state; whether it waits on the owner or on the provider is not known, so it is not counted as an action.
 */
function applyProblems(rows, problems, nowMs = Date.now()) {
    for (const r of rows) {
        // A to-do marked done still needing its proof waits on the owner, not on the provider (plan new 332): no note on it.
        if ((r.state !== 'needed' && r.state !== 'not_working') || (r.kind === 'task' && r.done)) continue;
        if (!problems) { r.problem = { unknown: true }; continue; }
        const p = problems.get(r.id);
        if (!p) continue;
        const notedMs = Date.parse(p.noted_at);
        const days = Math.max(0, Math.floor((nowMs - notedMs) / 86400000));
        const testedMs = r.last_test ? Date.parse(r.last_test.at || '') : NaN;
        const stale = days >= PROBLEM_STALE_DAYS || (Number.isFinite(testedMs) && testedMs > notedMs);
        r.problem = { kind: p.kind, label: PROBLEMS[p.kind], note: p.note, since: day(p.noted_at), days, stale };
        if (!stale) r.state = 'provider';
    }
    return rows;
}

/**
 * Whether a key is a secret. The summary classifies every schema property from openvibe-shared 4.125.0; a service on
 * an older release leaves an unset key out, and then a bound key, a writeOnly one or a key/token/secret/password name
 * is taken for a secret, so its value goes to the write-only route rather than a plain field.
 */
function isSecretKey(ns, key, prop) {
    const cls = ns.classification ? ns.classification[key] : undefined;
    if (cls) return cls === 'secret';
    return typeof prop['x-bind'] === 'string' || prop.writeOnly === true || /(^|[._-])(api_?key|key|token|secret|password)$/i.test(key);
}

/**
 * The provider account a key belongs to, as a short id: AI's x-owner-row (its server and GPU hosts: "hetzner"), or a
 * key named <provider>.<key|token|secret> (Host's "hetzner.token"). Null when the key does not say; such a row is never
 * matched with another service's.
 */
const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
function providerOf(key, prop) {
    const own = typeof prop['x-owner-row'] === 'string' ? prop['x-owner-row'].trim().toLowerCase() : '';
    if (PROVIDER_RE.test(own)) return own;
    const m = /^([a-z0-9][a-z0-9-]{1,39})\.(?:api_?key|api_token|key|token|secret)$/.exec(String(key));
    return m ? m[1] : null;
}
/** The one provider a set of rows share, or null. */
const sameProvider = (rs) => { const ps = [...new Set(rs.map((r) => r.provider || null))]; return ps.length === 1 ? ps[0] : null; };

/**
 * Namespaces whose features are alternatives for one job: one connected option is enough, so the others are optional,
 * not "needed" (12-05, the owner on the Setup list: "so much is not enabled … all confusing": with Amazon SES sending,
 * Brevo, Mailgun, Postmark, SendGrid and SMTP were all "needed"; with Stripe and PayPal connected, so were Coinbase,
 * Lemon Squeezy and Paddle). A feature already started (one of its keys set) stays needed until it is complete.
 */
const ALTERNATIVES = new Set(['mail.sending', 'billing.payments', 'connect.signin_apps', 'domains.registrars', 'ai.gpus', 'ai.servers',
    'host.data_sources', 'chat.apps', 'chat.voices']);
function settleAlternatives(rows) {
    const started = new Set();   // "ns|feature" with a key set
    // ns with an option chosen: a feature with a key set, connected or not. A set key whose test failed is the owner's
    // chosen option with a provider error, not a reason to ask for every other option (plan new 381 review: one failing
    // sign-in app made the other five "needed"). A saved key not tested yet (plan 332) is a chosen option too.
    const covered = new Set();
    for (const r of rows) {
        if (r.kind !== 'key' || !ALTERNATIVES.has(r.namespace) || !r.required_for) continue;
        if (r.set) { started.add(`${r.namespace}|${r.required_for}`); covered.add(r.namespace); }
    }
    for (const r of rows) {
        if (r.kind !== 'key' || r.state !== 'needed' || !ALTERNATIVES.has(r.namespace)) continue;
        if (started.has(`${r.namespace}|${r.required_for}`) || !covered.has(r.namespace)) continue;
        r.state = 'optional';
        r.alternative = true;
    }
    // Nothing in the group connected or started yet: ONE option is what the job needs, not every one (12-06: with no
    // GPU provider yet, all 15 GPU keys and 10 server clouds said "needed", 25 of the 31 things that "needed" the owner).
    // An option is one account: the keys of one feature (x-required-for) and account (x-group) are made together, so a
    // sign-in app's client ID and secret or a registrar's key pair stay needed together and count as one option (plan
    // new 381 review). Only when every key of the group names the same feature are the provider keys themselves the
    // options. The first option stays needed and its first row names how many others would do; the rest wait as
    // optional alternatives, and a limit or setting of the group (a monthly cap) only matters once a provider is there.
    const providerKey = (r) => r.secret || /(^|_)(api_)?(key|token|secret)$/.test(String(r.key || ''));
    const bundleOf = (r) => `${r.required_for}|${r.account || ''}`;
    const open = new Map();
    for (const r of rows) {
        if (r.kind !== 'key' || r.state !== 'needed' || !ALTERNATIVES.has(r.namespace)) continue;
        if (covered.has(r.namespace)) continue;
        if (!open.has(r.namespace)) open.set(r.namespace, []);
        open.get(r.namespace).push(r);
    }
    // Each open group's options: a whole account (bundle) when the group has several, else its provider keys.
    const choices = [];
    for (const group of open.values()) {
        const keys = group.filter(providerKey);
        const bundles = [...new Set(keys.map(bundleOf))];
        if (bundles.length < 2 && keys.length < 2) continue;
        const options = bundles.length > 1 ? bundles.map((b) => group.filter((r) => bundleOf(r) === b)) : keys.map((k) => [k]);
        choices.push({ group, options: options.map((members) => ({ members, provider: sameProvider(members.filter(providerKey)) })) });
    }
    // One provider for one workload (plan new 381; owner-audit-1208 "the same blocked workload should lead to one
    // actionable prerequisite across provider, AI and Host setup views"): AI's servers and Host's price sources each
    // picked their own first option (Hetzner and DigitalOcean), two sign-ups where one Hetzner account does both. An
    // option is preferred when its provider has a key set elsewhere (the owner has that account), then when another
    // open group offers it too; shared ones are ranked the same way in every group (their positions added, then the
    // id), so the groups agree. With nothing shared each group keeps its own first option, as before.
    const have = new Map();
    for (const r of rows) if (r.kind === 'key' && r.set && r.provider && !have.has(r.provider)) have.set(r.provider, r);
    const offered = new Map();
    for (const c of choices) c.options.forEach((o, i) => { if (o.provider) offered.set(o.provider, (offered.get(o.provider) || []).concat(i)); });
    const score = (o) => (!o.provider ? 0 : have.has(o.provider) ? 2 : offered.get(o.provider).length > 1 ? 1 : 0);
    const spread = (o) => offered.get(o.provider).reduce((a, b) => a + b, 0);
    for (const { group, options } of choices) {
        const ranked = options.map((o, i) => ({ o, i, s: score(o) })).sort((a, b) => b.s - a.s
            || (a.s ? spread(a.o) - spread(b.o) || a.o.provider.localeCompare(b.o.provider) : a.i - b.i));
        const pick = ranked[0].o;
        const members = pick.members;
        const others = options.length - 1;
        members[0].alternatives = others;
        const known = pick.provider && have.get(pick.provider);
        if (known) members[0].known_account = { id: known.id, title: known.title, service_name: known.service_name };
        for (const r of group) {
            if (members.includes(r)) continue;
            r.state = 'optional';
            r.alternative = true;
        }
    }
    return rows;
}

/**
 * Dependent steps as one owner action (plan new 381; owner-audit-1208: "only one owner action should represent dependent
 * signup and OAuth/setup rows"). Two rows are one action when
 *   - both are needed keys of one sign-up: the same service, namespace, account (the field's x-group), Setup group and
 *     feature (x-required-for); the OAuth app's client ID, secret and refresh token are made together;
 *   - a to-do can only follow another that is not done yet (TASK_AFTER).
 * The first row leads and counts; each other gets after: { id, title, why } (why 'same_setup' or 'first'). Only Needed
 * rows fold: a set key whose test failed is a provider or key error, never an owner step, so it stays its own row.
 * Nothing here retries, tests or saves anything: it only says which row to do first.
 */
function settleDependents(rows) {
    const leads = new Map();
    const steps = new Map();
    for (const r of rows) {
        if (r.kind !== 'key' || r.state !== 'needed' || !r.required_for) continue;
        const k = `${r.service}|${r.namespace}|${r.account || ''}|${r.group}|${r.required_for}`;
        const lead = leads.get(k);
        if (!lead) { leads.set(k, r); continue; }
        r.after = { id: lead.id, title: lead.title, why: 'same_setup' };
        steps.set(lead.id, (steps.get(lead.id) || 1) + 1);
    }
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of rows) {
        // A to-do marked done (a legal one may still need its proof) neither waits nor makes another wait: it was done.
        const first = r.kind === 'task' && r.state === 'needed' && !r.done && TASK_AFTER[r.key] ? byId.get(`network/${NAMESPACE}/${TASK_AFTER[r.key]}`) : null;
        if (!first || first.state !== 'needed' || first.done || first.after) continue;
        r.after = { id: first.id, title: first.title, why: 'first' };
        first.unblocks = (first.unblocks || []).concat({ id: r.id, title: r.title });
    }
    for (const [id, n] of steps) byId.get(id).steps = n;
    // One provider account asked for by two services (AI's Hetzner server key and Host's read-only Hetzner token): one
    // sign-up, so one action. The first in Setup's order leads and names the others (shares); each other says which
    // row it comes with (why 'same_account'). Each key is still made and saved on its own, and a read-only token never
    // stands for permission to rent: the rows keep their own words.
    const byProvider = new Map();
    for (const r of [...rows].sort(byState)) {
        if (r.kind !== 'key' || r.state !== 'needed' || r.after || !r.provider) continue;
        const lead = byProvider.get(r.provider);
        if (!lead) { byProvider.set(r.provider, r); continue; }
        if (lead.service === r.service && lead.namespace === r.namespace) continue;
        r.after = { id: lead.id, title: lead.title, why: 'same_account', service_name: lead.service_name };
        lead.shares = (lead.shares || []).concat({ id: r.id, title: r.title, service_name: r.service_name });
    }
    return rows;
}

/**
 * One owner sign-in for dependent OAuth steps (plan new 381; owner-audit-1208: "a dependent OAuth setup should share one
 * owner reauthentication record": Connect's Meta app waited on the same Facebook sign-in as Network's Facebook app, and
 * both asked the owner). Needed OAuth keys (a client or app id or secret, a refresh token) of two or more sign-ups made
 * at the same provider console (the host of get_it_at) point at one record, { id: 'sign-in:<host>', host, get_it_at,
 * lead, rows }: every such row carries sign_in = its id, the first sign-up's lead row leads it, and each other sign-up's
 * lead gets after: { why: 'same_sign_in' }, so the sign-in counts once in counts.actions. An unset Optional app made at the
 * same console (Network's own sign-in apps name no feature) joins a record beside a Needed sign-up there, listed under its
 * lead and still Optional, never counted; Optional apps alone make no record. Never a set key: a set key
 * whose test failed is a provider or key error, not the owner's sign-in, and stays its own Not working row. The record
 * is a pointer only: nothing here signs in, retries a login, reads a password or changes anything at the provider; an
 * earlier prepared step (a grant, a change waiting for "Confirm it's you") is never taken as the owner's yes to do so.
 */
const OAUTH_KEY = /(^|[._])(client_id|client_secret|app_id|app_secret|refresh_token|oauth_[a-z_]+)$/;
const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return null; } };
function settleSignIns(rows) {
    const byHost = new Map();
    const optional = new Map();
    for (const r of rows) {
        if (r.kind !== 'key' || !r.get_it_at || !OAUTH_KEY.test(r.key)) continue;
        const host = hostOf(r.get_it_at);
        if (!host) continue;
        if (r.state === 'needed') {
            if (!byHost.has(host)) byHost.set(host, []);
            byHost.get(host).push(r);
        } else if (r.state === 'optional' && !r.set && !r.after) {
            // An app nothing waits on yet that is made at the same console (Network's own Sign in with Facebook carries no
            // x-required-for): the same sign-in makes it too. It joins a record only beside a Needed sign-up there, stays
            // Optional and is never counted (12-28 review: the Facebook/Meta pair never formed with Network's real schema).
            if (!optional.has(host)) optional.set(host, []);
            optional.get(host).push(r);
        }
    }
    const records = [];
    for (const [host, group] of byHost) {
        const leads = group.filter((r) => !r.after).sort(byState);
        // An optional app's keys are one sign-up per service, namespace and account (its keys have no feature to tell them
        // apart, so the console's host does): the first leads it, the rest come with it.
        const extra = new Map();
        for (const r of optional.get(host) || []) {
            const k = `${r.service}|${r.namespace}|${r.account || ''}`;
            if (!extra.has(k)) extra.set(k, []);
            extra.get(k).push(r);
        }
        if (!leads.length || leads.length + extra.size < 2) continue;
        const id = `sign-in:${host}`;
        const lead = leads[0];
        const members = group.slice();
        for (const r of leads.slice(1)) r.after = { id: lead.id, title: lead.title, why: 'same_sign_in' };
        for (const keys of extra.values()) {
            const [first, ...rest] = keys;
            first.after = { id: lead.id, title: lead.title, why: 'same_sign_in' };
            for (const r of rest) r.after = { id: first.id, title: first.title, why: 'same_setup' };
            members.push(...keys);
        }
        for (const r of members) r.sign_in = id;
        lead.sign_in_steps = leads.length + extra.size;
        records.push({ id, host, get_it_at: lead.get_it_at, lead: lead.id, rows: members.map((r) => r.id) });
    }
    return records;
}

/** The newest audit row's id, or null when it cannot be read (then nothing asked now is kept). */
async function auditMark(db) {
    try {
        const row = await db.prepare('SELECT MAX(id) AS id FROM audit_log').get();
        return Number((row && row.id) || 0);
    } catch { return null; }
}

/**
 * The newest change saved through the owner settings proxy after audit row `after`, per service (an ai_config_change
 * row, server/admin/ai-config-proxy.js; '*' for a row that names none): a kept answer older than such a change is not
 * shown. Null when it cannot be read or there are too many to tell: an unread audit never counts as "nothing changed".
 */
async function changedSince(db, after) {
    try {
        const rows = await db.prepare("SELECT id, details FROM audit_log WHERE action = 'ai_config_change' AND id > ? ORDER BY id DESC LIMIT ?").all(after, TESTS_READ);
        if (rows.length >= TESTS_READ) return null;
        const out = new Map();
        for (const r of rows) {
            let d;
            try { d = JSON.parse(r.details); } catch { d = null; }
            const s = d && typeof d.service === 'string' ? d.service : '*';
            out.set(s, Math.max(out.get(s) || 0, Number(r.id) || Infinity));
        }
        return out;
    } catch { return null; }
}

/** Whether trying a service again can help: it did not answer, was slow or failed, not "it has no settings". */
const canRetry = (a) => !!a.slow || !Number(a.status) || Number(a.status) >= 500;

/** A saved value's version for the page: changes with the value (its digest) or the time it was set, says neither. */
const VERSION_KEY = crypto.randomBytes(32);
const versionOf = (digest, setAt) => crypto.createHmac('sha256', VERSION_KEY).update(`${digest || ''}|${setAt || ''}`).digest('hex').slice(0, 24);

/** One key row from a field with x-owner-input. */
function keyRow(service, ns, key, prop, tests) {
    const owner = prop['x-owner-input'];
    const secret = isSecretKey(ns, key, prop);
    const pinned = Array.isArray(ns.pins) && ns.pins.includes(key);
    const pinEnv = pinned && ns.pin_env ? ns.pin_env[key] || null : null;
    const value = ns.values ? ns.values[key] : undefined;
    const marker = ns.secret_markers ? ns.secret_markers[key] : null;
    const set = isSet(value, secret);
    const types = [].concat(prop.type || 'string');
    const type = types.find((t) => t !== 'null') || 'string';
    // A test is about what it tried: once that key holds another value, its old answer no longer counts (a sign-in
    // provider's Test tried all of that provider's fields together: testScope, triedNow).
    const { decided: test, unsure } = set ? testOf(tests, service, ns, key, value, marker) : { decided: null, unsure: null };
    const requiredFor = text(prop['x-required-for'], 200) || null;
    // A switch with a default is On or Off already: it never "needs" the owner (Chat's channel switches default to On and
    // were listed as waiting, 11-14).
    const byDefault = !set && type === 'boolean' && typeof prop.default === 'boolean';
    let state;
    if (byDefault) state = 'connected';
    else if (!set) state = requiredFor ? 'needed' : 'optional';
    else if (test && test.outcome === 'failed') state = 'not_working';
    else if (owner.test === true && !test) state = 'untested';
    else state = 'connected';
    const row = {
        id: `${service}/${ns.namespace}/${key}`, kind: 'key', service, service_name: label(service), namespace: ns.namespace, key,
        group: groupOf(owner.group), account: text(prop['x-group'], 80) || null, provider: providerOf(key, prop), title: text(prop.title, 120) || key, description: text(prop.description, 600),
        unlocks: text(owner.unlocks, 300), get_it_at: httpsUrl(owner.get_it_at), get_it_how: text(owner.get_it_how, 300) || null,
        required_for: requiredFor, testable: owner.test === true, secret, type, unit: text(prop['x-unit'], 20) || null,
        example: secret ? null : (['string', 'number', 'boolean'].includes(typeof prop['x-example']) ? prop['x-example'] : null),
        danger: prop['x-danger'] === true, pinned, pin_env: pinEnv,
        set, hint: marker && marker.hint ? marker.hint : null, set_at: day(marker && marker.set_at),
        value: byDefault ? prop.default : !secret && set && ['string', 'number', 'boolean'].includes(typeof value) ? value : null,
        by_default: byDefault,
        state,
        last_test: test ? { passed: test.outcome === 'passed', message: test.message, at: test.at }
            : unsure ? { passed: false, unverified: true, message: unsure.message, at: unsure.at } : null,
    };
    // Which value is saved, for answers bound to it (registrar access), and whether a passed test is known to be of that
    // value: a test recorded while its value could not be read (tried null) is of some value, maybe an older one. Never
    // sent to the page. A test is compared with what it tried (triedNow: the key's own digest, or for a sign-in
    // provider's Test all of that provider's fields), the saved value with its own digest.
    const digest = set ? triedDigest(service, ns.namespace, key, value, marker) : null;
    const tried = set ? triedNow(service, ns, key, value, marker) : null;
    Object.defineProperty(row, 'digest', { value: digest, enumerable: false });
    // Which saved value this is, for the page's check before a queued change is written (12-28 review: the hint and the
    // day cannot tell a key rotated the same day to one with the same last characters). Opaque: a keyed digest under a
    // key this process makes and never sends, so it is neither the value, its marker nor anything to guess a secret from.
    row.version = set ? versionOf(digest, marker && marker.set_at) : null;
    Object.defineProperty(row, 'tested', { value: !!(test && test.outcome === 'passed' && test.tried && test.tried === tried), enumerable: false });
    return row;
}

/**
 * The registrar access row (plan new 381): one prerequisite that tells a test (sandbox) key, money on the account and the
 * registrar's yes for real domains apart. The registrar is the first one whose keys are all saved (a connected one
 * first). Before that it waits on the registrar row to do first; a failing key is an error it waits on, never an action.
 * Answers count only for the registrar and the keys they were given for. No Domains rows said now (it did not answer,
 * or only rows kept from an earlier answer): no row, and nothing is claimed.
 */
function registrarRow(rows, record) {
    // Only what Domains said now: rows kept from an earlier answer (kept_at) are old, and old keys prove no capacity.
    const keys = rows.filter((r) => r.kind === 'key' && r.service === 'domains' && r.namespace === REGISTRARS_NS && r.required_for && !r.kept_at);
    if (!keys.length) return null;
    const by = new Map();
    for (const r of keys) { if (!by.has(r.required_for)) by.set(r.required_for, []); by.get(r.required_for).push(r); }
    const full = [...by.values()].filter((g) => g.every((r) => r.set));
    // A saved key not tested yet (plan 332's Not tested) is saved and not failing: the row picks its registrar and takes
    // the answers, and row.untested below keeps it from capacity ("Test the key above first"), as for a connected key
    // with no test of the value saved now.
    const usable = (r) => r.state === 'connected' || r.state === 'untested';
    const pick = full.find((g) => g.every(usable)) || full[0] || null;
    const row = {
        id: `network/${REGISTRAR_NAMESPACE}/${ACCESS}`, kind: 'prerequisite', service: 'network', service_name: 'OpenVibe.Network', namespace: REGISTRAR_NAMESPACE, key: ACCESS,
        group: 'domains', title: 'Registrar access for real domains',
        description: 'A test (sandbox) key, an account without money and an account the registrar has not said yes to can all pass a test and still run no real domain. Say which is true, so only a real, funded, allowed account counts.',
        unlocks: 'Says whether the registrar key in Domains can run real domains, or is only for trying things out.',
        get_it_at: null, get_it_how: null, required_for: 'Running real domains', testable: false, secret: false, set: false, last_test: null,
        registrar: pick ? pick[0].required_for : null, basis: null, checks: { key: 'unknown', funded: 'unknown', eligible: 'unknown' },
        answered: null, old_answers: false, capacity: false, state: 'needed',
    };
    const waitOn = pick ? pick.find((r) => !usable(r)) : keys.find((r) => r.state === 'not_working') || keys.find((r) => r.state === 'needed' && !r.after);
    if (waitOn) { row.after = { id: waitOn.id, title: waitOn.title, why: 'first' }; return row; }
    if (!pick) return row;
    row.basis = crypto.createHash('sha256').update(`ov-registrar-access|${row.registrar}|${pick.map((r) => r.digest).sort().join('|')}`).digest('hex').slice(0, 16);
    const fits = record && typeof record === 'object' && record.registrar === row.registrar && record.basis === row.basis;
    row.old_answers = !!(record && typeof record === 'object' && !fits);
    if (fits) {
        for (const k of Object.keys(ACCESS_ANSWERS)) row.checks[k] = ACCESS_ANSWERS[k].includes(record[k]) ? record[k] : 'unknown';
        row.answered = { at: day(record.at), by: text(record.by, 80) || null };
    }
    // A key that has a test and has not passed it yet is not known to work: no capacity until it has. Only a test of the
    // value saved now counts (keyRow's tested), not one whose value was not known when it was tried.
    row.untested = pick.some((r) => r.testable && !r.tested);
    row.capacity = !row.untested && row.checks.key === 'real' && row.checks.funded === 'yes' && row.checks.eligible === 'yes';
    row.set = row.capacity;
    row.state = row.capacity ? 'connected' : 'needed';
    return row;
}

/**
 * Why a service's settings could not be read, in words an owner can act on (11-14, the owner: "what do you mean
 * connect? This doesn't explain").
 */
function whyDown(a) {
    const name = label(a.service);
    const status = Number(a.status) || 0;
    if (status === 401) return `${name} did not accept Network's sign-in for it (401). Its token audience or signing key differs from what Network sends; it needs a fix on the server, not a key from you.`;
    if (status === 403) return `${name} answered, but Network's token lacks the right to manage its settings (403, ${a.code || 'capability denied'}).`;
    if (status === 404) return `${name} is running but has no owner settings yet (404): there is nothing to set up there.`;
    if (status === 503 && a.code === 'config.service_unavailable') return `Network has no address for ${name}.`;
    if (status === 502) return `${name} is not running or did not answer in time.`;
    if (a.slow) return `${name} did not answer within ${SECTION_WAIT_MS / 1000} seconds. The rest of Setup works; try it again.`;
    return `${name} answered ${status || 'nothing'}${a.detail ? `: ${String(a.detail).slice(0, 160)}` : ''}.`;
}

/** Proof as the page shows it: a lone https address is a link, anything else a note. */
function evidenceOf(v) {
    const t = text(v, EVIDENCE_MAX);
    if (!t) return null;
    const link = /\s/.test(t) ? null : httpsUrl(t);
    return link ? { link, note: null } : { link: null, note: t };
}

/** One of Network's own to-dos; proof is its network.setup_proof value, counted only for the mark it was given with. */
function taskRow(key, prop, value, proof) {
    const owner = prop['x-owner-input'];
    const proofNeeded = owner.group === PROOF_GROUP;
    const own = value && typeof value === 'object' && value.done_at && proof && typeof proof === 'object' && proof.done_at === value.done_at ? proof.evidence : null;
    const done = value && typeof value === 'object' && value.done_at ? { at: day(value.done_at), by: text(value.done_by, 80) || null, evidence: evidenceOf(own) } : null;
    if (done && proofNeeded && !done.evidence) done.proof_missing = true;
    const requiredFor = text(prop['x-required-for'], 200) || null;
    return {
        id: `network/${NAMESPACE}/${key}`, kind: 'task', service: 'network', service_name: 'OpenVibe.Network', namespace: NAMESPACE, key,
        group: groupOf(owner.group), title: prop.title, description: prop.description, unlocks: owner.unlocks,
        get_it_at: httpsUrl(owner.get_it_at), get_it_how: owner.get_it_how || null, required_for: requiredFor, proof_needed: proofNeeded,
        testable: false, secret: false, set: !!done, done, state: taskState(done, requiredFor), last_test: null,
    };
}

/**
 * A to-do's state. A legal one marked done without its proof (plan new 332: a verified checked state, not an assumed
 * one) is counted as it was before the mark: Needed when something waits on it, so Setup's counts and the guide still
 * say it needs the owner. It keeps done, so nothing that follows it waits again (settleDependents).
 */
function taskState(done, requiredFor) {
    if (done && !done.proof_missing) return 'connected';
    return requiredFor ? 'needed' : 'optional';
}

const byState = (a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]
    || (GROUP_IDS.indexOf(a.group) + 1 || 99) - (GROUP_IDS.indexOf(b.group) + 1 || 99)
    || a.service_name.localeCompare(b.service_name) || a.title.localeCompare(b.title);

/**
 * The checklist: rows sorted Needed, Provider, Not working, Not tested, Connected, Optional; groups ordered by their
 * most urgent row (so the page opens on what needs the owner), then by the design's order. The counts add up to the rows.
 */
function checklist(rows) {
    // A row that follows another sits right under it (a dependent step is drawn with the action it belongs to).
    const ranked = [...rows].sort(byState);
    const ids = new Set(rows.map((r) => r.id));
    const follows = (r) => r.after && ids.has(r.after.id);
    const sorted = [];
    const place = (r) => { sorted.push(r); for (const f of ranked) if (follows(f) && f.after.id === r.id) place(f); };
    for (const r of ranked) if (!follows(r)) place(r);
    // actions: what really waits on the owner's input: Needed rows, a dependent step counted once with its lead. A Not
    // working row is an error, counted apart in not_working (the page and the guide say "N not working" beside it). A row
    // whose provider note could not be read is not known to wait on the owner: counted in unknown, never as an action.
    // A saved key not tested yet is counted apart in untested (plan 332), never as an action and never as connected.
    const unknown = (r) => !!(r.problem && r.problem.unknown);
    const acts = (r) => r.state === 'needed' && !follows(r) && !unknown(r);
    const counts = { needed: 0, provider: 0, not_working: 0, untested: 0, connected: 0, optional: 0, total: rows.length, actions: 0, unknown: 0 };
    for (const r of rows) { counts[r.state] += 1; if (acts(r)) counts.actions += 1; if (unknown(r)) counts.unknown += 1; }
    const groups = new Map();
    for (const r of sorted) {
        if (!groups.has(r.group)) groups.set(r.group, { id: r.group, label: groupLabel(r.group), rows: [], counts: { needed: 0, provider: 0, not_working: 0, untested: 0, connected: 0, optional: 0, actions: 0, unknown: 0 } });
        const g = groups.get(r.group);
        g.rows.push(r);
        g.counts[r.state] += 1;
        if (acts(r)) g.counts.actions += 1;
        if (unknown(r)) g.counts.unknown += 1;
    }
    const rank = (g) => Math.min(...g.rows.map((r) => STATE_RANK[r.state]));
    const order = (id) => (GROUP_IDS.indexOf(id) + 1) || 99;
    const list = [...groups.values()].sort((a, b) => rank(a) - rank(b) || order(a.id) - order(b.id));
    const empty = GROUP_IDS.filter((id) => !groups.has(id)).map((id) => ({ id, label: GROUPS[id] }));
    return { rows: sorted, groups: list, empty_groups: empty, counts };
}

function createSetupRoutes(opts = {}) {
    const r = express.Router();
    const log = opts.log || console;
    const now = opts.now || (() => Date.now());
    const caller = opts.caller || createServiceCaller(opts);
    // A to-do's proof and its done mark are two writes: one change at a time, so two at once cannot cross them.
    let writing = Promise.resolve();
    const oneAtATime = (fn) => { const run = writing.then(fn, fn); writing = run.catch(() => {}); return run; };
    r.use(requireOwner);

    const send = (res, status, body) => { res.set('Cache-Control', 'no-store'); return res.status(status).json(body); };
    const dbOf = (req) => opts.db || req.app.locals.db;
    const sectionWait = opts.sectionWaitMs || SECTION_WAIT_MS;
    // The last answer of each service, per owner, in this process's memory only: names, plain values and the redacted
    // markers the proxy gives (never a key). `mark` is the newest audit row when it was asked; `seq` lets a late answer
    // never replace a newer one.
    const kept = new Map();
    const keptKey = (req, service) => `${req.user && req.user.id}|${service}`;
    let seq = 0;

    /** One service's namespaces, or { answered: false, slow: true } once `wait` has passed (the call still lands). */
    function ask(req, service, wait, mark) {
        const mine = ++seq;
        const key = keptKey(req, service);
        const gen = changesTo(service);
        const call = (async () => {
            try { return { service, ...(await caller.serviceNamespaces(req, service, { timeout: LIST_TIMEOUT_MS })) }; } catch (err) {
                log.warn(`[Setup] ${service}: ${err && err.message ? String(err.message).split('\n')[0].slice(0, 160) : 'failed'}`);
                return { service, answered: false, detail: `${label(service)} did not answer` };
            }
        })().then((a) => {
            const k = kept.get(key);
            if (a.answered && mark !== null && (!k || k.seq < mine)) kept.set(key, { seq: mine, at: now(), mark, gen, namespaces: a.namespaces });
            return a;
        });
        if (wait >= LIST_TIMEOUT_MS) return call;
        let timer;
        const slow = new Promise((resolve) => { timer = setTimeout(() => resolve({ service, answered: false, slow: true, status: 504, code: 'setup.slow' }), wait); });
        return Promise.race([call, slow]).finally(() => clearTimeout(timer));
    }

    r.get('/', async (req, res) => {
        try {
            const db = dbOf(req);
            const services = opts.services || SERVICES;
            const only = req.query.service === undefined ? null : String(req.query.service);
            if (only !== null && !services.includes(only)) return send(res, 404, { ok: false, error: 'No such service', code: 'setup.service_not_found' });
            const withKept = req.query.kept === '1';
            const mark = await auditMark(db);
            const [answers, tests, store, proofs, problems, registrar] = await Promise.all([
                // Service by service (setup-v2-plan.md:53): one slow service no longer holds the page. The one being
                // tried again (?service=) gets the whole LIST_TIMEOUT_MS; every other answers within sectionWait.
                Promise.all(services.map((service) => ask(req, service, service === only ? LIST_TIMEOUT_MS : sectionWait, mark))),
                latestTests(db),
                tasksStore(db, log),
                proofStore(db, log),
                latestProblems(db, log),
                registrarStore(db, log),
            ]);
            const down = withKept ? answers.filter((a) => !a.answered && canRetry(a) && kept.has(keptKey(req, a.service))).map((a) => a.service) : [];
            const changed = down.length ? await changedSince(db, Math.min(...down.map((s) => kept.get(keptKey(req, s)).mark))) : null;
            const unchanged = (service, k) => !!changed && (changed.get(service) || 0) <= k.mark && (changed.get('*') || 0) <= k.mark
                && changesTo(service) === k.gen;
            const rows = [];
            const reach = [];
            for (const a of answers) {
                let count = 0;
                // A service that does not answer now (not one that says it has no settings) keeps the rows it gave last
                // time, dated, unless a change to it was saved since (or that cannot be told): its section stays usable
                // while it is tried again.
                const k = a.answered || !canRetry(a) || !withKept ? null : kept.get(keptKey(req, a.service));
                const old = k && unchanged(a.service, k) ? k : null;
                const keptAt = old ? new Date(old.at).toISOString() : null;
                for (const ns of a.answered ? a.namespaces : old ? old.namespaces : []) {
                    const props = ns.schema && ns.schema.properties && typeof ns.schema.properties === 'object' ? ns.schema.properties : {};
                    for (const [key, prop] of Object.entries(props)) {
                        if (!prop || typeof prop !== 'object' || !prop['x-owner-input'] || typeof prop['x-owner-input'] !== 'object') continue;
                        const row = keyRow(a.service, ns, key, prop, tests);
                        if (keptAt) row.kept_at = keptAt;
                        rows.push(row);
                        count += 1;
                    }
                }
                const published = a.answered ? a.namespaces.length : old ? old.namespaces.length : 0;
                reach.push({
                    service: a.service, name: label(a.service), answered: !!a.answered,
                    ...(a.answered ? {} : { status: Number(a.status) || null, code: a.code || null, why: whyDown(a), retry: canRetry(a), ...(a.slow ? { slow: true } : {}), ...(keptAt ? { kept_at: keptAt } : {}) }),
                    namespaces: published, rows: count,
                    // In plain words, as the AI tab says it: a service that has no settings to show yet.
                    note: a.slow && !published ? `${label(a.service)} did not answer in time.` : !published ? `${label(a.service)} has not published settings yet.` : (count ? null : `${label(a.service)} asks nothing of you yet.`),
                });
            }
            settleAlternatives(rows);
            const values = store.get();
            const proof = proofs.get();
            for (const [key, prop] of Object.entries(TASKS_SCHEMA.properties)) rows.push(taskRow(key, prop, values[key], proof[key]));
            settleDependents(rows);
            // Registrar access before the provider notes: a noted approval the registrar is deciding is its problem too.
            // It is made before the sign-in record, from the rows as settleDependents left them: a registrar key folded
            // under another service's sign-in is still the key access waits on, never a reason to ask the owner for it.
            const access = registrarRow(rows, registrar.get(ACCESS));
            if (access) rows.push(access);
            // The folds first, then the notes (as settleDependents): a sign-up whose lead waits on the provider stays under it.
            const signIns = settleSignIns(rows);
            applyProblems(rows, problems, now());
            // Which email limit applies (plan new 332), read the way the senders read it; read only, never a row to do.
            let limits = null;
            try { limits = await emailLimits.describeLimits(db); } catch { limits = null; }
            send(res, 200, { ok: true, generated_at: new Date(now()).toISOString(), ...checklist(rows), sign_ins: signIns, services: reach, problem_kinds: PROBLEMS, problems_read: problems !== null, email_limits: limits });
        } catch (err) {
            log.error(`[Setup] ${err && err.message ? String(err.message).split('\n')[0].slice(0, 200) : 'failed'}`);
            send(res, 500, { ok: false, error: 'Setup could not be read', code: 'setup.internal' });
        }
    });

    r.post('/problems', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const id = typeof body.id === 'string' ? body.id : '';
            const kind = body.kind === null ? null : String(body.kind || '');
            const note = text(body.note, 200);
            if (!ROW_ID_RE.test(id)) return send(res, 400, { ok: false, error: 'Say which Setup row', code: 'setup.bad_request' });
            if (kind !== null && !isProblem(kind)) return send(res, 400, { ok: false, error: `Say what the problem is: ${Object.keys(PROBLEMS).join(', ')}`, code: 'setup.bad_request' });
            if (note.length > 160) return send(res, 400, { ok: false, error: 'Keep the note under 160 letters', code: 'setup.bad_request' });
            if (hasIdentifier(note)) return send(res, 400, { ok: false, error: 'Leave account numbers and email addresses out of the note', code: 'setup.identifier_in_note' });
            const at = new Date(now()).toISOString();
            const details = kind === null ? { id, cleared: true, at } : { id, kind, note: note || null, noted_at: at };
            await dbOf(req).prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'setup_problem', JSON.stringify(details));
            send(res, 200, { ok: true, problem: kind === null ? null : { kind, label: PROBLEMS[kind], note: note || null, since: day(at), days: 0, stale: false } });
        } catch (err) {
            log.error(`[Setup] ${err && err.message ? String(err.message).split('\n')[0].slice(0, 200) : 'failed'}`);
            send(res, 500, { ok: false, error: 'The note could not be saved', code: 'setup.internal' });
        }
    });

    r.post('/tasks/:key', async (req, res) => {
        try {
            const key = String(req.params.key || '');
            if (!KEY_RE.test(key) || !Object.prototype.hasOwnProperty.call(TASKS_SCHEMA.properties, key)) return send(res, 404, { ok: false, error: 'No such to-do', code: 'setup.task_not_found' });
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            if (typeof body.done !== 'boolean') return send(res, 400, { ok: false, error: 'Say done: true or false', code: 'setup.bad_request' });
            if (body.evidence !== undefined && typeof body.evidence !== 'string') return send(res, 400, { ok: false, error: 'Proof is a link or a short note', code: 'setup.bad_request' });
            const prop = TASKS_SCHEMA.properties[key];
            const proofNeeded = prop['x-owner-input'].group === PROOF_GROUP;
            const evidence = body.done && proofNeeded ? text(body.evidence, EVIDENCE_MAX) : '';
            if (body.done && proofNeeded && !evidence) {
                return send(res, 400, { ok: false, error: 'Add the proof: a link to the confirmation, or a short note of what shows it is done', code: 'setup.evidence_required' });
            }
            const db = dbOf(req);
            const [store, proofs] = await Promise.all([tasksStore(db, log), proofStore(db, log)]);
            const actor = siteConfig.actorOf(req.user);
            const title = prop.title;
            await oneAtATime(async () => {
                if (!body.done && store.get(key) == null) return send(res, 200, { ok: true, row: taskRow(key, prop, null, null) });
                let snap;
                if (body.done) {
                    const doneAt = new Date(now()).toISOString();
                    // The proof first, naming the mark it is for: if the mark then fails, the proof counts for nothing.
                    if (evidence) await proofs.apply({ [key]: { done_at: doneAt, evidence } }, { merge: true, actor, reason: `Proof given: ${title}` });
                    snap = await store.apply({ [key]: { done_at: doneAt, done_by: String(req.user.username || '').slice(0, 80) } }, { merge: true, actor, reason: `Marked done: ${title}` });
                } else {
                    snap = await store.apply({}, { merge: true, unset: [key], actor, reason: `Marked not done: ${title}` });
                    if (proofs.get(key) != null) {
                        try { await proofs.apply({}, { merge: true, unset: [key], actor, reason: `Marked not done: ${title}` }); } catch (err) { log.warn(`[Setup] proof not removed: ${err.message}`); }
                    }
                }
                try {
                    await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
                        .run(req.user.id, 'setup_task', JSON.stringify({ key, done: body.done, evidence: !!evidence, revision: snap && snap.revision }));
                } catch (err) { log.warn(`[Setup] audit row failed: ${err.message}`); }
                send(res, 200, { ok: true, row: taskRow(key, prop, store.get(key), proofs.get(key)) });
            });
        } catch (err) {
            log.error(`[Setup] ${err && err.message ? String(err.message).split('\n')[0].slice(0, 200) : 'failed'}`);
            send(res, 500, { ok: false, error: 'The to-do could not be saved', code: 'setup.internal' });
        }
    });

    // "Check all now" (plan new 31): the very check the sign-in key watch runs on its schedule, Setup's Test on every
    // sign-in app that is set up and switched on, now, with each app's answer (works, not working, or unknown). Each Test
    // is recorded as Setup's is (health.js: a confirmed "off" hides the button, a pass brings it back); no switch or key
    // changes. A second press while one runs gets the same answer, but only while the sign-in settings are the ones
    // that check started from: a key saved or an app switched since then (the store's revision moved) starts a check of
    // its own, so the answer is never about keys that are no longer stored.
    // Each app's answer is also that app's last test, as if Test had been pressed on its key rows (recordSigninTests),
    // so its Setup row says Connected or Not working after the press. Once per check, however many presses share it.
    // An app that works closes the watch's open alert for it now, not at the watch's next run, but only if the settings
    // are still the ones it was checked with, and no watch run reported it failing after the check began. An unknown
    // answer is no pass and closes nothing; a failing app never opens one here: that stays the watch's two-runs rule.
    let signinCheck = null;   // { revision, startedAt, promise, closing }

    /**
     * What a Test of each set, testable sign-in key tries now, as a one-way digest, read the way Test reads it: the
     * namespace through the settings proxy's caller, and testedDigest over all of that app's fields (a sign-in app's
     * check reads its client id and secret together, so a later change to either makes the answer stale on both rows;
     * Setup's GET compares it with triedNow). → Map key → { tried }, or null when it could not be read.
     */
    async function signinTried(req) {
        const out = await caller.callService(req, 'network', `/internal/config/${encodeURIComponent(signinNs.NAMESPACE)}`);
        if (out.status < 200 || out.status >= 300) return null;
        const { summary, extra } = normaliseSummary(out.answer);
        const props = summary && summary.schema && summary.schema.properties;
        if (!props || typeof props !== 'object' || !summary.values || typeof summary.values !== 'object') return null;
        const markers = secretMarkers(extra.secrets);
        const tried = new Map();
        for (const [key, prop] of Object.entries(props)) {
            const owner = prop && prop['x-owner-input'];
            if (!owner || owner.test !== true) continue;
            const value = summary.values[key];
            if (!isSet(value, value !== null && typeof value === 'object')) continue;
            tried.set(key, { tried: testedDigest('network', signinNs.NAMESPACE, key, summary.values, markers) });
        }
        return tried;
    }

    /**
     * Whether a Test of one of these sign-in keys that began at or after `start` (when this app's check began) was kept
     * after `mark`: that Test is newer than the check's answer. A Test that began earlier and only finished while the
     * check ran (often `unknown`: the check's newer answer took its place in line, internal.js testProvider) is older,
     * so it does not stop the check's answer from being kept; latestTests orders the two by started_at the same way.
     * A row whose start cannot be read, or a check start that cannot be read, counts as newer (nothing is overwritten).
     */
    async function testedSince(db, mark, keys, start) {
        const from = Date.parse(start || '');
        const rows = await db.prepare("SELECT details FROM audit_log WHERE action = 'ai_config_test' AND id > ?").all(mark);
        for (const r of rows) {
            let d;
            try { d = JSON.parse(r.details); } catch { continue; }
            if (!d || d.service !== 'network' || d.namespace !== signinNs.NAMESPACE || !keys.includes(d.key)) continue;
            const began = Date.parse(text(d.started_at, 40) || text(d.tested_at, 40));
            if (!Number.isFinite(from) || !Number.isFinite(began) || began >= from) return true;
        }
        return false;
    }

    /**
     * Each checked app's answer as an ai_config_test row for each of its set, testable keys (Test's own row: names, the
     * one-line answer, the digest of what was tried; never a value). Nothing is written when the settings moved while
     * the check ran (the answer may be about keys no longer stored), when what was tried could not be read, for an
     * app whose check broke before it answered, or for an app whose row got a Test begun at or after its check began
     * (`marks`: the audit mark taken as each app's check started, `starts`: when it started; that Test's answer is the
     * newer one and stays the row's; a Test begun earlier that finishes late is older and does not count). An app's
     * rows are saved together or not at all. → { recorded: Set of app ids, why }
     */
    async function recordSigninTests(req, db, store, revision, tried, results, testedAt, marks, starts = new Map()) {
        const recorded = new Set();
        if (!tried) return { recorded, why: 'the stored keys could not be read' };
        if (store.revision() !== revision) return { recorded, why: 'the sign-in settings changed while it checked' };
        let failed = false;
        let newer = false;
        for (const a of results) {
            if (a.unchecked) continue;
            const keys = [...tried.keys()].filter((k) => k.startsWith(`${a.id}.`));
            if (!keys.length) continue;
            const mark = marks.get(a.id);
            let since;
            try { since = Number.isFinite(mark) && starts.has(a.id) ? await testedSince(db, mark, keys, starts.get(a.id)) : null; } catch (err) { since = null; log.warn(`[Setup] newer tests not read: ${err.message}`); }
            if (since === null) { failed = true; continue; }
            if (since) { newer = true; continue; }
            // Test's own rule for what the answer says (plan 332): passed, failed (the provider refused it) or unverified
            // (it ran out of time or said neither), which never makes a row Not working or Connected. started_at is
            // when this app's check began, so a Test begun after it is the newer answer however the two finish.
            const message = String(a.message || '').replace(/\s+/g, ' ').trim().slice(0, 300);
            // An answer that confirmed nothing (internal.js testProvider `unknown`: a newer Test is recorded, the
            // settings changed while it ran, or it could not be saved) is kept as Test keeps it: unverified and
            // unknown, so it neither fails nor passes the rows.
            const outcome = a.unknown ? 'unverified' : testOutcome(a.ok, message);
            const line = message || (outcome === 'passed' ? 'It works.' : outcome === 'failed' ? 'It did not work.' : 'The test could not tell whether it works.');
            const startedAt = starts.get(a.id) || testedAt;
            // One answer about the app's keys together: its rows are saved in one transaction, all or none, so a row
            // that cannot be saved never leaves one key Connected and its twin Not working for the same check.
            try {
                await db.tx(async () => {
                    for (const key of keys) {
                        await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'ai_config_test', JSON.stringify({
                            service: 'network', namespace: signinNs.NAMESPACE, key, passed: outcome === 'passed', outcome, ...(a.unknown ? { unknown: true } : {}), message: line,
                            tried: tried.get(key).tried, revision,
                            started_at: startedAt, tested_at: testedAt, via: 'setup_signin_check',
                        }));
                    }
                });
                recorded.add(a.id);
            } catch (err) { failed = true; log.warn(`[Setup] test rows failed: ${err.message}`); }
        }
        return { recorded, why: failed ? 'a row could not be saved' : newer ? 'a Test pressed on a row while it checked answered after it, and that newer answer is kept' : null };
    }

    async function closeSigninAlerts(db, baseUrl, run, out, locals) {
        const closed = new Set();
        const passed = out.results.filter((x) => x.ok).map((x) => x.id);
        if (!passed.length) return { closed, failed: false };
        const store = await require('../auth/providers/config').forDb(db, baseUrl);
        const ns = locals.notificationService;
        const revise = opts.signinRevise || (ns ? (uid, id, fields) => ns.revise(id, uid, fields) : null);
        // Each close commits with its notification's revision or not at all, so `closed` is exactly what was written
        // (the audit row says so) and an alert whose close failed is still firing for the next press to close.
        const result = await require('../operator/alerts').resolveNow(db, require('../auth/providers/watch').SOURCE,
            passed.map((id) => `signin:${id}`), { revise, now: now(), seenBefore: run.startedAt, still: () => store.revision() === run.revision });
        for (const fp of result.closed) closed.add(fp.replace(/^signin:/, ''));
        return { closed, failed: result.failed.length > 0 };
    }
    r.post('/sign-in-check', async (req, res) => {
        try {
            const db = dbOf(req);
            const locals = req.app.locals || {};
            const baseUrl = opts.baseUrl || String((locals.config || {}).baseUrl || 'https://openvibe.network');
            const fetchImpl = opts.signinFetch || (locals.signIn && locals.signIn.fetch) || null;
            const store = await signinNs.forDb(db, baseUrl);
            const revision = store.revision();
            if (!signinCheck || signinCheck.revision !== revision) {
                const run = { revision, startedAt: now(), promise: null };
                run.promise = (async () => {
                    let tried = null;
                    try { tried = await signinTried(req); } catch (err) { log.warn(`[Setup] sign-in keys not read: ${err && err.message ? String(err.message).slice(0, 160) : 'failed'}`); }
                    // Each app's check notes where the audit log stood as it began: a Test on that app's row kept
                    // after it is newer than this check's answer, which then does not overwrite it.
                    const marks = new Map();
                    const starts = new Map();   // app id → when its check began (the rows' started_at)
                    const testOne = opts.signinTest || require('../auth/providers/internal').testProvider;
                    const test = async (o) => {
                        // auditMark (above, shared with GET) answers null when the audit cannot be read: then no
                        // mark is noted, and nothing is saved for that app (recordSigninTests).
                        const mark = await auditMark(db);
                        if (mark === null) { marks.delete(o.providerId); log.warn('[Setup] audit mark not read'); } else marks.set(o.providerId, mark);
                        starts.set(o.providerId, new Date(now()).toISOString());
                        return testOne(o);
                    };
                    const checked = await require('../auth/providers/watch').checkAll({ db, baseUrl, fetch: fetchImpl, test });
                    const testedAt = new Date(now()).toISOString();
                    return { ...checked, tested_at: testedAt, ...(await recordSigninTests(req, db, store, revision, tried, checked.results, testedAt, marks, starts)) };
                })().finally(() => { if (signinCheck === run) signinCheck = null; });
                signinCheck = run;
            }
            const run = signinCheck;
            const out = await run.promise;
            // Once per check: a press that joined it gets the same closed set.
            // One that failed is tried again by the next press that joins this check.
            if (!run.closing) run.closing = closeSigninAlerts(db, baseUrl, run, out, locals).then((r) => {
                if (r.failed) run.closing = null;
                return r;
            }, (err) => {
                run.closing = null;
                log.warn(`[Setup] sign-in alerts not closed: ${String(err && err.message || err).split('\n')[0].slice(0, 160)}`);
                return { closed: new Set(), failed: true };
            });
            const { closed, failed: closeFailed } = await run.closing;
            try {
                await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
                    .run(req.user.id, 'setup_signin_check', JSON.stringify({ checked: out.results.length, failing: out.results.filter((x) => !x.ok && !x.unknown).map((x) => x.id), unknown: out.results.filter((x) => x.unknown).map((x) => x.id), closed: [...closed] }));
            } catch (err) { log.warn(`[Setup] audit row failed: ${err.message}`); }
            const apps = out.results.map(({ unchecked, ...a }) => ({ ...a, recorded: out.recorded.has(a.id), alert_closed: closed.has(a.id) }));
            const missed = apps.filter((a) => !a.recorded).length;
            send(res, 200, { ok: true, checked_at: out.tested_at, master_on: out.master_on, apps,
                ...(missed && out.why ? { not_recorded: out.why } : {}), ...(closeFailed ? { alerts_not_closed: true } : {}) });
        } catch (err) {
            log.error(`[Setup] ${err && err.message ? String(err.message).split('\n')[0].slice(0, 200) : 'failed'}`);
            send(res, 500, { ok: false, error: 'The sign-in apps could not be checked', code: 'setup.internal' });
        }
    });

    // The owner's registrar access answers, for the registrar and keys Domains holds right now (read again here: answers
    // for keys that changed since the page was drawn are refused, never kept for the new ones).
    r.post('/registrar', async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const picked = Object.keys(ACCESS_ANSWERS).every((k) => ACCESS_ANSWERS[k].includes(body[k]));
            if (!picked || typeof body.registrar !== 'string' || typeof body.basis !== 'string') return send(res, 400, { ok: false, error: 'Answer key, funded and eligible for the registrar shown', code: 'setup.bad_request' });
            const db = dbOf(req);
            const store = await registrarStore(db, log);
            // The answers kept when this request began: Domains may be slow, and what it says then may be old by the time
            // it lands (below).
            const began = JSON.stringify(store.get(ACCESS) || null);
            const a = await caller.serviceNamespaces(req, 'domains', { timeout: LIST_TIMEOUT_MS });
            if (!a.answered) return send(res, 503, { ok: false, error: 'OpenVibe.Domains did not answer, so nothing was saved. Try again in a moment.', code: 'setup.domains_unavailable' });
            const tests = await latestTests(db);
            const rows = [];
            for (const ns of a.namespaces.filter((n) => n.namespace === REGISTRARS_NS)) {
                for (const [key, prop] of Object.entries((ns.schema && ns.schema.properties) || {})) {
                    if (prop && typeof prop === 'object' && prop['x-owner-input'] && typeof prop['x-owner-input'] === 'object') rows.push(keyRow('domains', ns, key, prop, tests));
                }
            }
            const now_ = registrarRow(settleDependents(settleAlternatives(rows)), null);
            if (!now_ || !now_.basis || now_.registrar !== body.registrar || now_.basis !== body.basis) {
                return send(res, 409, { ok: false, error: 'The registrar keys changed since this page was drawn. Look at the row again and answer for the keys saved now.', code: 'setup.registrar_changed' });
            }
            const changed = () => send(res, 409, { ok: false, error: 'The registrar keys changed since this page was drawn. Look at the row again and answer for the keys saved now.', code: 'setup.registrar_changed' });
            await oneAtATime(async () => {
                // Answers saved for other keys while this one waited on Domains were given for keys saved after the ones
                // it read: a late save never replaces them with answers for keys that are no longer there.
                const kept = store.get(ACCESS) || null;
                if (kept && JSON.stringify(kept) !== began && kept.basis !== now_.basis) return changed();
                const value = { registrar: now_.registrar, basis: now_.basis, key: body.key, funded: body.funded, eligible: body.eligible, at: new Date(now()).toISOString(), by: String(req.user.username || '').slice(0, 80) };
                const snap = await store.apply({ [ACCESS]: value }, { merge: true, actor: siteConfig.actorOf(req.user), reason: `Registrar access: ${now_.registrar}` });
                try {
                    await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
                        .run(req.user.id, 'setup_registrar_access', JSON.stringify({ registrar: now_.registrar, key: body.key, funded: body.funded, eligible: body.eligible, revision: snap && snap.revision }));
                } catch (err) { log.warn(`[Setup] audit row failed: ${err.message}`); }
                send(res, 200, { ok: true, row: registrarRow(rows, store.get(ACCESS)) });
            });
        } catch (err) {
            log.error(`[Setup] ${err && err.message ? String(err.message).split('\n')[0].slice(0, 200) : 'failed'}`);
            send(res, 500, { ok: false, error: 'The answers could not be saved', code: 'setup.internal' });
        }
    });

    return r;
}

module.exports = { createSetupRoutes, checklist, keyRow, testOf, registrarRow, settleAlternatives, settleDependents, settleSignIns, applyProblems, latestProblems, PROBLEMS, taskRow, isSecretKey, tasksStore, proofStore, registrarStore, latestTests, TASKS_SCHEMA, PROOF_SCHEMA, REGISTRAR_SCHEMA, NAMESPACE, PROOF_NAMESPACE, REGISTRAR_NAMESPACE, GROUPS, STATES };
