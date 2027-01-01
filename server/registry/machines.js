'use strict';
/**
 * The machines hub (plan L34, step M2): a person's machines on openvibe.link/machines.
 *
 * Bot stays the registry of the machines. Network fronts it: every route here calls Bot's machines API as the
 * person (with a service token of Network's own, naming the person in X-OV-Subject), so Bot checks that the
 * machine is that person's own and answers as the authority it is. Nothing of the machine is stored here.
 *
 *   GET    /api/v1/machines             network.machines.read   → { machines: [machine] }
 *   GET    /api/v1/machines/roles       network.machines.read   → { roles: [role] }          (the catalogue)
 *   GET    /api/v1/machines/jobs        network.machines.read   → { jobs, machines, unread, days, more } (all of them, own session)
 *   GET    /api/v1/machines/:id         network.machines.read   → { machine }
 *   POST   /api/v1/machines/pairings    network.machines.manage → 201 { pairing, words }
 *   GET    /api/v1/machines/pairing-words[?machine=dev_…]  public → { text, links }  (pairing-words.js; Link reads it too)
 *   PATCH  /api/v1/machines/:id         network.machines.manage → { machine }                (a new name)
 *   PUT    /api/v1/machines/:id/roles   network.machines.manage → { machine }                (the whole set)
 *   POST   /api/v1/machines/:id/roles/:role                     → { machine, stale? }  (one role on or off, own session)
 *   POST   /api/v1/machines/:id/revoke  network.machines.manage → { machine }
 *   POST   /api/v1/machines/:id/agent-computer, /watch-probe, /ai-models, /shared-desks, /shared-desktops, /shared-jobs
 *                                                                          → { machine, stale? } (own session)
 *          The switches take { on, intent?: { view, seq } }: one switch at a time, the newest tap of a page wins
 *          (registry/switch-intents.js); `stale` says a newer tap of that page already came, so this one changed nothing.
 *   POST   /api/v1/machines/:id/network-for                                → { machine, stale? } (own session)
 *          { network_for: 'owner' | 'everyone', intent? }: whose jobs may use the machine's internet connection (Bot).
 *   POST   /api/v1/machines/:id/screen  network.machines.manage → 201 { machine_id, … } (the live screen)
 *   GET    /api/v1/machines/:id/screen  network.machines.read   → { live, signaling_url, … }
 *   DELETE /api/v1/machines/:id/screen  network.machines.manage → { stopped }
 *   POST   /api/v1/machines/:id/screen/input                    → { done }      (mouse and keyboard)
 *   GET    /api/v1/machines/:id/desks   network.machines.read   → { desks, max_desks }
 *   POST   /api/v1/machines/:id/desks/:desk/stop, /live         → { stopped } / 201 the screen
 *   GET    /api/v1/machines/:id/shares  network.machines.read   → { shares }     (screen links)
 *   DELETE /api/v1/machines/:id/shares/:share                   → { revoked }
 *   GET    /api/v1/machines/:id/jobs    network.machines.read   → { jobs, others, days }   (plan 8.2: what ran there)
 *   POST   /internal/machines/status    network.link.manage    → 202                        (Bot's report)
 *
 * Who may call: the person, with their own session; or an app holding the capability with the person's
 * consent — the token names the person in on_behalf_of, and the person's grant for the capability must still be
 * approved. A machine that is not that person's is not there at all (404, never 403), so nobody can probe whose
 * machine an id is. The owner's switches, the live screen and its links, and the desks are their own session only:
 * no app or run token turns on what an agent may do with the computer, opens its screen or hands out its desks.
 *
 * The events (through OpenVibe.Events, server/developer/event-relay.js): network.machine.online and
 * .offline (Bot's report of a machine's state, once per change), .paired (the machine redeemed its code),
 * .roles_changed and .revoked (the person's own changes).
 */
const express = require('express');
const QRCode = require('qrcode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('../config');
const { capabilities, http, ids, serviceAuth, validate } = require('openvibe-contracts');
const eventRelay = require('../developer/event-relay');
const switchIntents = require('./switch-intents');
const { pairingWords } = require('./pairing-words');

const READ = 'network.machines.read';
const MANAGE = 'network.machines.manage';
/** The capability Network holds at Bot: it acts for a person, and Bot checks the machine is that person's. */
const BOT_CAP = 'bot.machine.manage';
const SELF_AUDIENCE = 'openvibe.network';
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const MACHINE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const PRINCIPAL = /^lnk_[0-9A-HJKMNP-TV-Z]{26}$/;
const KINDS = new Set(['onboard', 'bridge', 'server']);
// Whose jobs may use a machine's internet connection (Bot's devices.network_for): the two words Bot knows.
const NETWORK_FOR = Object.freeze(['owner', 'everyone']);
const TOKEN_TTL_S = 300;
// How long a call to Bot may take, and how long the person waits for a switch's change (which itself is never cut off).
const BOT_WAIT_MS = 8000;
const SETTLE = { settle: true };

/**
 * The catalogue of machine roles, for a pin that does not carry the products' manifests. This checkout pins
 * Contracts 0.261.0, where the catalogue lives: each product declares the roles it installs
 * (registry.service-manifest@1's machineRoles) and the hub shows the union. The copy below is the fallback for
 * an older pin; keep it in step with the manifests.
 */
const LOCAL_ROLES = [
    { id: 'codes.worker', name: 'Codes worker', installs: 'the Codes job runner (the coding agent and the job sandbox)', shows: 'Runs your coding jobs, such as a task you start on openvibe.codes.' },
    { id: 'desks.host', name: 'Desk host', installs: 'the desk sandbox (a private browser desk for every session)', shows: "Hosts desks for agents, yours and other people's." },
    { id: 'ai.host', name: 'AI host', installs: "the local model server (Ollama, LM Studio) as OpenVibe Link's ai plugin", shows: 'Serves your own AI models, on your own machine.' },
    { id: 'bot.robot', name: 'Robot', installs: 'the robot drivers the profile asks for', shows: 'Drives a robot, and takes its commands.' },
];

/** The roles the products declare (Contracts 0.261.0), or the local copy when the pin does not carry them. */
function catalogue() {
    let declared = [];
    try {
        const contracts = require('openvibe-contracts');
        declared = (contracts.services.manifests || []).flatMap((m) => (Array.isArray(m.machineRoles) ? m.machineRoles : []));
    } catch { /* the catalogue is the local copy */ }
    return declared.length ? declared : LOCAL_ROLES;
}

/** The role ids, in the catalogue's order. */
const roleIds = () => catalogue().map((r) => r.id);

/** Whether the catalogue has that role. */
const isKnownRole = (id) => roleIds().includes(String(id || ''));

/**
 * The roles of a request, checked: a list of ids, each in the catalogue. A role outside it is refused here as
 * well as by Bot, so the person is told before anything is called. → the ids, or null when one is unknown.
 */
function normaliseRoles(list) {
    if (!Array.isArray(list)) return null;
    const want = roleIds();
    const out = [];
    for (const raw of list) {
        const id = String(raw || '');
        if (!want.includes(id)) return null;
        if (!out.includes(id)) out.push(id);
    }
    return want.filter((id) => out.includes(id));
}

/** The kinds of work a machine reports as running now (network.machine@1's running[].kind). */
const RUNNING_KINDS = (() => {
    try { return new Set(require('openvibe-contracts').schema('network.machine@1').properties.running.items.properties.kind.enum); } catch { return new Set(); }
})();

/**
 * What the machine is doing right now, as Bot reported it from the Link (its Codes jobs, desks, models, robots):
 * only the contract's kinds, a whole count above zero and a short label pass. Anything else Bot or a Link adds
 * (a title, a path, someone's task) stays out of the owner's page.
 */
function runningOf(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const r of list.slice(0, 8)) {
        if (!r || typeof r !== 'object' || !RUNNING_KINDS.has(r.kind) || !Number.isInteger(r.count) || r.count < 1) continue;
        if (out.some((x) => x.kind === r.kind)) continue;
        const item = { kind: r.kind, count: Math.min(r.count, 9999) };
        // 120 characters as the contract counts them (code points): a cut by UTF-16 units splits an emoji in two.
        if (typeof r.label === 'string' && r.label.trim()) item.label = Array.from(r.label.trim().slice(0, 240)).slice(0, 120).join('');
        out.push(item);
    }
    return out;
}

