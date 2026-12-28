'use strict';
/**
 * The Action Center (plan 2026-10-28 §3.10, capability network.actions.read): one list of a person's agent work, read
 * by the ✦ beside the bell on every OpenVibe site with the person's Network token.
 *
 *   GET  /api/v1/me/actions                          network.me-actions-result@1
 *   POST /api/v1/me/actions/:service/:id/:action     approve | decline | cancel → { item } (common.action-item@1), or a problem
 *
 * Sources, asked in parallel for the person's subject:
 *   network  their pending confirmations (server/developer/confirmations.js): waiting, approve or decline here;
 *   actor    GET <actor>/api/v1/actions?subject=   (actor.actions.read)   agent tasks, approvals, scheduled agents;
 *   codes    GET <codes>/api/v1/actions?subject=   (codes.actions.read)   coding tasks;
 *   ai       GET <ai>/api/v1/actions?subject=      (ai.actions.read)      AI runs on their behalf;
 *   domains  GET <domains>/api/v1/actions?subject= (domains.actions.read) DNS change proposals, approved or declined here.
 * Each remote source is a typed declaration (server/actions/sources.js): its service, the capability and the GET route,
 * checked against openvibe-contracts; OV_ACTIONS_SOURCES adds more without a change here.
 * Network signs its own short tokens for each (server/identity/self-token.js). Each source has ACTIONS_TIMEOUT_MS; a
 * slow, failing or not-yet-deployed one is left out and named in `sources` (partial: true), never failing the answer.
 * Every item is validated against common.action-item@1; one that is not valid is dropped, never shown half-formed.
 * No call here follows a redirect: the person's subject goes only to the configured base, and only that service's
 * answer is shown or taken as a decision (a redirect is the source unavailable, or the action failing).
 * The merged answer is kept CACHE_MS per person, and dropped when they act.
 */
const express = require('express');
const { validate, http } = require('openvibe-contracts');
const confirmations = require('../developer/confirmations');
const store = require('../developer/store');
const actionSources = require('./sources');

const BUCKETS = ['running', 'waiting', 'scheduled', 'done', 'failed'];
// Who can approve or decline from the Action Center, and how: the capability Network signs for, and the route.
const DECIDE = {
    actor: { cap: 'actor.approval.decide', path: (id) => `/api/v1/approvals/${encodeURIComponent(id)}/decide`, name: 'OpenVibe.Actor', what: 'approval' },
    domains: { cap: 'domains.proposal.decide', path: (id) => `/api/v1/proposals/${encodeURIComponent(id)}/decide`, name: 'OpenVibe.Domains', what: 'proposal' },
};
// Who can cancel from the Action Center, and how: the capability Network signs for, and the route. The Dock's
// Cancel button was dead before this: the item offered it (common.action-item@1) and the rail refused it.
const CANCEL = {
    actor: { cap: 'actor.task.create', path: (id) => '/api/v1/tasks/' + encodeURIComponent(id) + '/cancel', name: 'OpenVibe.Actor', what: 'task' },
};
const RETRY = {
    actor: { cap: 'actor.task.create', path: (id) => '/api/v1/tasks/' + encodeURIComponent(id) + '/retry', name: 'OpenVibe.Actor' },
    ai: { cap: 'ai.run.create', path: (id) => '/api/v1/runs/' + encodeURIComponent(id) + '/retry', name: 'OpenVibe.AI' },
};
const ACTIONS_TIMEOUT_MS = 2500;
const CACHE_MS = 10_000;
const CACHE_MAX = 500;
const PER_BUCKET = 50;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;

