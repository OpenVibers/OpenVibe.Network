'use strict';
/**
 * "Use my public posts for AI training" (Contracts 0.494.0: network.ai_training.changed@1, network.ai_training.read).
 *
 * One switch per account, on until the person turns it off (users.ai_training_opt_out, default false). Every change
 * raises users.ai_training_revision by one and queues network.ai_training.changed into network_event_outbox in the same
 * transaction; setting the switch to the side it has changes nothing and queues nothing. Turning it off always goes.
 * Turning it on again names the revision the page saw, so a late or repeated "on" after a newer change is refused.
 *
 * Off means: the person's own /@name page (and any Markdown copy of it, and its JSON reads) sends
 * X-Robots-Tag noai, noimageai, robots meta noai, noimageai and Content-Signal ai-train=no. It never claims to undo a
 * copy somebody already made. It is separate from the consent purposes (network.consent@1 ai.train stays opt-in).
 * /@name passes the answer to openvibe-shared as `train` (trainFor); a page whose person said yes has a Markdown copy.
 *
 *   GET  /api/v1/me/ai-training         { subject, use_for_training, revision }
 *   PUT  /api/v1/me/ai-training         { use_for_training, expect_subject?, if_revision? } → the same
 *   POST /internal/ai-training/check    network.ai-training-check-request@1 → -result@1 (network.ai_training.read)
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { ids, validate, http } = require('openvibe-contracts');
const seo = require('openvibe-shared/seo');
const agentLayer = require('openvibe-shared/agent-layer');
const eventRelay = require('../developer/event-relay');

const EVENT_TYPE = 'network.ai_training.changed';
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
// The no-training words are Shared's (openvibe-shared 4.505.0), so a page, its headers and its Markdown copy say the same.
const NO_AI = seo.noAi('');
const { NO_TRAIN_SIGNAL } = agentLayer;
// A merge chain longer than this is not followed (a cycle would be a bug): that person is left unanswered.
const MAX_HOPS = 8;

class AiTrainingError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}

function buildEnvelope({ subject, revision, use, at }) {
    const ms = Date.parse(at) || Date.now();
    const env = {
        event_id: ids.newId('event', ms), event_type: EVENT_TYPE, version: 1, source: 'network',
        actor: { type: 'user', id: subject }, timestamp: new Date(ms).toISOString(), visibility: 'internal',
        subject: { type: 'user', id: subject, revision },
        payload: { subject_id: subject, revision, use_for_training: use },
    };
    const v = validate('events.event-envelope@1', env);
    const pv = validate(`${EVENT_TYPE}@1`, env.payload);
    if (!v.valid || !pv.valid) throw new Error(`ai-training: bad event: ${JSON.stringify((v.errors || []).concat(pv.errors || [])).slice(0, 300)}`);
    return env;
}

const view = (u) => ({ subject: u.subject_id, use_for_training: !u.ai_training_opt_out, revision: Number(u.ai_training_revision) || 0 });

/** The signed-in person's own account row, or an AiTrainingError (guests, merged and deleted accounts have no switch). */
async function ownRow(db, userId, { lock = false } = {}) {
    const u = await db.prepare(`SELECT id, subject_id, is_anon, deleted_at, merged_into, ai_training_opt_out, ai_training_revision
        FROM users WHERE id = ?${lock ? ' FOR UPDATE' : ''}`).get(userId);
    if (!u || Number(u.is_anon) || !SUBJECT_RE.test(String(u.subject_id || ''))) throw new AiTrainingError(403, 'ai_training.guest', 'sign in with an account to choose this');
    if (u.deleted_at || u.merged_into) throw new AiTrainingError(410, 'ai_training.gone', 'this account is closed');
    return u;
}

/** Set the switch, in one transaction with its event. → { changed, subject, use_for_training, revision } */
async function setChoice(db, userId, use, { expectSubject, ifRevision } = {}) {
    if (typeof use !== 'boolean') throw new AiTrainingError(400, 'ai_training.bad_value', 'use_for_training must be true or false');
    return await db.tx(async () => {
        const u = await ownRow(db, userId, { lock: true });
        // The page names the account it showed: a save that leaves after another tab switched accounts writes nothing.
        if (expectSubject !== undefined && expectSubject !== u.subject_id) throw new AiTrainingError(409, 'ai_training.account_changed', 'you switched accounts; reload the page');
        const now = view(u);
        if (now.use_for_training === use) return { changed: false, ...now };
        if (use && ifRevision !== now.revision) throw new AiTrainingError(409, 'ai_training.stale', 'this choice changed since the page loaded');
        const revision = now.revision + 1;
        await db.prepare('UPDATE users SET ai_training_opt_out = ?, ai_training_revision = ? WHERE id = ?').run(!use, revision, u.id);
        await eventRelay.writerFor(db).enqueue(buildEnvelope({ subject: u.subject_id, revision, use, at: new Date().toISOString() }));
        return { changed: true, subject: u.subject_id, use_for_training: use, revision };
    });
}