/** One machine as the hub shows it (network.machine@1): what Bot said, and nothing else. */
function machineOf(m) {
    const out = {
        id: String(m.id || ''),
        kind: KINDS.has(m.kind) ? m.kind : 'onboard',
        online: m.online === true,
        roles: Array.isArray(m.roles) ? m.roles.filter((r) => typeof r === 'string') : [],
        // An offline machine runs nothing (Bot says so too; a stale report never shows as work in progress).
        running: m.online === true ? runningOf(m.running) : [],
    };
    if (typeof m.name === 'string' && m.name) out.name = m.name;
    if (typeof m.os === 'string' && m.os) out.os = m.os;
    // The cross-site picker needs only a displayable system label and the abilities
    // already granted to this machine; never expose node credentials or relay data.
    out.system = out.os || out.kind;
    out.can_run = out.roles.map((role) => ({ 'codes.worker': 'worker', 'desks.host': 'browser', 'ai.host': 'models', 'bot.robot': 'robot' }[role] || role));
    if (typeof m.last_seen_at === 'string' && m.last_seen_at) out.last_seen_at = m.last_seen_at;
    if (typeof m.node_version === 'string' && m.node_version) out.node_version = m.node_version;
    // What the machine is, in one line (Bot's specs_words, Link v0.66: CPU, threads, memory, GPU, OS), and the few facts
    // a picker weighs. Bot has bounded them; only these pass.
    if (typeof m.specs_words === 'string' && m.specs_words) out.specs_words = m.specs_words.slice(0, 200);
    if (m.specs && typeof m.specs === 'object') {
        const s = m.specs, gpu = Array.isArray(s.gpus) && s.gpus[0] && typeof s.gpus[0] === 'object' ? s.gpus[0] : null;
        const v = s.virtualization && typeof s.virtualization === 'object' ? s.virtualization : {};
        out.specs = {
            memory_mb: Number.isFinite(s.memory_mb) ? s.memory_mb : null,
            threads: s.cpu && Number.isFinite(s.cpu.threads) ? s.cpu.threads : null,
            gpu: gpu && typeof gpu.model === 'string' ? gpu.model.slice(0, 120) : null,
            gpu_vram_mb: gpu && Number.isFinite(gpu.vram_mb) ? gpu.vram_mb : null,
            disk_free_gb: Number.isFinite(s.disk_free_gb) ? s.disk_free_gb : null,
            vm: v.kvm === true ? 'kvm' : v.apple_vz === true ? 'apple' : v.hyperv === true ? 'hyperv' : null,
        };
    }
    if (typeof m.node_id === 'string' && PRINCIPAL.test(m.node_id)) out.principal_id = m.node_id;
    // Bot has already bounded this Link heartbeat. Keep only the readiness facts the
    // owner's machine card needs; never pass a login, key, or account through.
    if (Array.isArray(m.fleet)) out.fleet = m.fleet.slice(0, 16).filter((a) => a && /^[a-z0-9-]{1,40}$/.test(a.agent)).map((a) => ({
        agent: a.agent, installed: a.installed === true, signed_in: a.signed_in === true,
    }));
    if (typeof m.fleet_at === 'string' && m.fleet_at) out.fleet_at = m.fleet_at;
    // The owner's controls (the Link hub's machine card): each switch the machine itself reported, plus what its
    // computer plugin offers. The values are Bot's, never an assumption: a machine that has not said is off. Only
    // the shape is narrowed here (no file roots, tools or paths), as with the rest of the hub's view.
    const computer = m.computer && typeof m.computer === 'object' ? m.computer : null;
    out.controls = {
        agent_computer: m.agent_computer === true,
        watch_probe: m.watch_probe === true,
        // 2026-11-12: the owner's AI may use the models here; the desks are lent to other people's agents.
        ai_models: m.ai_models === true,
        shared_desks: m.shared_desks === true,
        // 2026-11-14 (Link v0.65.0): whole desktops lent too, and other people's jobs (coding tasks and agents). The
        // worker's facts say whether this machine can: its classes and whether its Link serves other people.
        shared_desktops: m.shared_desktops === true,
        shared_jobs: m.shared_jobs === true,
        // Whose jobs may use its internet connection (Bot #968): 'owner' or 'everyone'. An older Bot does not say, and
        // then the card shows no switch for it, rather than one that guesses.
        ...(NETWORK_FOR.includes(m.network_for) ? { network_for: m.network_for } : {}),
        worker: m.worker && typeof m.worker === 'object' ? {
            classes: Array.isArray(m.worker.classes) ? m.worker.classes.filter((c) => typeof c === 'string' && /^[a-z]{1,16}$/.test(c)).slice(0, 8) : [],
            serve_others: m.worker.serve_others === true,
        } : null,
        computer: !!computer,
        ...(computer ? {
            level: typeof computer.level === 'string' ? computer.level : null,
            probe: !!(computer.probe && typeof computer.probe === 'object'),
            screen: {
                available: !!(computer.screen && computer.screen.stream === true),
                live: computer.screen_stream === 'live',
            },
            desk: computer.desk && typeof computer.desk === 'object' ? {
                available: true,
                screen: computer.desk.screen === true,
                named: computer.desk.named === true,
                sandboxed: computer.desk.isolation === 'sandbox',
                running: Number.isInteger(computer.desks_running) ? computer.desks_running : null,
                ...(Number.isInteger(computer.desk.max_desks) ? { max: computer.desk.max_desks } : {}),
                ...(Array.isArray(computer.desk.kinds) ? { kinds: computer.desk.kinds.filter((k) => typeof k === 'string').slice(0, 5) } : {}),
            } : { available: false },
            // The models the machine serves (its ai plugin): how many, and whether it offers them to everyone.
            ai: computer.ai && typeof computer.ai === 'object' ? {
                available: true,
                models: Array.isArray(computer.ai.models) ? computer.ai.models.length : 0,
                offered: !!(computer.ai.offer && typeof computer.ai.offer === 'object' && computer.ai.offer.enabled === true),
            } : { available: false },
        } : {}),
    };
    return out;
}

