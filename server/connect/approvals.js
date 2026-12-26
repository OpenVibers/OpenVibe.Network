'use strict';
/**
 * The ask first (Compute plan E7): a send, a delete and a pay action always wait for the person.
 *
 * The request is written down, the caller waits, and the person decides on the Apps page (and in the
 * account hub). Nothing happens before the answer: the action runs only after an approval, and a
 * denial or a timeout is a refusal, not a partial run.
 *
 * A standing rule changes that for one recipe: when the person says that one app and action does not
 * have to ask again, it does not ask again. The rule is per app and per action, never per person
 * across apps.
 *
 * The summary is what the person reads: the app, the action and what it touches. The input itself is
 * not in the summary; only its digest is kept, so the same input can be recognised later.
 *
 * A resumed request (with `resume`, off unless CONNECT_APPROVAL_RESUME=1): the same person, caller, app,
 * action and input digest asked again while the first ask is still fresh gets the first ask back instead
 * of a second one: still pending, the line the person already sees; approved and not yet used, that
 * approval; denied, that no. Fresh means before the row's own expiry and created within the current TTL,
 * so a shorter policy shortens an older row and nothing ever extends one. An approval runs one action:
 * the wait that sees it approved spends it (`used_at`), and a spent one is never resumed. A release before
 * this one never wrote `used_at`, so an approval decided before this process started may already have run
 * there (a rollback, then forward again): only one decided since this process started is resumed.
 */
const crypto = require('crypto');
const { newId } = require('./ids');
const { NOT_ERASED } = require('./callers');

const STATES = ['pending', 'approved', 'denied', 'expired'];
const DEFAULT_TTL_MS = 15 * 60 * 1000;
const DEFAULT_WAIT_MS = 120000;
const DEFAULT_POLL_MS = 500;

class ApprovalError extends Error {
    constructor(status, code, detail) { super(detail || code); this.status = status; this.code = code; this.detail = detail || code; }
}
const fail = (status, code, detail) => { throw new ApprovalError(status, code, detail); };

const nowIso = () => new Date().toISOString();
// This process's start: approvals decided after it are spent only by this process's own wait.
const STARTED_AT = nowIso();
const digestOf = (input) => crypto.createHash('sha256').update(JSON.stringify(input ?? null)).digest('hex');

function view(row) {
    if (!row) return null;
    return {
        id: row.id, app: row.app, action: row.action, summary: row.summary, state: row.state,
        created_at: row.created_at, expires_at: row.expires_at, decided_at: row.decided_at || null,
        used_at: row.used_at || null, caller_id: row.caller_id,
    };
}

/** The person's standing rules, as a map of app.action. */
async function rulesOf(db, subject) {
    const rows = await db.prepare('SELECT app, action FROM connect_rules WHERE subject = ?').all(subject);
    return new Set(rows.map((r) => `${r.app}.${r.action}`));
}

/** Let one recipe ask no more. */
async function setRule(db, subject, app, action, on = true) {
    if (!on) {
        await db.prepare('DELETE FROM connect_rules WHERE subject = ? AND app = ? AND action = ?').run(subject, app, action);
        return { rules: [...(await rulesOf(db, subject))] };
    }
    await db.prepare(`INSERT INTO connect_rules (subject, app, action, created_at) VALUES (?, ?, ?, ?)
                      ON CONFLICT (subject, app, action) DO NOTHING`).run(subject, app, action, nowIso());
    return { rules: [...(await rulesOf(db, subject))] };
}

/** The approvals waiting for this person. */
async function list(db, subject, { state = null } = {}) {
    const rows = state
        ? await db.prepare('SELECT * FROM connect_approvals WHERE subject = ? AND state = ? ORDER BY created_at DESC LIMIT 100').all(subject, state)
        : await db.prepare('SELECT * FROM connect_approvals WHERE subject = ? ORDER BY created_at DESC LIMIT 100').all(subject);
    return rows.map(view);
}

/** The earlier, still fresh ask for this same request, or null. */
async function resumable(db, { subject, callerId, app, action, digest, at, ttlMs }) {
    const since = new Date(Date.parse(at) - ttlMs).toISOString();
    return await db.prepare(`SELECT * FROM connect_approvals
            WHERE subject = ? AND caller_id = ? AND app = ? AND action = ? AND input_digest = ? AND expires_at > ? AND created_at > ?
              AND (state IN ('pending', 'denied') OR (state = 'approved' AND used_at IS NULL AND decided_at >= ?))
            ORDER BY created_at DESC, id DESC LIMIT 1`)
        .get(subject, callerId, app, action, digest, at, since, STARTED_AT) || null;
}

/** Write the request down and let the caller wait; with `resume`, a fresh earlier ask for the same input comes back. */
async function request(db, { subject, callerId, app, action, summary, input, ttlMs = DEFAULT_TTL_MS, resume = false }) {
    const digest = digestOf(input);
    if (!resume) return insertAsk(db, { subject, callerId, app, action, summary, digest, at: nowIso(), ttlMs });
    // Two identical asks at once would both find nothing and both write a line: the look and the write for one
    // request (person, caller, app, action, input) run one at a time, so the second finds the first.
    return db.tx(async () => {
        await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(['connect.approval', subject, callerId, app, action, digest].join('|'));
        // An erased account resumes nothing, as it asks nothing (insertAsk): a call still running when the erasure
        // committed is refused, not handed an approval that was left behind.
        if (!await db.prepare(`SELECT 1 AS open WHERE ${NOT_ERASED}`).get(subject)) fail(401, 'connect.unauthenticated', 'the account behind this token is closed');
        const at = nowIso();
        const earlier = await resumable(db, { subject, callerId, app, action, digest, at, ttlMs });
        if (earlier) return { ...view(earlier), resumed: true };
        return insertAsk(db, { subject, callerId, app, action, summary, digest, at, ttlMs });
    });
}