const clip = (s, n) => { const t = String(s == null ? '' : s).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const ERROR_MAP = require('openvibe-contracts/manifests/ai-run-error-codes.v1.json').codes;
const { visibleBuckets, onContract } = require('./visible');
function safeItem(it) {
    const detail = String(it.error || it.summary || '');
    const code = it.run_error && it.run_error.code || (detail.includes('no provider on this route') ? 'route.unavailable'
        : detail.includes('AI is resting') ? 'ai.resting' : it.service === 'actor' ? 'task.failed' : 'unknown');
    const { words, next, action } = ERROR_MAP[code] || ERROR_MAP.unknown;
    const run_error = it.bucket === 'failed' ? { code, words, next, action } : null;
    return { ...it, error: run_error ? words : it.error, summary: run_error ? words : it.summary, run_error,
        skill: it.skill || null, subject: it.subject || null, model: it.model || null, maker: it.maker || null,
        duration_ms: it.duration_ms == null ? null : it.duration_ms, step: it.step || null };
}

/** A pending Network confirmation as an Action Center item (waiting). */
function confirmationItem(c, agent) {
    const by = agent && (agent.name || agent.id);
    return {
        service: 'network', id: c.id, kind: 'approval',
        title: clip(c.summary || c.capability, 160) || 'An approval',
        summary: clip(by ? `${by} asks to use ${c.capability}` : `Asked to use ${c.capability}`, 400),
        bucket: 'waiting', state: c.state, agent: by ? clip(by, 80) : null, cost_usd: null, steps: null, error: null,
        created_at: new Date(c.created_at).toISOString(), updated_at: new Date(c.created_at).toISOString(), next_run_at: null,
        href: 'https://openvibe.network/my#approvals', actions: ['approve', 'decline', 'open'],
    };
}

function createActions({ db, selfToken = () => null, urls = {}, fetchImpl = (...a) => fetch(...a), now = () => Date.now(), timeoutMs = ACTIONS_TIMEOUT_MS, log = console, confirmationsImpl = confirmations,
    sources = actionSources.BUILT_IN.map((service) => actionSources.defineSource({ service })), refused = [] } = {}) {
    const cache = new Map();
    // Each act drops the person's kept answer. A read that was already asking when something was acted on may hold
    // the list as it was before: it is answered, never kept (dropped counts acts, so the read can tell).
    let dropped = 0;
    const drop = (subject) => { cache.delete(subject); dropped++; };
    let warned = 0;
    // A refused declaration is named as unavailable where the answer's schema has a name for it, and always makes the
    // answer partial: a source that was meant to be read and is not is never "nothing to show".
    const refusedNames = refused.map((r) => r.service).filter((name) => actionSources.sourceNames().includes(name));

    async function remote({ service, audience, cap, path }, subject) {
        const base = urls[service];
        const token = base ? selfToken(audience, [cap]) : null;
        if (!base || !token) return { status: 'not_connected', items: [] };
        try {
            const res = await fetchImpl(`${String(base).replace(/\/+$/, '')}${path}?subject=${encodeURIComponent(subject)}`, {
                headers: { accept: 'application/json', authorization: `Bearer ${token}` }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
            });
            // A service that has not deployed the route yet answers 404: not connected, not an outage.
            if (res.status === 404) return { status: 'not_connected', items: [] };
            if (!res.ok) return { status: 'unavailable', items: [] };
            const body = await res.json().catch(() => null);
            // A 200 that is not common.action-list-result@1's { items: [] } (a proxy's page, {}, an array) is a source that
            // did not answer, never "nothing to show".
            if (!body || typeof body !== 'object' || !Array.isArray(body.items)) return { status: 'unavailable', items: [] };
            return { status: 'ok', items: body.items.filter((it) => it && it.service === service) };
        } catch (err) {
            return { status: err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'unavailable', items: [] };
        }
    }

    async function local(actor) {
        try {
            const out = await confirmationsImpl.list(db, actor, { state: 'pending', limit: 50 });
            return { status: 'ok', items: out.confirmations.map((c) => confirmationItem(c, out.agents[c.requested_by.id])) };
        } catch (err) {
            log.warn('[Actions] confirmations:', err.message);
            return { status: 'unavailable', items: [] };
        }
    }

    /** network.me-actions-result@1 for one person (an actorOf() actor). */
    async function forPerson(actor) {
        const hit = cache.get(actor.subject);
        if (hit && now() - hit.at < CACHE_MS) return hit.doc;
        const asked = dropped;
        const results = await Promise.all([local(actor), ...sources.map((s) => remote(s, actor.subject))]);
        const answered = {};
        let buckets = Object.fromEntries(BUCKETS.map((b) => [b, []]));
        ['network', ...sources.map((s) => s.service)].forEach((svc, i) => {
            answered[svc] = results[i].status;
            for (const it of results[i].items) {
                const { run_error, skill, subject, model, maker, duration_ms, step, ...legacy } = it;
                if (!validate('common.action-item@1', legacy).valid) {
                    if (warned++ < 20) log.warn(`[Actions] ${svc} answered an item that is not common.action-item@1; dropped`);
                    continue;
                }
                buckets[it.bucket].push(safeItem(it));
            }
        });
        const dismissed = await db.prepare('SELECT cleared_through FROM action_failure_dismissals WHERE subject = ?').get(actor.subject);
        buckets = visibleBuckets(buckets, { now: now(), clearedThrough: Number(dismissed && dismissed.cleared_through) || 0 });
        for (const b of BUCKETS) {
            buckets[b].sort((x, y) => (b === 'scheduled' ? String(x.next_run_at || '').localeCompare(String(y.next_run_at || '')) : String(y.updated_at).localeCompare(String(x.updated_at))));
            buckets[b] = buckets[b].slice(0, PER_BUCKET).map((it) => onContract(it));
        }
        for (const name of refusedNames) answered[name] = 'unavailable';
        const doc = {
            buckets, counts: Object.fromEntries(BUCKETS.map((b) => [b, buckets[b].length])), sources: answered,
            partial: refused.length > 0 || Object.values(answered).some((s) => s === 'timeout' || s === 'unavailable'), generated_at: new Date(now()).toISOString(),
        };
        if (asked === dropped) cache.set(actor.subject, { at: now(), doc });
        if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
        return doc;
    }

    /** Approve, decline or cancel one item through its authority. → common.action-item@1 */
    async function act(actor, service, id, action, ctx) {
        if (!ID_RE.test(String(id))) throw Object.assign(new Error('no such item'), { status: 404, code: 'actions.not_found' });
        if (action !== 'approve' && action !== 'decline' && action !== 'cancel' && action !== 'retry') throw Object.assign(new Error('this item cannot do that here: open it instead'), { status: 422, code: 'actions.unsupported' });
        if (action === 'cancel') return await cancel(actor, service, id, ctx);
        if (action === 'retry') return await retryOnce(actor, service, id);
        drop(actor.subject);
        try { return await decide(actor, service, id, action, ctx); } finally { drop(actor.subject); }
    }

    async function decide(actor, service, id, action, ctx) {
        if (service === 'network') {
            const out = await confirmationsImpl.decide(db, actor, id, action === 'approve' ? 'approve' : 'deny', {}, { ctx });
            return { ...confirmationItem(out.confirmation, null), bucket: 'done', actions: ['open'], updated_at: new Date(now()).toISOString() };
        }
        const d = DECIDE[service];
        if (!d) throw Object.assign(new Error('this item cannot do that here: open it instead'), { status: 422, code: 'actions.unsupported' });
        const token = urls[service] ? selfToken(`openvibe.${service}`, [d.cap]) : null;
        if (!token) throw Object.assign(new Error(`${d.name} is not connected`), { status: 503, code: 'actions.not_connected' });
        const res = await fetchImpl(`${String(urls[service]).replace(/\/+$/, '')}${d.path(id)}`, {
            method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-ov-subject': actor.subject },
            body: JSON.stringify({ decision: action }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs * 2),
        });
        const body = await res.json().catch(() => ({}));
        if (res.status === 404) throw Object.assign(new Error(`no such ${d.what}`), { status: 404, code: 'actions.not_found' });
        if (res.status === 409) throw Object.assign(new Error((body && body.detail) || `this ${d.what} was decided already`), { status: 409, code: 'actions.decided' });
        if (!res.ok) throw Object.assign(new Error((body && (body.detail || body.title)) || `${d.name} answered ${res.status}`), { status: 502, code: 'actions.upstream' });
        return body;
    }

    /**
     * Cancel one running item through its authority. The item leaves the running bucket and the person gets the
     * item as it is now, so the Dock can redraw it without a second read.
     */
    async function cancel(actor, service, id, ctx) {
        const c = CANCEL[service];
        if (!c) throw Object.assign(new Error('this item cannot do that here: open it instead'), { status: 422, code: 'actions.unsupported' });
        const token = urls[service] ? selfToken('openvibe.' + service, [c.cap]) : null;
        if (!token) throw Object.assign(new Error(c.name + ' is not connected'), { status: 503, code: 'actions.not_connected' });
        let res;
        try {
            res = await fetchImpl(String(urls[service]).replace(/\/+$/, '') + c.path(id), {
                method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-ov-subject': actor.subject },
                body: JSON.stringify({}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs * 2),
            });
        } finally {
            // Once asked, the task may have stopped (an answer too late to read included): the kept list is not read again.
            drop(actor.subject);
        }
        const body = await res.json().catch(() => ({}));
        if (res.status === 404) throw Object.assign(new Error('no such ' + c.what), { status: 404, code: 'actions.not_found' });
        if (!res.ok && res.status !== 202) throw Object.assign(new Error((body && (body.detail || body.title)) || (c.name + ' answered ' + res.status)), { status: 502, code: 'actions.upstream' });
        const doc = await forPerson(actor);
        const item = Object.values(doc.buckets || {}).flat().find((it) => it.service === service && it.id === id);
        return item || {
            service, id, kind: 'agent_task', title: '', summary: null, bucket: 'failed', state: 'cancelled',
            agent: null, cost_usd: null, steps: null, error: null,
            created_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString(),
            next_run_at: null, href: null, actions: ['open'],
        };
    }

    async function clearFailures(actor) {
        await db.prepare(`INSERT INTO action_failure_dismissals (subject, cleared_through) VALUES (?, ?)
            ON CONFLICT (subject) DO UPDATE SET cleared_through = GREATEST(action_failure_dismissals.cleared_through, excluded.cleared_through)`)
            .run(actor.subject, now());
        drop(actor.subject);
        return await forPerson(actor);
    }

    // A retry starts one run however often it is tapped: taps in this process share the answer, and a row claimed before the
    // other service is asked keeps a second process away. No transaction stays open while it is asked. A claim whose
    // process went away frees itself after CLAIM_MS; a failed retry gives its claim back, so it can be tapped again.
    const CLAIM_MS = 60_000, RECEIPT_MS = 30 * 24 * 3600_000;
    const retrying = new Map();
    function retryOnce(actor, service, id) {
        const key = `${actor.subject}\n${service}\n${id}`;
        if (!retrying.has(key)) retrying.set(key, claimedRetry(actor, service, id).finally(() => retrying.delete(key)));
        return retrying.get(key);
    }
    async function claimedRetry(actor, service, id) {
        const who = [actor.subject, service, id], at = now();
        await db.prepare('DELETE FROM action_retry_results WHERE subject = ? AND (created_at < ? OR (result IS NULL AND created_at < ?))').run(actor.subject, at - RECEIPT_MS, at - CLAIM_MS);
        const claimed = await db.prepare('INSERT INTO action_retry_results (subject, service, item_id, result, created_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT (subject, service, item_id) DO NOTHING').run(...who, at);
        if (!claimed.changes) {
            const saved = await db.prepare('SELECT result FROM action_retry_results WHERE subject = ? AND service = ? AND item_id = ?').get(...who);
            if (saved && saved.result) return JSON.parse(saved.result);
            throw Object.assign(new Error('This run is starting again already.'), { status: 409, code: 'actions.retry_running' });
        }
        let result;
        try { result = await retry(actor, service, id); } catch (err) {
            await db.prepare('DELETE FROM action_retry_results WHERE subject = ? AND service = ? AND item_id = ? AND result IS NULL AND created_at = ?').run(...who, at);
            throw err;
        }
        await db.prepare('UPDATE action_retry_results SET result = ? WHERE subject = ? AND service = ? AND item_id = ? AND created_at = ?').run(JSON.stringify(result), ...who, at);
        return result;
    }

    async function retry(actor, service, id) {
        const route = RETRY[service];
        if (!route) throw Object.assign(new Error('this run cannot retry here'), { status: 422, code: 'actions.unsupported' });
        const token = urls[service] ? selfToken('openvibe.' + service, [route.cap]) : null;
        if (!token) throw Object.assign(new Error(route.name + ' is not connected'), { status: 503, code: 'actions.not_connected' });
        const res = await fetchImpl(String(urls[service]).replace(/\/+$/, '') + route.path(id), {
            method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', authorization: 'Bearer ' + token, 'x-ov-subject': actor.subject },
            body: '{}', redirect: 'error', signal: AbortSignal.timeout(timeoutMs * 4),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(body.detail || 'This run could not restart.'), { status: res.status, code: body.code || 'actions.retry_failed' });
        drop(actor.subject);
        return body;
    }

    /**
     * The skills the Dock offers in one tap ("Things agents can do for you"): Actor's public catalogue, read here because
     * every site's connect-src reaches openvibe.network and refuses openvibe.actor. Only passed, active listings, only
     * the fields the Dock draws; kept five minutes; Actor not answering is an empty list.
     */
    let skillsKept = null; let skillsAt = 0;
    async function skillCatalogue() {
        if (skillsKept && now() - skillsAt < 5 * 60_000) return skillsKept;
        if (!urls.actor) return { listings: [] };
        try {
            const res = await fetchImpl(`${String(urls.actor).replace(/\/+$/, '')}/api/v1/skills`, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
            const body = res.ok ? await res.json().catch(() => ({})) : {};
            const listings = (Array.isArray(body.listings) ? body.listings : [])
                .filter((x) => x && x.skill && ID_RE.test(String(x.id || '')) && x.scan && x.scan.state === 'passed' && x.curator && x.curator.state === 'active')
                .slice(0, 12)
                .map((x) => ({ id: String(x.id), skill: { name: String(x.skill.name || '').slice(0, 80), slug: String(x.skill.slug || '').slice(0, 80) }, scan: { state: 'passed' }, curator: { state: 'active' } }));
            skillsKept = { listings }; skillsAt = now();
        } catch { skillsKept = skillsKept || { listings: [] }; skillsAt = now(); }
        return skillsKept;
    }

    /** A one-tap catalogue skill starts on Actor as this person; Network never executes the skill itself. */
    async function runSkill(actor, id, body) {
        if (!ID_RE.test(String(id))) throw Object.assign(new Error('no such skill'), { status: 404, code: 'actions.skill_not_found' });
        const token = urls.actor ? selfToken('openvibe.actor', ['actor.skill.run']) : null;
        if (!token) throw Object.assign(new Error('Actor is not connected'), { status: 503, code: 'actions.not_connected' });
        const res = await fetchImpl(`${String(urls.actor).replace(/\/+$/, '')}/api/v1/runs`, {
            method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-ov-subject': actor.subject },
            body: JSON.stringify({ skill: id, input: body.input || {}, choice: body.choice || { mode: 'balanced' } }), redirect: 'error', signal: AbortSignal.timeout(timeoutMs * 4),
        });
        const result = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(result.detail || 'This skill could not start.'), { status: res.status, code: result.code || 'actions.skill_failed' });
        drop(actor.subject);
        return result;
    }

    return { forPerson, clearFailures, act, runSkill, skillCatalogue, _cache: cache };
}

/** The routes, behind Network's session check (cookie on openvibe.network, Bearer elsewhere), like the bell's. */
function router({ actions, requireAuth, requireDock = () => requireAuth }) {
    const r = express.Router();
    r.use(express.json({ limit: '4kb' }));
    r.use((req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
    r.get('/', requireDock('activity'), async (req, res) => {
        try {
            const actor = await store.actorOf(req.app.locals.db, req.user);
            res.json(await actions.forPerson(actor));
        } catch (err) {
            if (err && err.status) return http.sendProblem(res, err.status, err.code || 'actions.error', { detail: err.message });
            console.error('[Actions] list:', err);
            http.sendProblem(res, 500, 'actions.error', { detail: 'could not read your actions' });
        }
    });
    r.get('/skills', requireAuth, async (req, res) => { res.json(await actions.skillCatalogue()); });
    r.post('/skills/:id/run', requireAuth, async (req, res) => {
        try {
            const actor = await store.actorOf(req.app.locals.db, req.user);
            const result = await actions.runSkill(actor, req.params.id, req.body || {});
            return res.status(201).json(result);
        } catch (err) { return http.sendProblem(res, err.status || 502, err.code || 'actions.skill_failed', { detail: err.message }); }
    });
    r.post('/clear', requireAuth, async (req, res) => {
        try {
            const actor = await store.actorOf(req.app.locals.db, req.user);
            res.json(await actions.clearFailures(actor));
        } catch (err) { http.sendProblem(res, 500, 'actions.error', { detail: 'Could not clear your failed work.' }); }
    });
    r.post('/:service/:id/:action', requireAuth, async (req, res) => {
        try {
            const actor = await store.actorOf(req.app.locals.db, req.user);
            res.json({ item: await actions.act(actor, String(req.params.service), String(req.params.id), String(req.params.action), req.ov) });
        } catch (err) {
            if (err && err.status) return http.sendProblem(res, err.status, err.code || 'actions.error', { detail: err.message });
            console.error('[Actions] act:', err);
            http.sendProblem(res, 500, 'actions.error', { detail: 'could not do that' });
        }
    });
    return r;
}

module.exports = { createActions, router, confirmationItem, BUCKETS, ACTIONS_TIMEOUT_MS, CACHE_MS, CANCEL };