/**
 * Network's own service token for Bot: sub svc:network, audience openvibe.bot, cap bot.machine.manage. Network
 * is the token issuer, so it signs its own five-minute token instead of asking itself for one (the same way the
 * events relay publishes under svc:network).
 */
function createBotClient({ baseUrl, privateKey, issuer, fetchImpl = globalThis.fetch, log = console, now = () => Date.now() }) {
    let cached = null;
    function token() {
        const iat = Math.floor(now() / 1000);
        if (cached && cached.exp - 60 > iat) return cached.token;
        const claims = {
            iss: issuer, sub: 'svc:network', actor_type: 'service', aud: ['openvibe.bot'], cap: [BOT_CAP],
            iat, exp: iat + TOKEN_TTL_S, jti: `tok_${crypto.randomBytes(12).toString('hex')}`,
        };
        cached = { token: serviceAuth.signServiceToken(claims, privateKey), exp: claims.exp };
        return cached.token;
    }
    /**
     * One call to Bot, as the person. Bot's own refusals are passed through (404 for a machine that is not the
     * person's, 422 for a role it does not know, 403 for a missing capability); anything else is an outage.
     *
     * An owner's switch (`settle`) is not cut off after 8 seconds: Bot would still apply a change Network had stopped
     * waiting for, after the next one, and the older tap would land over a newer saved one (review of #1609, 12-22).
     * The route answers the person in time itself (registry/switch-intents.js), while the change ends at Bot.
     */
    async function call(method, path, body, subject, { settle = false } = {}) {
        let res;
        try {
            res = await fetchImpl(`${baseUrl}${path}`, {
                method,
                headers: {
                    Authorization: `Bearer ${token()}`, Accept: 'application/json',
                    'X-OV-Subject': subject, ...(body ? { 'Content-Type': 'application/json' } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
                ...(settle ? {} : { signal: AbortSignal.timeout(BOT_WAIT_MS) }),
            });
        } catch (e) {
            throw Object.assign(new Error(`Bot did not answer for the machine: ${e.message}`), { status: 503, code: 'registry.bot_unavailable' });
        }
        const out = await res.json().catch(() => null);
        if (!res.ok || !out) {
            const code = (out && out.code) || 'registry.bot_unavailable';
            const status = res.status >= 400 && res.status < 600 ? res.status : 503;
            throw Object.assign(new Error((out && (out.detail || out.error)) || `Bot answered ${res.status}`), { status, code });
        }
        return out;
    }
    return {
        list: (subject) => call('GET', '/api/v1/machines', null, subject),
        get: (subject, id) => call('GET', `/api/v1/machines/${encodeURIComponent(id)}`, null, subject),
        rename: (subject, id, name) => call('PATCH', `/api/v1/machines/${encodeURIComponent(id)}`, { name }, subject),
        roles: (subject, id, roles) => call('PUT', `/api/v1/machines/${encodeURIComponent(id)}/roles`, { roles }, subject, SETTLE),
        revoke: (subject, id) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/revoke`, {}, subject),
        pairing: (subject) => call('POST', '/api/v1/machines/pairings', {}, subject),
        // The owner's switches and the live screen (the Link hub's machine card). Bot still owns every check:
        // a machine that is not the person's is 404 before any of these do anything.
        agentComputer: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/agent-computer`, { on: !!on }, subject, SETTLE),
        watchProbe: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/watch-probe`, { on: !!on }, subject, SETTLE),
        aiModels: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/ai-models`, { on: !!on }, subject, SETTLE),
        sharedDesks: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/shared-desks`, { on: !!on }, subject, SETTLE),
        sharedDesktops: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/shared-desktops`, { on: !!on }, subject, SETTLE),
        sharedJobs: (subject, id, on) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/shared-jobs`, { on: !!on }, subject, SETTLE),
        networkFor: (subject, id, choice) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/network-for`, { network_for: choice }, subject, SETTLE),
        screenStart: (subject, id, body) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/screen`, body || {}, subject),
        screenState: (subject, id) => call('GET', `/api/v1/machines/${encodeURIComponent(id)}/screen`, null, subject),
        screenStop: (subject, id) => call('DELETE', `/api/v1/machines/${encodeURIComponent(id)}/screen`, null, subject),
        screenInput: (subject, id, value) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/screen/input`, value || {}, subject),
        desks: (subject, id) => call('GET', `/api/v1/machines/${encodeURIComponent(id)}/desks`, null, subject),
        deskStop: (subject, id, desk) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/desks/${encodeURIComponent(desk)}/stop`, {}, subject),
        deskLive: (subject, id, desk) => call('POST', `/api/v1/machines/${encodeURIComponent(id)}/desks/${encodeURIComponent(desk)}/live`, {}, subject),
        shares: (subject, id) => call('GET', `/api/v1/machines/${encodeURIComponent(id)}/shares`, null, subject),
        jobs: (subject, id) => call('GET', `/api/v1/machines/${encodeURIComponent(id)}/jobs`, null, subject),
        revokeShare: (subject, id, share) => call('DELETE', `/api/v1/machines/${encodeURIComponent(id)}/shares/${encodeURIComponent(share)}`, null, subject),
    };
}

/**
 * A machine's jobs as the hub shows them: the fields Bot promises (Bot #639), newest first as Bot sent them, at most 50;
 * a malformed row is dropped. One machine's Jobs tab and the Jobs on all your machines box both read through this.
 */
const JOB_STATES = new Set(['queued', 'placed', 'running', 'succeeded', 'failed', 'cancelled', 'expired']);
function jobsOf(out) {
    const when = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : null);
    return (out && Array.isArray(out.jobs) ? out.jobs : []).slice(0, 50).flatMap((j) => {
        if (!j || !/^job_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(j.id)) || !JOB_STATES.has(j.state)) return [];
        return [{
            id: j.id, state: j.state, class: String(j.class || '').slice(0, 40),
            created_at: when(j.created_at), finished_at: when(j.finished_at),
            wall_ms: Number.isFinite(j.wall_ms) ? j.wall_ms : null,
            exit_code: Number.isInteger(j.exit_code) ? j.exit_code : null,
            exit_reason: typeof j.exit_reason === 'string' ? j.exit_reason.slice(0, 40) : null,
        }];
    });
}
/** How many machines the Jobs box asks Bot about at once: a person with more sees the first ones and is told so. */
const JOBS_MACHINES = 20;

/** The problem a route answers with: the status and the code, in the estate's shape. */
class MachineError extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/**
 * The event envelope for a machine event (events.event-envelope@1). Only the ids, the owner and when: never a
 * credential, a hash or an address.
 */
function envelope(type, { actor, subject, payload, at }) {
    return {
        event_id: ids.newId('event', Date.parse(at)), event_type: type, version: 1, source: 'network',
        actor, timestamp: at, visibility: 'internal', subject, payload,
    };
}

/**
 * Publish a machine event into the outbox (OpenVibe.Events). The payload contracts are Contracts 0.261.0: the
 * envelope is checked against its contract here, the payload by the tests.
 */
async function publish(db, type, event) {
    const env = checked(type, event);
    await eventRelay.writerFor(db).enqueue(db, env);
    return env;
}

function checked(type, event) {
    const env = envelope(type, event);
    const v = validate('events.event-envelope@1', env);
    if (!v.valid) throw new Error(`machines: bad event ${JSON.stringify((v.errors || []).slice(0, 3))}`);
    return env;
}

/**
 * The event of a change Bot has already made (12-23, review of #1609: the outbox write failed after Bot had saved a role, the
 * page's retry found the role set and said "Saved", and nobody was ever told of the change). The change stands, so the person
 * is answered as saved and the event is owed: it is written again until the outbox takes it, in the order the changes were
 * made and with the event_id it was made with. What is owed is also written to a file beside the server's other data, so a
 * stop, a deploy or a crash while the database is away does not lose it: the next start takes it up again (resumeOwed,
 * server/index.js). An event written twice that way is one event: the outbox keeps one row for each event_id.
 *
 *   tell(db, type, event) → once the event is written, or owed and logged; it throws only for a malformed event
 *   tell.flush()          → once everything owed was tried again
 *   tell.resume(db)       → the same for what an earlier process still owed
 */
function createTeller({ file = null, write = (db, env) => eventRelay.writerFor(db).enqueue(db, env), after = (ms, fn) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); }, log = console } = {}) {
    const owed = [];   // [db, envelope, on disk already]
    let last = Promise.resolve(), wait = 1000, planned = false, begun = false, journal = file ? 'unread' : 'none';   // unread | empty | holds
    /** What an earlier process owed, before anything this one made. A journal that cannot be read now is asked again next time. */
    async function readJournal(db) {
        if (journal !== 'unread' || !db) return;
        let text;
        try { text = await fs.promises.readFile(file, 'utf8'); } catch (e) {
            if (e.code === 'ENOENT') journal = 'empty';
            else log.error(`[machines] what an earlier process owed could not be read: ${e.message}`);
            return;
        }
        const left = [];
        for (const line of text.split('\n')) {
            let env = null;
            try { env = JSON.parse(line); } catch { if (line.trim()) log.error('[machines] a line of what an earlier process owed could not be read: left out'); }
            if (env && validate('events.event-envelope@1', env).valid && ![...left, ...owed].some(([, x]) => x.event_id === env.event_id)) left.push([db, env, true]);
        }
        owed.unshift(...left);
        journal = 'holds';
    }
    /**
     * Events are only ever added to the journal, one a line, and it goes when nothing is owed: a journal that could not be read
     * is never written over. When the disk refuses too they are kept here and written with the next try, and the log says so.
     */
    async function keep() {
        if (!file) return;
        try {
            const fresh = owed.filter((x) => !x[2]);
            if (fresh.length) {
                await fs.promises.mkdir(path.dirname(file), { recursive: true });
                // The first one starts a line of its own: a crash may have cut the last line of the process before.
                await fs.promises.appendFile(file, `${begun ? '' : '\n'}${fresh.map(([, env]) => `${JSON.stringify(env)}\n`).join('')}`, { mode: 0o600 });
                begun = true;
                for (const x of fresh) x[2] = true;
                if (journal === 'empty') journal = 'holds';
            } else if (!owed.length && journal === 'holds') { await fs.promises.rm(file, { force: true }); journal = 'empty'; }
        } catch (e) { log.error(`[machines] ${owed.length} event(s) owed could not be kept on disk: ${e.message}`); }
    }
    async function drain(db) {
        await readJournal(db || (owed[0] && owed[0][0]));
        try {
            while (owed.length) {
                // The outbox keeps one row for each event_id: one an earlier process wrote just before it stopped is written.
                try { await write(owed[0][0], owed[0][1]); } catch (e) { if (e.code !== '23505') throw e; }
                owed.shift();
            }
            wait = 1000;
            await keep();
        } catch (e) {
            await keep();
            log.error(`[machines] ${owed.length} event(s) not written yet (${owed[0][1].event_type}): ${e.message}`);
            if (!planned) { planned = true; after(wait, () => { planned = false; return tell.flush(); }); wait = Math.min(wait * 2, 60_000); }
        }
    }
    async function tell(db, type, event) {
        owed.push([db, checked(type, event), false]);
        await tell.flush();
    }
    tell.flush = (db) => (last = last.then(() => drain(db)));   // one at a time, each after what was asked before it
    tell.resume = (db) => tell.flush(db);
    return tell;
}
const sharedTell = createTeller({ file: path.join(path.resolve(config.dataDir), 'machine-events-owed.json') });
const flushOwed = () => sharedTell.flush();
const resumeOwed = (db) => sharedTell.resume(db);

/**
 * The guard for a hub route: the person's own session, or a token that names a person and holds the capability.
 *
 * The capabilities network.machines.read and network.machines.manage are in Contracts 0.261.0, which this checkout
 * pins, so the capability is checked by name (capabilities.grants is a plain string check, the same one the
 * contracts' own guard makes) and the token is verified here: this guard also holds the app's consent and the
 * person's own session, which the contracts' guard does not.
 */
function hubGuard(capability, { db, publicKey, issuer, requireAuth }) {
    return async function hubGuardMiddleware(req, res, next) {
        const auth = String(req.headers.authorization || '');
        if (auth.startsWith('Bearer ')) {
            // A service or app token (Network's own issuer signed it). Anything else — the person's own session
            // token, for one — is not one, and the session guard below decides.
            const r = serviceAuth.verifyServiceToken(auth.slice(7).trim(), { publicKey, issuer, audience: SELF_AUDIENCE });
            if (r.ok) {
                const claims = r.claims;
                if (!capabilities.grants(claims.cap || [], capability)) {
                    return http.sendProblem(res, 403, 'capability.denied', { detail: `${capability} not granted` });
                }
                const person = String(claims.on_behalf_of || '');
                if (!SUBJECT.test(person)) {
                    return http.sendProblem(res, 403, 'capability.owner_denied', { detail: 'the token names no person to act for' });
                }
                // The person's consent: an app's grant for this capability must still be approved. A service
                // token (a run token) holds its own grant, checked when it was minted.
                const appId = String(claims.sub || '').replace(/^app:/, '');
                if (claims.actor_type === 'app') {
                    const database = typeof db === 'function' ? db(req) : db;
                    const grant = await database.prepare('SELECT status FROM dev_grants WHERE app_id = ? AND capability = ?').get(appId, capability);
                    if (!grant || grant.status !== 'approved') {
                        return http.sendProblem(res, 403, 'capability.owner_denied', { detail: 'the person did not consent to this' });
                    }
                }
                req.hub = {
                    kind: claims.actor_type === 'app' ? 'app' : 'service',
                    sub: claims.sub,
                    subject: person,
                    actor: claims.actor_type === 'app'
                        ? { type: 'app', id: appId }
                        : { type: 'service', id: String(claims.sub || '').replace(/^svc:/, '') },
                };
                return next();
            }
        }
        return requireAuth(req, res, next);
    };
}

/**
 * The routes of the hub (plan L34, step M2).
 *
 *   bot          the client for Bot's machines API (createBotClient)
 *   requireAuth  the person's session guard
 *   publicKey    Network's public key (the app tokens are signed by Network)
 *   issuer       Network's issuer (the same string its tokens carry)
 */
function routers({ bot, requireAuth, publicKey, issuer, db = (req) => req.app.locals.db, now = () => Date.now(), intents = switchIntents.shared, tell = sharedTell }) {
    const hub = express.Router();
    const compute = express.Router();
    hub.use(http.middleware());
    compute.use(http.middleware());
    const read = hubGuard(READ, { db, publicKey, issuer, requireAuth });
    const manage = hubGuard(MANAGE, { db, publicKey, issuer, requireAuth });

    /** The person the call acts for: the app's token names them, or the session is theirs. */
    async function subjectOf(req) {
        if (req.hub) return req.hub.subject;
        const { ensureUserSubject } = require('../identity/subjects');
        const sid = await ensureUserSubject(req.app.locals.db, req.user);
        if (!SUBJECT.test(String(sid || ''))) throw new MachineError(403, 'registry.guest', 'sign in with an account to see your machines');
        return sid;
    }
    /** Who changed it: the person, or the app that acts with their consent. */
    const actorOf = (req, subject) => (req.hub && req.hub.actor ? req.hub.actor : { type: 'user', id: subject });

    /**
     * The machine the route names. A machine's id is Bot's own (dev_ and 26 characters), so anything else never
     * reaches Bot: the hub answers as it answers for a machine that is not there.
     */
    const machineId = (req) => {
        const id = String((req.params && req.params.id) || '');
        if (!MACHINE.test(id)) throw new MachineError(404, 'registry.machine_not_found', 'there is no such machine');
        return id;
    };

    /**
     * The person's own session, and nothing else, may add a machine or a role.
     *
     * A token that acts for the person (an app's, or a run's) may read the machines, rename one and revoke one:
     * none of those can give the person a new machine or a new capability. Pairing a machine and choosing what it
     * does are different: a machine paired that way, or a role given that way, would carry the person's jobs and
     * their desks, so only the person in their own session decides that.
     */
    const ownSession = (req, res, next) => {
        if (req.hub) {
            return http.sendProblem(res, 403, 'capability.owner_denied', {
                detail: 'only your own session on openvibe.network changes what a machine does',
            });
        }
        return next();
    };

    const send = async (res, fn) => {
        try { return await fn(); } catch (e) {
            if (e instanceof MachineError) return http.sendProblem(res, e.status, e.code, { detail: e.message });
            if (e && e.status && e.code) return http.sendProblem(res, e.status, e.code, { detail: e.message });
            console.error('[machines]', e.message);
            return http.sendProblem(res, 500, 'registry.failed', { detail: 'the machines could not be read or changed' });
        }
    };

    // What pairing a computer means (change list 13): the same line the pairing step shows, for OpenVibe Link's own
    // pairing screen, which has no session yet. Words only: the machine id is checked and only echoed into its links.
    hub.get('/pairing-words', (req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        res.json(pairingWords(typeof req.query.machine === 'string' ? req.query.machine : null));
    });

    // The catalogue, so the page can show what a machine may do for the network.
    hub.get('/roles', read, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        res.json({ roles: catalogue() });
    }));

    // The person's machines: Bot's list, as the hub shows them. An answer from Bot without a list is a list not read,
    // never "no machines": a 503, so My machines on /my stays hidden instead of saying "0 paired" and offering to pair.
    // Only Bot's own `machines: []` is none.
    hub.get('/', read, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const out = await bot.list(subject);
        if (!out || !Array.isArray(out.machines)) throw new MachineError(503, 'registry.bot_unavailable', 'Bot did not send the machine list');
        const machines = out.machines.map(machineOf);
        res.json({ machines });
    }));

    // The jobs on all the person's machines (plan 286: the Link strip's Jobs), newest first: one machine's Jobs tab, for
    // every machine at once. A machine whose jobs could not be read is named in `unread`, never shown as one with no jobs;
    // one that is no longer theirs by the time its jobs are asked for (Bot's bot.device_not_found) is left out, and any
    // other refusal (a Bot without the route answers a plain 404) is unread too. Before /:id, which would
    // take "jobs" for a machine id. The same rule as the tab: the person's own session.
    hub.get('/jobs', read, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const out = await bot.list(subject);
        const all = (out && Array.isArray(out.machines) ? out.machines : []).map(machineOf).filter((m) => MACHINE.test(m.id));
        const asked = all.slice(0, JOBS_MACHINES);
        const reads = await Promise.all(asked.map((m) => bot.jobs(subject, m.id).then((o) => ({ m, o: o || {} }), (e) => ({ m, e }))));
        const jobs = [], machines = [], unread = [];
        let days = 30;
        for (const { m, o, e } of reads) {
            const named = { id: m.id, ...(m.name ? { name: m.name } : {}) };
            if (e && e.code === 'bot.device_not_found') continue;
            if (e) { unread.push(named); continue; }
            days = Number(o.days) || days;
            machines.push({ ...named, online: m.online, others: Number.isInteger(o.others) ? o.others : 0 });
            for (const j of jobsOf(o)) jobs.push({ ...j, machine_id: m.id });
        }
        jobs.sort((a, b) => (Date.parse(b.created_at) || 0) - (Date.parse(a.created_at) || 0));
        res.json({ days, jobs: jobs.slice(0, 100), machines, unread, more: Math.max(0, all.length - asked.length) });
    }));

    // Link is the single place to discover where a job can run. The other sources are
    // visible while their placement adapters are being connected, but cannot be picked.
    const computeKinds = ['personal', 'cloud', 'exchange', 'community'];
    const computeList = async (req) => {
        const subject = await subjectOf(req);
        const out = await bot.list(subject);
        const machines = (out && Array.isArray(out.machines) ? out.machines : []).map(machineOf);
        const candidates = machines.map((m) => {
            const ready = m.online && m.roles.includes('codes.worker');
            return { id: m.id, ...(m.principal_id ? { principal_id: m.principal_id } : {}), kind: 'personal', name: m.name || m.id,
                status: ready ? 'ready' : 'unavailable', price: { amount_usd: 0, unit: 'hour' },
                reason: ready ? null : m.online ? 'Turn on \u201cRun my coding tasks\u201d for this computer on openvibe.link/machines.' : 'This computer is offline.' };
        });
        const sources = [
            { kind: 'personal', name: 'Your Link machines', status: candidates.some((c) => c.status === 'ready') ? 'ready' : 'unavailable', reason: candidates.length ? null : 'Pair a machine in Link.' },
            { kind: 'cloud', name: 'OpenVibe cloud machines', status: 'coming_soon', reason: 'No cloud pool is accepting jobs yet.' },
            { kind: 'exchange', name: 'Exchange GPU rentals', status: 'coming_soon', reason: 'A live GPU quote and spending ceiling are required before a rental can start.', price: null },
            { kind: 'community', name: 'Community machines', status: 'coming_soon', reason: 'Shared machine permissions and placement are being connected.' },
        ];
        return { sources, candidates };
    };
    compute.get('/', read, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const result = await computeList(req);
        const kind = req.query.kind;
        if (kind && !computeKinds.includes(kind)) return http.sendProblem(res, 400, 'link.compute_kind', { detail: 'Unknown compute source.' });
        res.json(kind ? { sources: result.sources.filter((s) => s.kind === kind), candidates: result.candidates.filter((c) => c.kind === kind) } : result);
    }));
    compute.post('/pick', read, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const kind = String((req.body || {}).kind || 'personal');
        const id = String((req.body || {}).id || '');
        if (!computeKinds.includes(kind)) return http.sendProblem(res, 400, 'link.compute_kind', { detail: 'Unknown compute source.' });
        if (kind !== 'personal') return http.sendProblem(res, 409, 'link.compute_unavailable', { detail: 'This source is not accepting jobs yet.' });
        const { candidates } = await computeList(req);
        const chosen = id ? candidates.find((c) => c.id === id) : candidates.find((c) => c.status === 'ready');
        if (!chosen) return http.sendProblem(res, 404, 'link.compute_missing', { detail: 'No such machine of yours is available.' });
        if (chosen.status !== 'ready') return http.sendProblem(res, 409, 'link.compute_unavailable', { detail: chosen.reason });
        res.json({ choice: chosen });
    }));

    hub.get('/:id', read, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const out = await bot.get(subject, machineId(req));
        res.json({ machine: machineOf(out && out.machine) });
    }));

    // A one-time code to pair a machine with the person's account, and the command to run on it. The code is
    // shown once here and never again.
    hub.post('/pairings', manage, ownSession, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const out = await bot.pairing(subject);
        const p = (out && out.pairing) || {};
        res.status(201).json({ pairing: {
            code: String(p.code || ''), expires_at: p.expires_at, installer: String(p.installer || ''),
            qr_data: await QRCode.toDataURL(String(p.code || ''), { width: 220, margin: 1 }),
            ...(p.pairing_id ? { pairing_id: p.pairing_id } : {}),
        }, words: pairingWords(null) });
    }));

    // A new name for the machine.
    hub.patch('/:id', manage, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const name = typeof (req.body || {}).name === 'string' ? (req.body.name).trim().slice(0, 80) : '';
        if (!name) throw new MachineError(422, 'registry.invalid_machine_name', 'a name is 1 to 80 characters');
        const out = await bot.rename(subject, machineId(req), name);
        res.json({ machine: machineOf(out && out.machine) });
    }));

    /** A switch's { on }: true or false, nothing else. */
    const booleanOn = (req) => {
        const on = (req.body || {}).on;
        if (typeof on !== 'boolean') throw new MachineError(422, 'registry.invalid_switch', 'on is true or false');
        return on;
    };

    // The machine's roles for the network. Bot keeps them as one list, so every change to it goes through one queue per
    // machine: a change reads the list as it is then and writes it back before the next one reads (two tabs, or a tab
    // and a phone, each turning on a different role at the same moment both count).
    const rolesKey = (subject, id) => `${subject}|${id}|roles`;
    async function setRoles(req, subject, id, roles) {
        const out = await bot.roles(subject, id, roles);
        const machine = machineOf(out && out.machine);
        await tell(req.app.locals.db, 'network.machine.roles_changed', {
            actor: actorOf(req, subject),
            subject: { type: 'machine', id: machine.id },
            payload: { machine_id: machine.id, owner: subject, roles: machine.roles, at: new Date(now()).toISOString() },
            at: new Date(now()).toISOString(),
        });
        return machine;
    }
    // The whole set, not a change (the admin guide applies a plan this way). A role outside the catalogue is refused.
    hub.put('/:id/roles', manage, ownSession, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const roles = normaliseRoles((req.body || {}).roles);
        if (!roles) throw new MachineError(422, 'registry.unknown_role', 'that is not a machine role');
        const id = machineId(req);
        const key = rolesKey(subject, id);
        // Every role is set by it: a page's tap sent again after this changes nothing (switch-intents.js).
        for (const r of roleIds()) intents.stale(key, `role:${r}`, null);
        res.json({ machine: await intents.serial(key, () => setRoles(req, subject, id, roles), { wait: BOT_WAIT_MS }) });
    }));
    // One role on or off, onto the list as it is right then (the card's switches). Nothing else in the list moves.
    hub.post('/:id/roles/:role', manage, ownSession, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const role = String(req.params.role || '');
        if (!isKnownRole(role)) throw new MachineError(422, 'registry.unknown_role', 'that is not a machine role');
        const on = booleanOn(req);
        const intent = switchIntents.intentOf(req.body);
        const key = rolesKey(subject, id);
        const stale = intents.stale(key, `role:${role}`, intent);   // counted as it arrives, before the queue
        const out = await intents.serial(key, async () => {
            // The list is written back whole: an answer without one is an outage, not "no roles" (writing [role] back
            // would turn every other role off).
            const got = ((await bot.get(subject, id)) || {}).machine;
            if (!got || typeof got !== 'object' || !Array.isArray(got.roles)) throw new MachineError(503, 'registry.bot_unavailable', 'Bot did not say which roles the machine has: nothing changed');
            const current = machineOf(got);
            if (stale || current.roles.includes(role) === on) return { machine: current, stale };
            const roles = on ? [...current.roles, role] : current.roles.filter((r) => r !== role);
            return { machine: await setRoles(req, subject, id, roles), stale: false };
        }, { wait: BOT_WAIT_MS });
        res.json({ machine: out.machine, ...(out.stale ? { stale: true } : {}) });
    }));

    // The machine is no longer the person's: its credential dies at Bot, and its principal on Network with it.
    hub.post('/:id/revoke', manage, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = await bot.revoke(subject, id);
        const machine = machineOf(out && out.machine);
        const at = new Date(now()).toISOString();
        const reason = typeof (req.body || {}).reason === 'string' ? (req.body.reason).trim().slice(0, 500) : '';
        await tell(req.app.locals.db, 'network.machine.revoked', {
            actor: actorOf(req, subject),
            subject: { type: 'machine', id: machine.id },
            payload: {
                machine_id: machine.id, owner: subject, at,
                ...(machine.principal_id ? { principal_id: machine.principal_id } : {}),
                ...(reason ? { reason } : {}),
            },
            at,
        });
        res.json({ machine });
    }));

    // ── The owner's own controls (the Link hub's machine card) ─────────────────────────────────────
    // Bot owns every check (the machine is the person's own, 404 otherwise; a switch is the owner's). The hub
    // answers only from the person's own session: an app or a run acting for them may read and rename and revoke,
    // but it may not turn on what an agent may do with the computer, show its screen, or hand its desks out.
    // One switch at a time per machine and switch, and a page's older tap never lands after its newer one
    // (registry/switch-intents.js): a page closing with a save still on its way leaves the newest tap saved.
    const switchRoute = (route, change, valueOf = booleanOn) => hub.post(`/:id/${route}`, manage, ownSession, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const on = valueOf(req);
        const intent = switchIntents.intentOf(req.body);
        const key = `${subject}|${id}|${route}`;
        const stale = intents.stale(key, route, intent);
        const out = await intents.serial(key, async () => (stale
            ? { ...((await bot.get(subject, id)) || {}), stale: true }
            : change(subject, id, on)), { wait: BOT_WAIT_MS });
        res.json({ machine: machineOf((out && out.machine) || {}), ...(out && out.stale ? { stale: true } : {}) });
    }));
    switchRoute('agent-computer', (...a) => bot.agentComputer(...a));
    switchRoute('watch-probe', (...a) => bot.watchProbe(...a));
    // 2026-11-12: "Use the AI models on this computer" and "Lend browsers to other people's agents". Bot refuses to lend
    // the desks of a computer that does not keep each one in a sandbox of its own (409 bot.desks_not_sandboxed).
    switchRoute('ai-models', (...a) => bot.aiModels(...a));
    switchRoute('shared-desks', (...a) => bot.sharedDesks(...a));
    // 2026-11-14 (the owner: "desktop agents and running codes sessions and agents … shared for all users"): lend whole
    // desktops, and run other people's coding tasks and agents. Bot refuses each where the machine's Link cannot keep
    // that work in a sandbox of its own (409 bot.desktops_not_lent, bot.worker_not_shared).
    switchRoute('shared-desktops', (...a) => bot.sharedDesktops(...a));
    switchRoute('shared-jobs', (...a) => bot.sharedJobs(...a));
    // Whose jobs may use the machine's internet connection (Bot #968): only the owner's, or everybody's. Sites a lent
    // browser, desktop or job opens see its address, so only the owner's own session chooses, and only these two words.
    switchRoute('network-for', (...a) => bot.networkFor(...a), (req) => {
        const choice = (req.body || {}).network_for;
        if (!NETWORK_FOR.includes(choice)) throw new MachineError(422, 'registry.invalid_switch', 'network_for is owner or everyone');
        return choice;
    });

    // The live screen, to the owner only: Start (10 minutes by Bot's default), the state the page polls, Stop, and
    // the owner's own mouse and keyboard while it is shown. `signaling_url` is a viewer credential, so it never
    // leaves the person's own session.
    const DESK = /^(main|private|desk-[a-z0-9][a-z0-9-]{0,23})$/;
    const screenOf = (id, out) => {
        const desk = DESK.test(String((out && out.desk) || '')) ? String(out.desk) : 'main';
        const channel = out && out.live && typeof out.live.channel_url === 'string' && /^https:\/\/openvibe\.live\/@[A-Za-z0-9_.-]{1,40}$/.test(out.live.channel_url)
            ? out.live.channel_url : null;
        return {
            machine_id: id,
            streaming: !!(out && out.streaming === true),
            seconds: Number.isInteger(out && out.seconds) ? out.seconds : null,
            until: typeof (out && out.until) === 'string' ? out.until : null,
            desk,
            ...(channel ? { channel_url: channel } : {}),
        };
    };
    hub.post('/:id/screen', manage, ownSession, express.json({ limit: '8kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const body = req.body || {};
        const desk = body.desk == null || body.desk === '' ? 'main' : String(body.desk);
        if (!DESK.test(desk)) throw new MachineError(422, 'registry.invalid_desk', 'desk is main, private or desk-<name>');
        const out = await bot.screenStart(subject, id, { desk });
        res.status(201).json(screenOf(id, out));
    }));
    hub.get('/:id/screen', read, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = (await bot.screenState(subject, id)) || {};
        const url = typeof out.signaling_url === 'string' && /^wss?:\/\//.test(out.signaling_url) ? out.signaling_url : null;
        res.json({
            machine_id: id, live: !!url, signaling_url: url,
            state: out.state === 'live' ? 'live' : 'off', online: out.online === true,
            desk: DESK.test(String(out.desk || '')) ? out.desk : 'main',
        });
    }));
    hub.delete('/:id/screen', manage, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = await bot.screenStop(subject, id);
        res.json({ machine_id: id, stopped: !!(out && out.stopped === true) });
    }));
    hub.post('/:id/screen/input', manage, ownSession, express.json({ limit: '4kb' }), async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = await bot.screenInput(subject, id, req.body && typeof req.body === 'object' ? req.body : {});
        res.json({ machine_id: id, done: !!(out && out.done === true), desk: DESK.test(String((out && out.desk) || '')) ? out.desk : 'main' });
    }));

    // The desks running on the machine: read on demand (never polled), then stopped or put on the owner's Live
    // channel. Watching one is the screen route with its name.
    const deskOf = (req) => {
        const desk = String((req.params && req.params.desk) || '');
        if (!DESK.test(desk) || desk === 'main') throw new MachineError(422, 'registry.invalid_desk', 'desk is private or desk-<name>');
        return desk;
    };
    hub.get('/:id/desks', read, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = (await bot.desks(subject, id)) || {};
        const desks = (Array.isArray(out.desks) ? out.desks : []).flatMap((d) => {
            const desk = d && DESK.test(String(d.desk || '')) && d.desk !== 'main' ? String(d.desk) : null;
            if (!desk) return [];
            return [{
                desk,
                ...(typeof d.kind === 'string' ? { kind: d.kind.slice(0, 20) } : {}),
                ...(Number.isInteger(d.since) ? { since: d.since } : {}),
                ...(Number.isInteger(d.width) ? { width: d.width } : {}),
                ...(Number.isInteger(d.height) ? { height: d.height } : {}),
            }];
        }).slice(0, 50);
        res.json({ machine_id: id, desks, max_desks: Number.isInteger(out.max_desks) ? out.max_desks : null });
    }));
    hub.post('/:id/desks/:desk/stop', manage, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const desk = deskOf(req);
        await bot.deskStop(subject, id, desk);
        res.json({ machine_id: id, stopped: desk });
    }));
    hub.post('/:id/desks/:desk/live', manage, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const desk = deskOf(req);
        const out = await bot.deskLive(subject, id, desk);
        res.status(201).json(screenOf(id, { ...(out || {}), desk }));
    }));

    // The screen links the owner made (their agent makes them through Bot's watch-links route): listed and revoked,
    // never shown again. Only the person in their own session sees the list.
    hub.get('/:id/shares', read, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = (await bot.shares(subject, id)) || {};
        const shares = (Array.isArray(out.shares) ? out.shares : []).flatMap((s) => {
            const share = s && typeof s.id === 'string' && /^shr_[0-9A-Za-z]{1,64}$/.test(s.id) ? s.id : null;
            if (!share) return [];
            return [{
                id: share,
                ...(typeof s.label === 'string' && s.label ? { label: s.label.slice(0, 80) } : {}),
                control: s.control === true,
                desk: DESK.test(String(s.desk || '')) ? s.desk : 'main',
                ...(typeof s.created_at === 'string' ? { created_at: s.created_at } : {}),
                ...(typeof s.expires_at === 'string' ? { expires_at: s.expires_at } : {}),
                ...(typeof s.last_used_at === 'string' ? { last_used_at: s.last_used_at } : {}),
            }];
        });
        res.json({ machine_id: id, shares });
    }));
    // The jobs that ran on the machine (plan 8.2, Codex's Link hub walk 12-09: the hub had no job history): the owner's
    // own from Bot, newest first, and only how many of other people's ran there. Fields Bot did not promise are dropped.
    hub.get('/:id/jobs', read, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const out = (await bot.jobs(subject, id)) || {};
        res.json({ machine_id: id, days: Number(out.days) || 30, jobs: jobsOf(out), others: Number.isInteger(out.others) ? out.others : 0 });
    }));
    hub.delete('/:id/shares/:share', manage, ownSession, async (req, res) => await send(res, async () => {
        res.set('Cache-Control', 'private, no-store');
        const subject = await subjectOf(req);
        const id = machineId(req);
        const share = String((req.params && req.params.share) || '');
        if (!/^shr_[0-9A-Za-z]{1,64}$/.test(share)) throw new MachineError(404, 'registry.share_not_found', 'there is no such screen link');
        const out = await bot.revokeShare(subject, id, share);
        res.json({ machine_id: id, revoked: !!(out && out.revoked === true) });
    }));

    return { hub, compute };
}

/**
 * Bot's report of a machine's state (POST /internal/machines/status, network.link.manage — the capability Bot
 * already holds for the pairing authority). Each change is published once as network.machine.online or
 * network.machine.offline; Bot reports a change, not a heartbeat, so the event says what changed.
 */
function internalRouters({ guard, now = () => Date.now() }) {
    const internal = express.Router();
    internal.post('/machines/status', guard, express.json({ limit: '8kb' }), async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const body = req.body || {};
        const machineId = String(body.machine_id || '');
        const owner = String(body.owner || '');
        if (!MACHINE.test(machineId) || !SUBJECT.test(owner)) {
            return http.sendProblem(res, 400, 'registry.invalid_machine_status', { detail: 'machine_id and owner are required' });
        }
        const at = new Date(now()).toISOString();
        const online = body.online === true;
        const payload = { machine_id: machineId, owner, at };
        if (PRINCIPAL.test(String(body.principal_id || ''))) payload.principal_id = String(body.principal_id);
        await publish(req.app.locals.db, online ? 'network.machine.online' : 'network.machine.offline', {
            actor: { type: 'service', id: 'bot' },
            subject: { type: 'machine', id: machineId },
            payload, at,
        });
        res.status(202).json({ ok: true });
    });
    return { internal };
}

module.exports = { catalogue, roleIds, isKnownRole, normaliseRoles, machineOf, runningOf, createBotClient, hubGuard, routers, internalRouters, publish, createTeller, flushOwed, resumeOwed, READ, MANAGE, BOT_CAP, LOCAL_ROLES };
