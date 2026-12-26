'use strict';
/**
 * OpenVibe Terms: publishing-time discovery and the weekly unknown-term review (plan-link-graph-1218, piece 4).
 *
 * A verified publishing service posts a public page's title and text to POST /api/v1/terms/discover with its
 * service token (the service owns the page's host), explicit public-publication facts (`published: true`,
 * `visibility: 'public'`) and the publisher's current canonical `revision` (plus optional matching `canonical_url`).
 * Nothing is sent to AI until those checks pass and the canonical publication/revision is claimed; one revision's
 * ledger row binds its content hash, so a different body under the same revision is refused and an older revision
 * after a newer one is refused as stale. The current public revision is re-checked immediately before dispatch and
 * again inside the promotion transaction, so a superseded in-flight revision records and promotes nothing. OpenVibe.AI's
 * small `network.term_discovery` workflow lists notable outside concepts, with a deterministic idempotency key per
 * publication attempt, minimized retained input and a private data policy; queued/running 202 runs are polled, a
 * timed-out or poll-failed run is cancelled rather than left behind, and a failed/cancelled no-retention replay is
 * recovered with fresh publisher input (idempotently and bounded per revision).
 * A candidate must occur in the source text and must not be a known registry label/alias, an OpenVibe term, a
 * person/author/account name, or a private identifier (email, IP, URL/domain, token, handle, path, id/hash). A
 * concept seen on two different published pages is requested through the existing term request store
 * (`terms.request`); an author confirmation is the existing signed-in POST /api/v1/terms/request. The weekly review
 * returns the pending unknowns, most-mentioned first, excludes concepts that meanwhile entered the registry, and
 * keeps the day's report for staff review at GET /api/v1/terms/unknowns.
 *
 * The private-identifier, OpenVibe and concept-name checks read the candidate in the same Unicode form source grounding
 * reads (NFKC, format characters dropped), so a full-width email, IP or domain is refused like its ASCII spelling, and
 * the stored name is that canonical form. The same call with `published: false`, a non-public `visibility` or
 * `deleted: true` (revision optional; an older one than the accepted head is stale) withdraws the page: its sightings
 * are removed, an automatic request no longer seen on two public pages takes back its ask (an open request nobody else
 * asked for leaves GET /api/v1/terms/requests), and a late call for that revision or an older one is refused until the
 * publisher sends a newer public revision. Its backlinks (term_mentions) go too, and its withdrawn head refuses a late
 * mention report for it, so a page discovery never saw gets a withdrawn head as well. A newer public revision removes
 * the backlinks reported from older ones, and a mention report older than the public head is refused, so a delayed
 * report from a withdrawn revision cannot bring back a title the publisher has since changed. Writes lock the head,
 * then the publication row, then sightings in name order.
 * A revision's digit runs lose their leading zeros ('07' is '7'), so a respelled retry is the same revision. Every AI
 * submission is reserved under the head lock only while the attempt owns its row and its revision is the public head;
 * each poll and recovery re-checks that, and an attempt a newer one took over never cancels their shared keyed run.
 */
const crypto = require('crypto');
const express = require('express');
const { serviceAuth } = require('openvibe-contracts');
// One safety form and private-identifier rule for discovery and the direct POST /api/v1/terms/request.
const { conceptName, safetyForm, isPrivateIdentifier } = require('./index');

const MAX_TITLE = 300;
const MAX_TEXT = 20000;
const MAX_CONCEPTS = 12;
const LEASE_MS = 5 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 4;
const MAX_EXTRACT_RETRIES = 3;
const MAX_AI_SUBMISSIONS = 4;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TERMINAL_RUN = new Set(['succeeded', 'cached', 'failed', 'cancelled', 'canceled']);

const normalizeText = (s) => String(s == null ? '' : s).normalize('NFKC').toLowerCase().replace(/[\u2010-\u2015\u2212]/g, '-');
const key = (s) => normalizeText(s).replace(/\s+/g, ' ').trim();
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, n);
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

/**
 * A publisher's canonical revision token: string or non-negative integer, bounded, no spaces/control chars. Digit runs
 * lose their leading zeros, so two spellings compareRevisions calls equal ('01' and '1', 'v1.02' and 'v1.2') are one
 * revision everywhere: the head, the ledger row, the extraction key. A respelled retry is a duplicate, never a new
 * revision that withdraws the page's sightings.
 */
function normalizeRevision(value) {
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value) || value < 0) return null;
        return String(value);
    }
    if (typeof value !== 'string') return null;
    const rev = value.trim();
    return REVISION_RE.test(rev) ? rev.replace(/\d+/g, (run) => run.replace(/^0+(?=\d)/, '')) : null;
}

function isOpenVibeTerm(name) {
    return /openvibe/i.test(String(name || '')) || /openvibe/i.test(safetyForm(name));
}

/** Collapse whitespace and Unicode forms for source grounding and comparisons. */
const normText = (s) => normalizeText(s).replace(/\s+/g, ' ').trim();
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A phrase actually present in the source title/text (Unicode-aware whole-word boundaries, case/spacing/NFKC insensitive). */
function containsPhrase(source, phrase) {
    const hay = normText(source), needle = normText(phrase);
    if (!needle || !hay) return false;
    return new RegExp(`(?<![\\p{L}\\p{N}\\p{M}])${escapeRegExp(needle)}(?![\\p{L}\\p{N}\\p{M}])`, 'u').test(hay);
}