/**
 * The switch of up to 500 subjects now, as network.ai-training-check-result@1 `subjects`. Never touched or unknown:
 * on at revision 0 (the answer never says whether an account exists). Deleted: off, one above its last revision.
 * Merged away (users.merged_into, or subject_aliases): the survivor's answer. A broken chain is left out (unanswered).
 */
async function check(db, subjects) {
    const out = {};
    let pending = subjects.map((asked) => ({ asked, subject: asked }));
    for (let hop = 0; hop < MAX_HOPS && pending.length; hop += 1) {
        const bySubject = pending.filter((p) => p.subject).map((p) => p.subject);
        const byId = pending.filter((p) => !p.subject).map((p) => p.id);
        const rows = [];
        if (bySubject.length) rows.push(...await db.prepare(`SELECT id, subject_id, deleted_at, merged_into, ai_training_opt_out, ai_training_revision
            FROM users WHERE subject_id = ANY(?)`).all([...new Set(bySubject)]));
        if (byId.length) rows.push(...await db.prepare(`SELECT id, subject_id, deleted_at, merged_into, ai_training_opt_out, ai_training_revision
            FROM users WHERE id = ANY(?)`).all([...new Set(byId)]));
        const missing = [...new Set(pending.filter((p) => p.subject && !rows.some((r) => r.subject_id === p.subject)).map((p) => p.subject))];
        const aliases = missing.length ? new Map((await db.prepare('SELECT alias_id, subject_id FROM subject_aliases WHERE alias_id = ANY(?)').all(missing))
            .map((a) => [a.alias_id, a.subject_id])) : new Map();
        const next = [];
        for (const p of pending) {
            const row = p.subject ? rows.find((r) => r.subject_id === p.subject) : rows.find((r) => Number(r.id) === Number(p.id));
            if (row && row.merged_into != null) { next.push({ asked: p.asked, id: row.merged_into }); continue; }
            if (row) {
                const revision = Number(row.ai_training_revision) || 0;
                out[p.asked] = row.deleted_at ? { use_for_training: false, revision: revision + 1 } : { use_for_training: !row.ai_training_opt_out, revision };
                continue;
            }
            if (p.subject && aliases.has(p.subject)) { next.push({ asked: p.asked, subject: aliases.get(p.subject) }); continue; }
            if (p.subject) out[p.asked] = { use_for_training: true, revision: 0 };
            // A merged_into naming no row is left unanswered: the caller keeps what it knew, or treats the person as off.
        }
        pending = next;
    }
    return out;
}

/**
 * This account's use_for_training, as a page passes it to Shared (`train`): true or false, or null when it cannot be read.
 * Shared's seo.mayTrain reads anything but true as no, so an error is never "use it".
 */
async function trainFor(db, userId) {
    try {
        const row = await db.prepare('SELECT ai_training_opt_out FROM users WHERE id = ?').get(userId);
        return row ? !row.ai_training_opt_out : null;
    } catch { return null; }
}

/** Is this account's switch off? An account that cannot be read counts as off. */
async function offFor(db, userId) { return !seo.mayTrain({ train: await trainFor(db, userId) }); }

/** The no-training headers on this response: Shared's X-Robots-Tag (a bot-scoped value stays scoped) and Content-Signal. */
function noTrainingHeaders(res) {
    agentLayer.noTraining(res);
    res.setHeader('Content-Signal', NO_TRAIN_SIGNAL);
}

/** The `signal:` line of a Markdown copy's front matter, set to no training; any other body is left as it is. */
function noTrainFrontMatter(chunk) {
    const s = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : typeof chunk === 'string' ? chunk : null;
    if (s === null || !s.startsWith('---\n')) return chunk;
    const end = s.indexOf('\n---\n', 3);
    if (end < 0) return chunk;
    return s.slice(0, end).replace(/^signal: .*$/m, `signal: ${NO_TRAIN_SIGNAL}`) + s.slice(end);
}

/**
 * From here on this response says "no training": X-Robots-Tag noai, noimageai, Content-Signal ai-train=no, whatever a
 * later layer sets (the agent layer's Markdown copy sets its own Content-Signal and front matter, and an ETag that must
 * not match a copy made while the switch was on).
 */