async function insertAsk(db, { subject, callerId, app, action, summary, digest, at, ttlMs }) {
    const id = newId('cap');
    const expires = new Date(Date.parse(at) + ttlMs).toISOString();
    const r = await db.prepare(`INSERT INTO connect_approvals (id, subject, caller_id, app, action, summary, input_digest, state, created_at, expires_at)
                      SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ? WHERE ${NOT_ERASED}`)
        .run(id, subject, callerId, app, action, String(summary || `${app}.${action}`).slice(0, 500), digest, at, expires, subject);
    if (!r.changes) fail(401, 'connect.unauthenticated', 'the account behind this token is closed');
    return { ...view(await db.prepare('SELECT * FROM connect_approvals WHERE id = ?').get(id)), resumed: false };
}

/**
 * The person decides. Only a pending request can be decided, only by its owner, and only before it expires:
 * a request past its expiry is expired whether or not anyone noticed, so a late yes cannot make it run.
 */
async function decide(db, subject, id, decision) {
    if (!['approve', 'deny'].includes(decision)) fail(422, 'connect.invalid_decision', 'the decision is approve or deny');
    const row = await db.prepare('SELECT * FROM connect_approvals WHERE id = ? AND subject = ?').get(String(id), subject);
    if (!row) fail(404, 'connect.approval_not_found', 'no such request');
    const at = nowIso();
    const expired = async () => {
        await db.prepare("UPDATE connect_approvals SET state = 'expired' WHERE id = ? AND state = 'pending'").run(row.id);
        fail(409, 'connect.approval_expired', 'that request expired before it was decided');
    };
    if (row.state === 'expired' || (row.state === 'pending' && row.expires_at <= at)) await expired();
    if (row.state !== 'pending') fail(409, 'connect.approval_decided', 'that request was already decided');
    const state = decision === 'approve' ? 'approved' : 'denied';
    // The expiry is checked again in the write itself, so a yes that lands just after it cannot slip in.
    const r = await db.prepare(`UPDATE connect_approvals SET state = ?, decided_at = ? WHERE id = ? AND state = 'pending' AND expires_at > ?`)
        .run(state, at, row.id, at);
    if (!r.changes) {
        const after = await db.prepare('SELECT state FROM connect_approvals WHERE id = ?').get(row.id);
        if (after && after.state === 'pending') await expired();
        fail(409, 'connect.approval_decided', 'that request was already decided');
    }
    return view(await db.prepare('SELECT * FROM connect_approvals WHERE id = ?').get(row.id));
}

/**
 * Wait for the answer. → { state: 'approved' | 'denied' | 'expired' | 'pending' | 'used' }
 * A request past its expiry is expired, whether or not anyone noticed. An approval is spent by the wait
 * that sees it: one approval, one action; a second waiter on the same row gets 'used', not a second run.
 * Only an approval spent before the expiry runs: a yes written after it (an older release's decide never
 * looked) or a wait that comes after it is expired, not approved.
 */
async function wait(db, id, { timeoutMs = DEFAULT_WAIT_MS, pollMs = DEFAULT_POLL_MS, now = () => Date.now() } = {}) {
    const start = now();
    for (;;) {
        const row = await db.prepare('SELECT * FROM connect_approvals WHERE id = ?').get(String(id));
        if (!row) return { state: 'expired' };
        if (row.state === 'approved') {
            const at = nowIso();
            if (row.used_at) return { state: 'used' };
            if (row.expires_at <= at) return { state: 'expired' };
            const r = await db.prepare("UPDATE connect_approvals SET used_at = ? WHERE id = ? AND state = 'approved' AND used_at IS NULL AND expires_at > ?")
                .run(at, row.id, at);
            if (r.changes) return { state: 'approved' };
            const after = await db.prepare('SELECT used_at FROM connect_approvals WHERE id = ?').get(row.id);
            return { state: after && after.used_at ? 'used' : 'expired' };
        }
        if (row.state !== 'pending') return { state: row.state };
        if (row.expires_at <= nowIso()) {
            await db.prepare("UPDATE connect_approvals SET state = 'expired' WHERE id = ? AND state = 'pending'").run(row.id);
            return { state: 'expired' };
        }
        if (now() - start >= timeoutMs) return { state: 'pending' };
        await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
}

/** The summary the person reads: what the action would do. */
function summaryOf(app, action, input) {
    const parts = [app.name || app.key, action.title || action.name];
    if (input && typeof input === 'object') {
        const shown = Object.entries(input)
            .filter(([, v]) => typeof v !== 'object' || v === null)
            .slice(0, 4)
            .map(([k, v]) => `${k}: ${String(v).slice(0, 120)}`);
        if (shown.length) parts.push(shown.join(', '));
    }
    return parts.join(' — ');
}

module.exports = { request, decide, wait, list, setRule, rulesOf, summaryOf, view, ApprovalError, STATES, DEFAULT_TTL_MS, DEFAULT_WAIT_MS };