/** A published page on one of the listed open sites, with its canonical publication key and URL. */
function locatePage(rawUrl, sites) {
    // Reject ambiguous or oversized URLs instead of normalizing different pages onto one truncated publication key.
    if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length > 2048 || rawUrl !== rawUrl.trim() || /[\u0000-\u001f\u007f\\\s]/.test(rawUrl)) return null;
    let u;
    try { u = new URL(rawUrl); } catch { return null; }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    if (u.pathname.includes('//') || /%(?:2f|5c|2e)/i.test(u.pathname)) return null;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host) return null;
    const list = typeof sites === 'function' ? sites() : (Array.isArray(sites) ? sites : []);
    const site = list.find((s) => {
        if (!s || s.status !== 'open' || !s.host) return false;
        const h = String(s.host).toLowerCase().replace(/^www\./, '');
        return host === h || host.endsWith('.' + h);
    });
    if (!site) return null;
    let pathname = u.pathname.replace(/%[0-9a-f]{2}/gi, (m) => m.toLowerCase());
    if (pathname.length > 1) pathname = pathname.replace(/\/+$/, '');
    const params = [...u.searchParams.entries()]
        .filter(([k]) => !/^utm_/i.test(k) && !['fbclid', 'gclid', 'mc_cid', 'mc_eid'].includes(k.toLowerCase()))
        .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : (ak < bk ? -1 : 1)));
    const query = params.length ? '?' + params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
    const canonical = `https://${host}${pathname}${query}`;
    const publicationKey = `${String(site.id)} ${host}${pathname}${query}`;
    if (canonical.length > 2048 || publicationKey.length > 2048) return null;
    return { site: String(site.id), service: String(site.service || site.id), host, url: canonical, key: publicationKey };
}

/** Network's own service token for OpenVibe.AI's network.* workflows, cached for its five-minute life. */
function networkToken({ privateKey, issuer }) {
    let cached = null;
    return function token() {
        const t = Math.floor(Date.now() / 1000);
        if (cached && cached.exp - 60 > t) return cached.token;
        const claims = { iss: issuer, sub: 'svc:network', actor_type: 'service', aud: ['openvibe.ai'], cap: ['ai.run.create', 'ai.run.read'], ns: ['network.*'], iat: t, exp: t + 300, jti: `tok_${require('crypto').randomBytes(12).toString('hex')}` };
        cached = { token: serviceAuth.signServiceToken(claims, privateKey), exp: claims.exp };
        return cached.token;
    };
}

/** The deterministic idempotency key binding one canonical publication revision and exact content to one run lineage. */
function termExtractionKey({ site, url, revision, title, text }) {
    return `term-discovery:${sha256(`${site}\n${url}\n${revision}\n${clip(title, MAX_TITLE)}\n${clip(text, MAX_TEXT)}`).slice(0, 48)}`;
}

/** Natural revision ordering: -1 older, 1 newer, 0 equal; digit runs compare numerically, other runs lexicographically. */
function compareRevisions(a, b) {
    const sa = String(a), sb = String(b);
    if (sa === sb) return 0;
    const pa = sa.match(/\d+|\D+/g) || [], pb = sb.match(/\d+|\D+/g) || [];
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i], y = pb[i];
        if (x === undefined) return -1;
        if (y === undefined) return 1;
        if (/^\d+$/.test(x) && /^\d+$/.test(y)) {
            const ax = BigInt(x), by = BigInt(y);
            if (ax !== by) return ax < by ? -1 : 1;
        } else if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

/**
 * The small-model extraction pass: creates one idempotent, privacy-restricted run per publication attempt, polls
 * queued/running work, recovers a failed/cancelled no-retention run with fresh publisher input (bounded, never after
 * the deadline), and cancels known work on a timeout or poll error. An ambiguous keyed submit is replayed as the same
 * keyed request without new budget (past the deadline only to reconcile and cancel it). With context.check (the
 * discovery ledger) every poll and recovery stops for a superseded revision or a fenced attempt.
 */