function sendNoTraining(req, res) {
    delete req.headers['if-none-match'];
    const set = res.setHeader.bind(res);
    res.setHeader = (name, value) => {
        const n = String(name).toLowerCase();
        if (n === 'content-signal') return set(name, NO_TRAIN_SIGNAL);
        if (n === 'x-robots-tag') { set(name, value); agentLayer.noTraining({ getHeader: (h) => res.getHeader(h), setHeader: set }); return res; }
        if (n === 'etag') return set(name, String(value).replace(/"$/, '-nt"'));
        return set(name, value);
    };
    const end = res.end.bind(res);
    res.end = (chunk, ...rest) => end(/markdown/i.test(String(res.getHeader('content-type') || '')) ? noTrainFrontMatter(chunk) : chunk, ...rest);
    noTrainingHeaders(res);
}

// An MCP result about a person whose switch is off says so in its _meta (MCP: a reverse-DNS key prefix), as a page says it
// in its headers: an agent reads the result, not the HTTP response around it.
const NO_TRAIN_META = Object.freeze({ 'openvibe.network/robots': NO_AI, 'openvibe.network/content-signal': NO_TRAIN_SIGNAL });
const metaSaysNoTrain = (result) => !!(result && result._meta && result._meta['openvibe.network/content-signal'] === NO_TRAIN_SIGNAL);

// A person's own public addresses on Network: /@name (and /@name.md), and the two JSON reads of the same page.
const PERSON_PATHS = [/^\/@([^/]+?)(?:\.md)?\/?$/, /^\/api\/v1\/profiles\/([^/]+)\/?$/, /^\/api\/v1\/people\/@([^/]+)\/page\/?$/];

/** Mounted before the agent layer: a person who turned the switch off gets the no-training signals on their pages. */
function profileSignals(db) {
    const usernames = require('./usernames');
    return async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        let name = null;
        for (const re of PERSON_PATHS) { const m = re.exec(req.path); if (m) { name = m[1]; break; } }
        if (name === null) return next();
        let off = true;
        try {
            const rec = await usernames.lookup(db, decodeURIComponent(name));
            if (!rec || rec.renamed) return next();   // nobody, or a move: no page of a person is sent here
            off = await offFor(db, rec.network_id);
        } catch { off = true; }
        if (off) sendNoTraining(req, res);
        next();
    };
}

function userRouter(requireAuth) {
    const router = express.Router();
    router.use(http.middleware());
    const send = async (req, res, fn) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        try { return await fn(req.app.locals.db); } catch (err) {
            if (err instanceof AiTrainingError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            console.error('[AiTraining]', err.message);
            return http.sendProblem(res, 500, 'ai_training.failed', { detail: 'the choice could not be saved', ctx: req.ov });
        }
    };
    router.get('/', requireAuth, async (req, res) => await send(req, res, async (db) => res.json(view(await ownRow(db, req.user && req.user.id)))));
    router.put('/', requireAuth, async (req, res) => await send(req, res, async (db) => {
        const b = req.body || {};
        if (b.expect_subject !== undefined && typeof b.expect_subject !== 'string') throw new AiTrainingError(400, 'ai_training.bad_value', 'expect_subject must be a subject id');
        if (b.if_revision !== undefined && !Number.isSafeInteger(b.if_revision)) throw new AiTrainingError(400, 'ai_training.bad_value', 'if_revision must be a whole number');
        const out = await setChoice(db, req.user && req.user.id, b.use_for_training, { expectSubject: b.expect_subject, ifRevision: b.if_revision });
        if (out.changed) { const o = eventRelay.outboxFor(db); if (o) o.kick(); }
        const { changed, ...rest } = out;
        res.json({ changed, ...rest });
    }));
    return router;
}

/** POST /internal/ai-training/check (mounted behind principals.guard('network.ai_training.read')). */
function internalHandler(db) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const asked = validate('network.ai-training-check-request@1', req.body);
        if (!asked.valid) return http.sendProblem(res, 400, 'ai_training.bad_request', { detail: 'subjects must be 1 to 500 different usr_ subject ids' });
        let answer;
        try { answer = { subjects: await check(db, req.body.subjects), checked_at: new Date().toISOString() }; } catch (err) {
            console.error('[AiTraining] check:', err.message);
            return http.sendProblem(res, 503, 'ai_training.unavailable', { detail: 'the switch could not be read; keep what you knew' });
        }
        if (!validate('network.ai-training-check-result@1', answer).valid) return http.sendProblem(res, 503, 'ai_training.unavailable', { detail: 'the switch could not be read; keep what you knew' });
        res.json(answer);
    };
}

module.exports = { EVENT_TYPE, NO_AI, NO_TRAIN_SIGNAL, AiTrainingError, buildEnvelope, setChoice, check, trainFor, offFor, profileSignals, noTrainingHeaders, sendNoTraining, noTrainFrontMatter, userRouter, internalHandler, NO_TRAIN_META, metaSaysNoTrain };