function createAiExtractor({ aiUrl = 'http://127.0.0.1:4700', privateKey = null, issuer = null, fetchImpl = globalThis.fetch, timeoutMs = 60000, token = null, pollMs = 1000, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), clock = () => Date.now() } = {}) {
    const base = String(aiUrl || '').replace(/\/+$/, '');
    if (!base || !token && !(privateKey && issuer)) throw new Error('term discovery AI is not configured');
    const bearer = token || networkToken({ privateKey, issuer });
    const conceptsOf = (run) => {
        if (!run || !['succeeded', 'cached'].includes(String(run.status)) || !run.output || !Array.isArray(run.output.concepts)) {
            throw new Error('AI term discovery returned no concept list');
        }
        return run.output.concepts;
    };
    const baseOrigin = (() => { try { return new URL(base).origin; } catch { return null; } })();
    if (!baseOrigin) throw new Error('term discovery AI URL is invalid');
    // Every AI follow-up (poll/cancel/retry) stays on the configured AI service origin and its /api/v1/runs paths.
    const absolute = (location) => {
        let u;
        try { u = new URL(String(location || ''), `${base}/`); } catch { throw new Error('AI term discovery returned an invalid run location'); }
        if (u.origin !== baseOrigin || !u.pathname.startsWith('/api/v1/runs')) throw new Error('AI term discovery run location is outside the configured AI service');
        return u.href;
    };
    const locationOf = (r, body, run) => (r && r.headers && typeof r.headers.get === 'function' && r.headers.get('location'))
        || (body && typeof body.location === 'string' ? body.location : null)
        || (run && typeof run.id === 'string' ? `/api/v1/runs/${encodeURIComponent(run.id)}` : null);
    const cancelOf = (location, run) => {
        const m = location ? /\/api\/v1\/runs\/([^/?#]+)/.exec(String(location)) : null;
        if (m && /^[A-Za-z0-9._:-]{1,128}$/.test(m[1])) return `${base}/api/v1/runs/${m[1]}/cancel`;
        if (run && typeof run.id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(run.id)) return `${base}/api/v1/runs/${encodeURIComponent(run.id)}/cancel`;
        return null;
    };
    // Direct extractor callers (tests or a worker without the discovery ledger) still get one cumulative submission
    // budget per revision content. createDiscovery passes a database-backed reserve() over the same cap.
    const localBudget = new Map();
    return async function extract({ site, url, revision, title, text } = {}, context = {}) {
        const rev = normalizeRevision(revision);
        if (!rev) throw new Error('AI term discovery requires a publication revision');
        const input = { site, url, revision: rev, title: clip(title, MAX_TITLE), text: clip(text, MAX_TEXT) };
        const idempotency_key = termExtractionKey({ ...input, site, url, revision: rev });
        const deadline = clock() + timeoutMs;
        const auth = { Accept: 'application/json', Authorization: `Bearer ${bearer()}` };
        const waitMs = Math.max(1000, timeoutMs - 5000);
        const spend = async () => {
            if (context && typeof context.reserve === 'function') { await context.reserve(); return; }
            const used = localBudget.get(idempotency_key) || 0;
            if (used >= MAX_AI_SUBMISSIONS) throw fail(409, 'terms.discovery_exhausted', 'this publication revision has reached its AI submission budget');
            localBudget.set(idempotency_key, used + 1);
        };
        const postRun = (url, body, signalMs) => fetchImpl(url, {
            method: 'POST', redirect: 'error',
            headers: body ? { ...auth, 'Content-Type': 'application/json' } : auth,
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(Math.max(1000, signalMs)),
        });
        // The attempt is re-checked before every poll and recovery: a superseded revision or a withdrawn page stops
        // (and cancels its run); an attempt a newer one took over stops without cancelling the shared keyed run.
        const guard = async () => {
            if (!context || typeof context.check !== 'function') return;
            const state = await context.check();
            if (state === 'superseded') throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
            if (state === 'fenced') throw fail(409, 'terms.stale_attempt', 'a newer attempt owns this publication revision');
        };
        const createUrl = (wait) => `${base}/api/v1/runs?wait=${wait}`;
        const createBody = {
            workflow: 'network.term_discovery',
            input,
            idempotency_key,
            // Minimize eligible providers: only offers that keep nothing and train on nothing (or own deployment).
            data_policy: 'private',
        };
        let r = null, body = null, run = null, knownLocation = null;
        // The keyed run is the one every attempt at this revision content shares (AI answers the same run for the
        // same idempotency key); a recovery run belongs to this attempt alone.
        let sharedRun = true;
        const cancelKnown = async () => {
            const rawLocation = knownLocation || (r ? locationOf(r, body, run) : null);
            const cancelUrl = cancelOf(rawLocation, run);
            if (!cancelUrl || (run && TERMINAL_RUN.has(String(run.status)))) return;
            if (sharedRun && context && typeof context.check === 'function') {
                // A newer attempt now waits on the same keyed run: leave it running for that attempt.
                try { if (await context.check() === 'fenced') return; } catch { /* unknown: cancel rather than leave it behind */ }
            }
            try { await fetchImpl(cancelUrl, { method: 'POST', redirect: 'error', headers: auth, signal: AbortSignal.timeout(5000) }); } catch { /* run may have finished */ }
        };
        const readJson = async (res) => {
            const parsed = await res.json().catch(() => null);
            return parsed && typeof parsed === 'object' ? parsed : null;
        };
        const take = async (res) => {
            r = res;
            body = await readJson(r);
            run = body && body.run && typeof body.run === 'object' ? body.run : null;
            const location = locationOf(r, body, run);
            knownLocation = location ? absolute(location) : null;
        };
        let polls = 0;
        try {
            await spend();
            let first, late = false;
            try { first = await postRun(createUrl(waitMs), createBody, timeoutMs); }
            catch (err) {
                // A network/abort failure around the keyed submit is ambiguous: AI may have accepted the run. The same
                // keyed request is idempotent in AI (the same run, never a second one), so the replay spends no budget
                // and is always made; past the deadline it only reconciles (no wait) so the accepted run is cancelled.
                late = clock() + 1000 >= deadline;
                first = await postRun(createUrl(late ? 0 : waitMs), createBody, late ? 5000 : Math.max(1000, deadline - clock())).catch(() => null);
                if (!first) throw err;
            }
            if (!first.ok) throw new Error(`AI term discovery answered ${first.status}`);
            await take(first);
            if (late && !(run && TERMINAL_RUN.has(String(run.status)))) throw new Error('AI term discovery did not finish in time');
            let recoveries = 0;
            for (;;) {
                if (run && TERMINAL_RUN.has(String(run.status))) {
                    if (!['failed', 'cancelled', 'canceled'].includes(String(run.status))) break;
                    if (recoveries >= MAX_EXTRACT_RETRIES || typeof run.id !== 'string') throw new Error('AI term discovery run failed');
                    // No recovery run after the deadline, nor for an attempt that no longer owns a public revision.
                    if (clock() + 1000 >= deadline) throw new Error('AI term discovery did not finish in time');
                    await guard();
                    recoveries++;
                    await spend();
                    sharedRun = false;
                    // A retry is a new run in AI (not idempotent): an ambiguous failure is not replayed into a second one.
                    const next = await postRun(`${base}/api/v1/runs/${encodeURIComponent(run.id)}/retry?wait=${waitMs}`, { input }, Math.max(1000, deadline - clock()));
                    if (!next.ok) throw new Error(`AI term discovery retry answered ${next.status}`);
                    await take(next);
                    continue;
                }
                if (!knownLocation) {
                    if (r.status === 202 || run) throw new Error('AI term discovery accepted a run without a location');
                    throw new Error('AI term discovery returned no run');
                }
                if (clock() >= deadline) throw new Error('AI term discovery did not finish in time');
                const wait = Math.min(pollMs * (2 ** Math.min(polls, 3)), 5000);
                polls++;
                await sleep(Math.min(wait, Math.max(0, deadline - clock())));
                if (clock() >= deadline) throw new Error('AI term discovery did not finish in time');
                await guard();
                const remain = Math.max(1000, deadline - clock());
                r = await fetchImpl(knownLocation, { method: 'GET', redirect: 'error', headers: auth, signal: AbortSignal.timeout(Math.min(10000, remain)) });
                if (!r.ok) throw new Error(`AI term discovery poll answered ${r.status}`);
                body = await readJson(r);
                if (body && body.run && typeof body.run === 'object') run = body.run;
            }
            return conceptsOf(run);
        } catch (err) {
            await cancelKnown();
            throw err;
        }
    };
}

function createDiscovery({ db, terms, sites, extract = null, aiUrl, privateKey, issuer, fetchImpl, now = () => Date.now(), log = console } = {}) {
    if (!db) throw new Error('createDiscovery needs db');
    if (!terms || typeof terms.get !== 'function' || typeof terms.request !== 'function' || typeof terms.retract !== 'function') throw new Error('createDiscovery needs the terms service');
    const runExtract = typeof extract === 'function' ? extract
        : (aiUrl && ((privateKey && issuer) || fetchImpl) ? createAiExtractor({ aiUrl, privateKey, issuer, fetchImpl }) : null);

    function knownKeys() {
        const out = new Set();
        for (const t of terms.get().terms || []) {
            for (const name of [t.label, ...(t.aliases || [])]) {
                const k = key(name);
                if (k) out.add(k);
            }
        }
        return out;
    }

    function authorKeys(author) {
        const list = Array.isArray(author) ? author : [author];
        const out = new Set();
        for (const raw of list) {
            const a = raw && typeof raw === 'object' ? raw : (typeof raw === 'string' ? { name: raw } : {});
            for (const field of ['name', 'displayName', 'display_name', 'username', 'handle', 'email', 'id', 'subject_id']) {
                const v = key(a[field]);
                if (!v) continue;
                out.add(v);
                if (field !== 'email' && field !== 'id' && field !== 'subject_id') {
                    for (const part of v.split(' ')) if (part.length >= 3) out.add(part);
                }
            }
        }
        return out;
    }

    async function isKnownPerson(k) {
        // Fail closed: a failed identity lookup throws (and the caller records nothing) instead of treating unknown as safe.
        const row = await db.prepare('SELECT 1 AS x FROM users WHERE lower(username) = ? OR lower(display_name) = ? LIMIT 1').get(k, k);
        if (row) return true;
        const parts = [...new Set(k.split(' ').filter((p) => p.length >= 3))];
        if (parts.length > 1) {
            const marks = parts.map(() => '?').join(',');
            const hit = await db.prepare(`SELECT 1 AS x FROM users WHERE lower(username) IN (${marks}) OR lower(display_name) IN (${marks}) LIMIT 1`).get(...parts, ...parts);
            if (hit) return true;
        }
        return false;
    }

    /** The model's answer reduced to source-grounded, valid, unknown, non-person, non-private, non-OpenVibe concept names, once each. */
    async function candidatesOf(raw, known, { source, authors }) {
        const seen = new Set();
        const out = [];
        for (const item of Array.isArray(raw) ? raw : []) {
            if (typeof item !== 'string') continue;
            // Every check below (and the stored name) reads the normalised form source grounding reads.
            const name = conceptName(safetyForm(item));
            if (!name) continue;
            const k = key(name);
            if (!k || seen.has(k) || known.has(k) || authors.has(k)) continue;
            if (isOpenVibeTerm(item) || isPrivateIdentifier(item) || isOpenVibeTerm(name) || isPrivateIdentifier(name)) continue;
            if (!containsPhrase(source, name)) continue;
            if (await isKnownPerson(k)) continue;
            seen.add(k);
            out.push({ name, key: k });
            if (out.length >= MAX_CONCEPTS) break;
        }
        return out;
    }

    async function resolveKnown() {
        const known = knownKeys();
        const rows = await db.prepare("SELECT name_key FROM term_discoveries WHERE status = 'pending'").all();
        for (const r of rows) {
            if (known.has(r.name_key)) await db.prepare("UPDATE term_discoveries SET status = 'resolved', last_at = ov_now() WHERE name_key = ? AND status = 'pending'").run(r.name_key);
        }
    }

    async function cachedResult(row) {
        try {
            const parsed = row && row.result_json ? JSON.parse(row.result_json) : null;
            if (parsed && typeof parsed === 'object') return { ...parsed, ok: true, duplicate: true };
        } catch { /* malformed cached answer: fall through to an empty duplicate */ }
        return { ok: true, duplicate: true, site: row ? row.site : null, url: row ? row.url : null, revision: row ? row.revision : null, concepts: [], promoted: [] };
    }

    /**
     * Withdraw a publication's sightings when its public revision changes or it stops being public. A concept that was
     * requested automatically and is no longer seen on two public pages takes back its ask, so the open request leaves
     * the public list unless someone else asked for it too. Returns the names whose request was taken back.
     */
    async function withdrawSightings(publicationKey) {
        const rows = await db.prepare('SELECT name_key FROM term_discovery_pages WHERE publication_key = ? ORDER BY name_key').all(publicationKey);
        const retracted = [];
        for (const r of rows || []) {
            const removed = await db.prepare('DELETE FROM term_discovery_pages WHERE publication_key = ? AND name_key = ?').run(publicationKey, r.name_key);
            if (!(removed && (removed.changes || removed.rowCount) > 0)) continue;
            await db.prepare('UPDATE term_discoveries SET count = CASE WHEN count > 0 THEN count - 1 ELSE 0 END, last_at = ov_now() WHERE name_key = ?').run(r.name_key);
            const row = await db.prepare('SELECT name, count, status FROM term_discoveries WHERE name_key = ?').get(r.name_key);
            if (row && row.status === 'requested' && Number(row.count) < 2) {
                await terms.retract(row.name);
                await db.prepare("UPDATE term_discoveries SET status = 'pending', requested_at = NULL, last_at = ov_now() WHERE name_key = ?").run(r.name_key);
                retracted.push(row.name);
            }
            await db.prepare("DELETE FROM term_discoveries WHERE name_key = ? AND status = 'pending' AND count <= 0").run(r.name_key);
        }
        return retracted;
    }

    /** The page's backlinks (term_mentions, served on GET /api/v1/terms/:id) go with it; under the head lock. */
    async function withdrawMentions(publicationKey) {
        await db.prepare('DELETE FROM term_mentions WHERE publication_key = ?').run(publicationKey);
    }

    /**
     * The page's public revision is now rev: a backlink reported from an older revision (or with none) carries a title
     * the publisher may have changed since, so it goes; the linking site reports the page again from rev. Under the
     * head lock, which recordMentions takes first too, except on a page with no head yet: there a reporter may be
     * rewriting a row while this runs. So the rows are locked before their revision is compared, and each delete
     * holds only while the row still has the revision compared: a report from rev or newer that committed in between
     * is never deleted.
     */
    async function supersedeMentions(publicationKey, rev) {
        const rows = await db.prepare('SELECT term_id, url, revision FROM term_mentions WHERE publication_key = ? ORDER BY term_id, url FOR UPDATE').all(publicationKey);
        for (const r of rows) {
            if (r.revision != null && compareRevisions(r.revision, rev) >= 0) continue;
            await db.prepare('DELETE FROM term_mentions WHERE term_id = ? AND url = ? AND revision IS NOT DISTINCT FROM ?').run(r.term_id, r.url, r.revision);
        }
    }

    /**
     * The publisher unpublished, hid or deleted the page: mark its head withdrawn (at the given revision, or the
     * accepted one) and withdraw its sightings in one transaction. In-flight attempts then record nothing.
     */
    async function withdraw(page, rev) {
        const out = { stale: false, revision: rev, retracted: [] };
        await db.tx(async () => {
            let head = await db.prepare('SELECT revision FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
            if (!head) {
                // A page discovery never saw may still carry backlinks (term_mentions): its withdrawn head is the
                // tombstone that refuses a late mention report. Without a revision it is withdrawn at '', which every
                // real revision is newer than, so the publisher's next public revision still publishes it again.
                const created = await db.prepare(`INSERT INTO term_discovery_heads (publication_key, revision, content_hash, url, status)
                    VALUES (?, ?, '', ?, 'withdrawn') ON CONFLICT (publication_key) DO NOTHING`).run(page.key, rev || '', page.url);
                if (created && (created.changes || created.rowCount) > 0) { await withdrawMentions(page.key); return; }
                head = await db.prepare('SELECT revision FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
                if (!head) return;
            }
            if (rev && compareRevisions(rev, head.revision) < 0) { out.stale = true; return; }
            out.revision = rev || head.revision;
            await db.prepare("UPDATE term_discovery_heads SET revision = ?, status = 'withdrawn', updated_at = ov_now() WHERE publication_key = ?").run(out.revision, page.key);
            out.retracted = await withdrawSightings(page.key);
            await withdrawMentions(page.key);
        });
        if (out.stale) throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
        return { ok: true, withdrawn: true, site: page.site, url: page.url, revision: out.revision || null, retracted: out.retracted, concepts: [], promoted: [] };
    }

    /** Mark this exact attempt failed only if it still owns the running row. */
    async function failAttempt(pageKey, rev, attempt, message) {
        await db.prepare(`UPDATE term_discovery_publications SET status = 'failed', lease_until = NULL, error = ?, updated_at = ov_now()
            WHERE publication_key = ? AND revision = ? AND status = 'running' AND attempts = ?`)
            .run(clip(message, 200), pageKey, rev, attempt).catch(() => {});
    }

    async function discover({ service, url, title, text, revision, published, visibility, deleted, publication, author } = {}) {
        const pub = publication && typeof publication === 'object' ? publication : null;
        // A publisher must assert BOTH public and published, with no contradictory value hidden in one copy.
        const pubFlag = [];
        if (published !== undefined) pubFlag.push(published);
        if (pub && pub.published !== undefined) pubFlag.push(pub.published);
        const visFlag = [];
        if (visibility !== undefined) visFlag.push(visibility);
        if (pub && pub.visibility !== undefined) visFlag.push(pub.visibility);
        // Any copy saying the page is unpublished, not public or deleted withdraws it (after the publisher checks below).
        const removal = deleted === true || (pub && pub.deleted === true) || pubFlag.some((v) => v === false)
            || visFlag.some((v) => typeof v === 'string' && v !== 'public');
        if (!removal && (!pubFlag.length || pubFlag.some((v) => v !== true) || !visFlag.length || visFlag.some((v) => v !== 'public'))) {
            throw fail(400, 'terms.not_public', 'only a published public page may be discovered');
        }
        if (typeof service !== 'string' || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(service)) throw fail(400, 'terms.publisher_required', 'a verified publisher service is required');
        const page = locatePage(url, sites);
        if (!page) throw fail(400, 'terms.invalid_url', 'url must be an https page on an open OpenVibe site');
        if (page.service !== service && page.site !== service) throw fail(403, 'terms.publisher_denied', 'the publisher does not own this site');
        if (revision !== undefined && pub && pub.revision !== undefined) {
            const topRev = normalizeRevision(revision), pubRev = normalizeRevision(pub.revision);
            if (!topRev || !pubRev || topRev !== pubRev) throw fail(400, 'terms.invalid_publication', 'publication revision does not match the published revision');
        }
        const rawRev = revision !== undefined ? revision : (pub ? pub.revision : undefined);
        const rev = normalizeRevision(rawRev);
        if (!rev && !(removal && rawRev === undefined)) throw fail(400, 'terms.revision_required', 'the publisher\'s canonical publication revision is required');
        if (pub && pub.canonical_url != null) {
            const declared = locatePage(pub.canonical_url, sites);
            if (!declared || declared.key !== page.key) throw fail(400, 'terms.invalid_publication', 'canonical_url does not match the published page');
        }
        if (removal) return withdraw(page, rev);
        const cleanTitle = clip(title, MAX_TITLE);
        const cleanText = clip(text, MAX_TEXT);
        if (!cleanTitle && !cleanText) throw fail(400, 'terms.invalid_content', 'title or text is required');
        if (!runExtract) throw fail(503, 'terms.discovery_unavailable', 'term discovery is not configured');

        // Bind intake to the canonical publication's current public revision and content before any AI dispatch:
        // identical retries/replays reuse the finished answer or the live/in-progress row, a changed body under the
        // same revision is a conflict, and an older revision after a newer one is refused as stale.
        const nowMs = now();
        const leaseUntil = nowMs + LEASE_MS;
        const contentHash = sha256(`${cleanTitle}\n${cleanText}`);
        const claim = { claimed: false, existing: null, conflict: false, stale: false, missing: false, exhausted: false, attempt: 0 };
        await db.tx(async () => {
            let head = await db.prepare('SELECT publication_key, revision, content_hash, url, status FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
            if (!head) {
                const created = await db.prepare(`INSERT INTO term_discovery_heads (publication_key, revision, content_hash, url)
                    VALUES (?, ?, ?, ?) ON CONFLICT (publication_key) DO NOTHING`).run(page.key, rev, contentHash, page.url);
                if (created && (created.changes || created.rowCount) > 0) {
                    head = { publication_key: page.key, revision: rev, content_hash: contentHash, url: page.url, status: 'public' };
                    // Backlinks may predate discovery's first sight of the page; none older than rev stays.
                    await supersedeMentions(page.key, rev);
                } else {
                    head = await db.prepare('SELECT publication_key, revision, content_hash, url, status FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
                }
            }
            if (head) {
                const withdrawn = head.status === 'withdrawn';
                if (head.revision === rev && !withdrawn) {
                    if (head.content_hash !== contentHash) { claim.conflict = true; return; }
                } else {
                    // After an unpublish/delete only a newer revision publishes the page again; a late call for the
                    // withdrawn revision (or an older one) is stale.
                    if (compareRevisions(rev, head.revision) < 0 || (withdrawn && compareRevisions(rev, head.revision) === 0)) { claim.stale = true; return; }
                    const seen = await db.prepare('SELECT 1 AS x FROM term_discovery_publications WHERE publication_key = ? AND revision = ?').get(page.key, rev);
                    if (seen) { claim.stale = true; return; }
                    await db.prepare("UPDATE term_discovery_heads SET revision = ?, content_hash = ?, url = ?, status = 'public', updated_at = ov_now() WHERE publication_key = ?")
                        .run(rev, contentHash, page.url, page.key);
                    // The old revision is no longer public: withdraw its page sightings before dispatching the new one,
                    // and the backlinks reported from it (or from older ones).
                    await withdrawSightings(page.key);
                    await supersedeMentions(page.key, rev);
                }
            }
            const insert = await db.prepare(`INSERT INTO term_discovery_publications
                (publication_key, revision, service, site, url, content_hash, status, lease_until, attempts, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'running', ?, 1, ov_now()) ON CONFLICT (publication_key, revision) DO NOTHING`)
                .run(page.key, rev, service, page.site, page.url, contentHash, leaseUntil);
            if (insert && (insert.changes || insert.rowCount) > 0) { claim.claimed = true; claim.attempt = 1; return; }
            const existing = await db.prepare('SELECT publication_key, revision, site, url, status, lease_until, result_json, content_hash, attempts, submissions FROM term_discovery_publications WHERE publication_key = ? AND revision = ?').get(page.key, rev);
            if (!existing) { claim.missing = true; return; }
            if (existing.content_hash !== contentHash) { claim.conflict = true; return; }
            if (existing.status === 'done') { claim.existing = existing; return; }
            if (existing.status === 'failed') {
                if (Number(existing.attempts || 0) >= MAX_ATTEMPTS || Number(existing.submissions || 0) >= MAX_AI_SUBMISSIONS) { claim.exhausted = true; return; }
                const retry = await db.prepare(`UPDATE term_discovery_publications SET status = 'running', lease_until = ?, attempts = attempts + 1, error = NULL, updated_at = ov_now()
                    WHERE publication_key = ? AND revision = ? AND status = 'failed'`).run(leaseUntil, page.key, rev);
                if (retry && (retry.changes || retry.rowCount) > 0) { claim.claimed = true; claim.attempt = Number(existing.attempts || 0) + 1; return; }
                claim.existing = existing;
                return;
            }
            if (existing.status === 'running' && Number(existing.lease_until || 0) < nowMs) {
                if (Number(existing.attempts || 0) >= MAX_ATTEMPTS || Number(existing.submissions || 0) >= MAX_AI_SUBMISSIONS) { claim.exhausted = true; return; }
                const reclaim = await db.prepare(`UPDATE term_discovery_publications SET lease_until = ?, attempts = attempts + 1, updated_at = ov_now()
                    WHERE publication_key = ? AND revision = ? AND status = 'running' AND lease_until < ?`).run(leaseUntil, page.key, rev, nowMs);
                if (reclaim && (reclaim.changes || reclaim.rowCount) > 0) { claim.claimed = true; claim.attempt = Number(existing.attempts || 0) + 1; return; }
            }
            claim.existing = existing;
        });
        if (claim.conflict) throw fail(409, 'terms.revision_conflict', 'this publication revision was already seen with different content');
        if (claim.stale) throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
        if (claim.exhausted) throw fail(409, 'terms.discovery_exhausted', 'this publication revision has reached its discovery attempt limit');
        if (claim.missing) throw fail(503, 'terms.discovery_unavailable', 'term discovery is unavailable');
        if (claim.existing) {
            if (claim.existing.status === 'done') return cachedResult(claim.existing);
            return { ok: true, accepted: true, duplicate: true, status: 'in_progress', site: page.site, url: page.url, revision: rev, concepts: [], promoted: [] };
        }
        if (!claim.claimed) throw fail(503, 'terms.discovery_unavailable', 'term discovery is unavailable');

        // Re-verify the publisher's current public revision immediately before dispatch; a newer accepted revision
        // supersedes this attempt without spending AI budget.
        const dispatchHead = await db.prepare('SELECT revision, content_hash, status FROM term_discovery_heads WHERE publication_key = ?').get(page.key);
        if (!dispatchHead || dispatchHead.status === 'withdrawn' || dispatchHead.revision !== rev || dispatchHead.content_hash !== contentHash) {
            await failAttempt(page.key, rev, claim.attempt, 'superseded before dispatch');
            throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
        }

        // This attempt's standing: 'fenced' once a newer attempt owns the publication row (it may share the keyed AI
        // run), 'superseded' once the head moved to another revision/content or the page was withdrawn.
        const attemptState = async () => {
            const owner = await db.prepare('SELECT status, attempts FROM term_discovery_publications WHERE publication_key = ? AND revision = ?').get(page.key, rev);
            if (!owner || owner.status !== 'running' || Number(owner.attempts) !== claim.attempt) return 'fenced';
            const head = await db.prepare('SELECT revision, content_hash, status FROM term_discovery_heads WHERE publication_key = ?').get(page.key);
            if (!head || head.status === 'withdrawn' || head.revision !== rev || head.content_hash !== contentHash) return 'superseded';
            return 'ok';
        };
        let raw;
        try {
            raw = await runExtract(
                { site: page.site, url: page.url, revision: rev, title: cleanTitle, text: cleanText },
                {
                    check: attemptState,
                    // Every AI submission is reserved under the head lock (the order admission and withdrawal take), and
                    // only while this attempt owns its running row and its revision/content is still the public head.
                    reserve: async () => {
                        const state = await db.tx(async () => {
                            const head = await db.prepare('SELECT revision, content_hash, status FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
                            const owner = await db.prepare('SELECT status, attempts, submissions FROM term_discovery_publications WHERE publication_key = ? AND revision = ? FOR UPDATE').get(page.key, rev);
                            if (!owner || owner.status !== 'running' || Number(owner.attempts) !== claim.attempt) return 'fenced';
                            if (!head || head.status === 'withdrawn' || head.revision !== rev || head.content_hash !== contentHash) return 'superseded';
                            const updated = await db.prepare(`UPDATE term_discovery_publications SET submissions = submissions + 1, updated_at = ov_now()
                                WHERE publication_key = ? AND revision = ? AND status = 'running' AND attempts = ? AND submissions < ? RETURNING submissions`)
                                .get(page.key, rev, claim.attempt, MAX_AI_SUBMISSIONS);
                            return updated ? 'ok' : 'exhausted';
                        });
                        if (state === 'superseded') throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
                        if (state === 'fenced') throw fail(409, 'terms.stale_attempt', 'a newer attempt owns this publication revision');
                        if (state !== 'ok') throw fail(409, 'terms.discovery_exhausted', 'this publication revision has reached its AI submission budget');
                    },
                },
            );
        } catch (err) {
            await failAttempt(page.key, rev, claim.attempt, err && err.message ? err.message : 'extraction failed');
            if (err && ['terms.discovery_exhausted', 'terms.stale_revision', 'terms.stale_attempt'].includes(err.code)) throw err;
            if (log && log.warn) log.warn(`[terms] discovery extraction failed: ${err && err.message ? err.message.slice(0, 160) : 'error'}`);
            throw fail(503, 'terms.discovery_unavailable', 'term discovery is unavailable');
        }
        let candidates;
        try {
            candidates = await candidatesOf(raw, knownKeys(), { source: `${cleanTitle}\n${cleanText}`, authors: authorKeys(author) });
        } catch (err) {
            await failAttempt(page.key, rev, claim.attempt, err && err.message ? err.message : 'identity check failed');
            if (log && log.warn) log.warn(`[terms] discovery identity check failed: ${err && err.message ? err.message.slice(0, 160) : 'error'}`);
            throw fail(503, 'terms.discovery_unavailable', 'term discovery is unavailable');
        }
        let outcome;
        try {
            outcome = await db.tx(async () => {
                // One lock order with admission and withdrawal: the head, then the publication row, then sightings.
                // Verify the publisher's current public revision inside the promotion transaction: a newer revision
                // or a withdrawal accepted while extraction ran must not have this revision's concepts recorded.
                const head = await db.prepare('SELECT revision, content_hash, status FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(page.key);
                // Fence the attempt on its running publication row before writing anything: an expired earlier
                // attempt can never overwrite or duplicate its replacement's promotion or receipt.
                const owner = await db.prepare('SELECT status, attempts FROM term_discovery_publications WHERE publication_key = ? AND revision = ? FOR UPDATE')
                    .get(page.key, rev);
                if (!owner || owner.status !== 'running' || Number(owner.attempts) !== claim.attempt) return { fenced: true };
                if (!head || head.status === 'withdrawn' || head.revision !== rev || head.content_hash !== contentHash) return { superseded: true };
                const localPromoted = [];
                for (const c of [...candidates].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))) {
                    const inserted = await db.prepare(`INSERT INTO term_discovery_pages (publication_key, url, name_key, site) VALUES (?, ?, ?, ?)
                        ON CONFLICT (publication_key, name_key) DO NOTHING`).run(page.key, page.url, c.key, page.site);
                    if (!(inserted && (inserted.changes || inserted.rowCount) > 0)) continue;
                    await db.prepare(`INSERT INTO term_discoveries (name_key, name, count, first_site, first_url) VALUES (?, ?, 1, ?, ?)
                        ON CONFLICT (name_key) DO UPDATE SET count = term_discoveries.count + 1, last_at = ov_now()`).run(c.key, c.name, page.site, page.url);
                    const row = await db.prepare('SELECT name, count, status, first_url FROM term_discoveries WHERE name_key = ?').get(c.key);
                    if (row && row.status === 'pending' && Number(row.count) >= 2) {
                        const requested = await terms.request(row.name, row.first_url || page.url);
                        if (requested && requested.ok) {
                            if (requested.known) await db.prepare("UPDATE term_discoveries SET status = 'resolved', last_at = ov_now() WHERE name_key = ?").run(c.key);
                            else {
                                await db.prepare("UPDATE term_discoveries SET status = 'requested', requested_at = ov_now() WHERE name_key = ?").run(c.key);
                                localPromoted.push(row.name);
                            }
                        }
                    }
                }
                const result = { ok: true, site: page.site, url: page.url, revision: rev, concepts: candidates.map((c) => c.name), promoted: localPromoted };
                // Commit the receipt atomically with the sightings/promotion: a crash cannot leave a committed
                // promotion without its done receipt, or a done receipt without its promotion.
                const receipt = await db.prepare(`UPDATE term_discovery_publications SET status = 'done', lease_until = NULL, result_json = ?, error = NULL, updated_at = ov_now(), completed_at = ov_now()
                    WHERE publication_key = ? AND revision = ? AND status = 'running' AND attempts = ? RETURNING publication_key`)
                    .get(JSON.stringify(result), page.key, rev, claim.attempt);
                if (!receipt) throw Object.assign(new Error('discovery receipt was not committed for this attempt'), { rollbackPromotion: true });
                return { result };
            });
        } catch (err) {
            await failAttempt(page.key, rev, claim.attempt, err && err.message ? err.message : 'recording failed');
            throw fail(503, 'terms.discovery_unavailable', 'term discovery is unavailable');
        }
        if (outcome.fenced) throw fail(409, 'terms.stale_attempt', 'a newer attempt owns this publication revision');
        if (outcome.superseded) {
            await failAttempt(page.key, rev, claim.attempt, 'superseded by newer revision');
            throw fail(409, 'terms.stale_revision', 'a newer publication revision has already been accepted');
        }
        return outcome.result;
    }

    async function review({ limit = 50 } = {}) {
        await resolveKnown();
        const bounded = Math.min(200, Math.max(1, Number(limit) || 50));
        const rows = await db.prepare(`SELECT name, count, first_site, first_url, first_at, last_at FROM term_discoveries
            WHERE status = 'pending' ORDER BY count DESC, first_at ASC LIMIT ?`).all(bounded);
        const total = await db.prepare("SELECT COUNT(*) AS n FROM term_discoveries WHERE status = 'pending'").get();
        return {
            pending: Number(total && total.n) || 0,
            unknowns: rows.map((r) => ({ name: r.name, count: Number(r.count) || 0, site: r.first_site || null, url: r.first_url || null,
                first_seen: r.first_at || null, last_seen: r.last_at || null })),
        };
    }

    /** The weekly unknown-term review: ranks pending unknowns and keeps the day's report for staff. */
    async function weeklyReview({ limit = 50 } = {}) {
        const out = await review({ limit });
        const day = new Date(now()).toISOString().slice(0, 10);
        await db.prepare(`INSERT INTO term_discovery_reviews (day, pending, top_json) VALUES (?, ?, ?)
            ON CONFLICT (day) DO UPDATE SET created_at = ov_now(), pending = excluded.pending, top_json = excluded.top_json`)
            .run(day, out.pending, JSON.stringify(out.unknowns));
        return { day, ...out };
    }

    /** Run the weekly review only when the persisted schedule says it is due (restarts never reset the week). */
    async function reviewIfDue({ limit = 50 } = {}) {
        const latest = await db.prepare('SELECT day FROM term_discovery_reviews ORDER BY day DESC LIMIT 1').get();
        const today = new Date(now()).toISOString().slice(0, 10);
        const due = !latest || (Date.parse(today + 'T00:00:00Z') - Date.parse(String(latest.day) + 'T00:00:00Z') >= WEEK_MS);
        if (!due) return { day: latest.day, due: false, skipped: true };
        return { ...(await weeklyReview({ limit })), due: true };
    }

    return { discover, review, weeklyReview, reviewIfDue };
}

function router({ discovery, requireAuth, serviceGuard, isStaff = (u) => !!u && ['admin', 'global_mod'].includes(u.role) }) {
    const r = express.Router();
    const service = typeof serviceGuard === 'function' ? serviceGuard : (req, res, next) => next();
    const auth = typeof requireAuth === 'function' ? requireAuth : (req, res, next) => res.status(401).json({ error: 'Sign in' });
    r.post('/discover', service, async (req, res) => {
        try {
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            if (req.principal && typeof req.principal === 'object' && req.principal.sub != null) {
                if (String(req.principal.sub) !== `svc:${String(body.service || '')}`) {
                    return res.status(403).json({ error: 'the service token does not match the publisher', code: 'terms.publisher_denied' });
                }
            }
            const out = await discovery.discover({
                service: body.service, url: body.url, title: body.title, text: body.text,
                revision: body.revision, published: body.published, visibility: body.visibility, deleted: body.deleted, publication: body.publication, author: body.author,
            });
            return res.status(out && out.accepted ? 202 : 200).json(out);
        } catch (err) {
            if (err && [400, 403, 409].includes(err.status)) return res.status(err.status).json({ error: err.message, code: err.code || 'terms.invalid_request' });
            res.status(503).json({ error: 'Term discovery is unavailable', code: 'terms.discovery_unavailable' });
        }
    });
    r.get('/unknowns', auth, (req, res, next) => (isStaff(req.user) ? next() : res.status(403).json({ error: 'staff only' })), async (req, res) => {
        try {
            res.set('Cache-Control', 'no-store').json(await discovery.review({ limit: Number(req.query.limit) || 50 }));
        } catch {
            res.status(503).json({ error: 'unavailable' });
        }
    });
    return r;
}

module.exports = { createDiscovery, createAiExtractor, router, locatePage, networkToken, containsPhrase, normalizeRevision, compareRevisions, isPrivateIdentifier, isOpenVibeTerm, termExtractionKey, safetyForm };
