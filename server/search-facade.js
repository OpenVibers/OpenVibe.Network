'use strict';
/**
 * Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search.
 *
 * One call searches every OpenVibe site's public passages (scopes=network,web by default), optionally narrowed
 * with site=<host>; limit defaults to 10 (at most 10 passages). It delegates to OpenVibe.Search's fabric
 * (config.services.search.internalUrl, fixed /api/v1/query path) using this operator-configured URL only, forwarding
 * the caller's Authorization so a signed-in person keeps the fabric's rules while anonymous callers get only public
 * results. The answer is Markdown passages, each naming its source canonical URL (or its Markdown twin when the site
 * has one) and score when the fabric knows it; never a generated answer. Empty queries answer 200 with guidance; over
 * 200 characters or a bad site/scope answers 400; auth/throttling statuses (401/403/429) and backoff are preserved;
 * an unavailable index answers 503 + Retry-After. Search responses are never publicly cached (the fabric enforces
 * immediate privacy changes); each anonymous caller keeps its own per-address budget. HEAD is answered locally as
 * metadata (no upstream search, so no paid provider or embedding work can start), since a cold hybrid query could
 * otherwise bill an embedding even at depth=quick.
 */
const crypto = require('crypto');
const { twinUrl } = require('openvibe-shared/agent-layer');

const SITE_RE = /^[a-z0-9.-]{1,253}$/;
const SCOPES = new Set(['network', 'mine', 'web', 'news', 'images', 'video', 'products', 'people', 'places', 'code']);
const MAX_BODY_BYTES = 65536;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const ANON_LIMITS = { minute: 30, hour: 600 };
// OpenVibe hosts whose public Markdown twins the shared agent layer serves.
const OURS = /(?:^|\.)(?:openvibe\.[a-z]+|openre\.stream|open\.shoes)$/i;
const PICS_TWIN_PATH = /^\/(?:exif|content-policy|ai-training|terms|privacy|dmca|updates)?$/;

const charLength = (value) => Array.from(String(value == null ? '' : value)).length;
const sliceChars = (value, max) => Array.from(String(value == null ? '' : value)).slice(0, max).join('');

function httpError(status, message) {
    return Object.assign(new Error(message), { status });
}

/**
 * Skipped and failed upstream rows, grouped by scope with distinct reasons. A failed provider has no `skipped`
 * text, only ok:false (sometimes a reason/error), so name its step as unavailable instead of dropping it.
 */
function explainNotes(answer) {
    const explain = answer && answer.route && Array.isArray(answer.route.explain) ? answer.route.explain : [];
    const byScope = new Map();
    for (const row of explain) {
        if (!row || row.ok === true) continue;
        const skipped = row.skipped == null ? '' : String(row.skipped).trim();
        if (/^earlier steps answered$/i.test(skipped)) continue;
        if (/asked deepseek already/i.test(skipped)) continue;
        let reason = skipped;
        if (!reason) {
            let detail = row.reason != null ? String(row.reason).trim()
                : row.error != null ? String(row.error).trim()
                    : (typeof row.message === 'string' ? row.message.trim() : '');
            if (detail && !/unavailable|not indexed|signed[- ]?in|sign[- ]?in/i.test(detail)) detail = `unavailable: ${detail}`;
            const step = row.step && String(row.step) !== 'index' ? String(row.step).trim() : '';
            reason = step && detail ? `${step} ${detail}` : (detail || (step ? `${step} unavailable` : 'unavailable'));
        }
        if (!reason) continue;
        const scope = String(row.scope || 'scope');
        const reasons = byScope.get(scope);
        if (reasons) {
            if (!reasons.some((r) => r.toLowerCase() === reason.toLowerCase())) reasons.push(reason);
        } else byScope.set(scope, [reason]);
    }
    return [...byScope.entries()].map(([scope, reasons]) => ({ scope, reasons }));
}

function formatExplainNote(notes) {
    return `> Note: ${notes.map((n) => `${n.scope}: ${n.reasons.join('; ')}`).join('; ')}.`;
}

function searchMarkdown(q, results, answer = null, context = {}) {
    const query = sliceChars(String(q == null ? '' : q).replace(/\s+/g, ' ').trim(), 200);
    const lines = [`# Search results for: "${query.replace(/"/g, '\\"')}"`, ''];
    const items = Array.isArray(results) ? results : [];
    const explain = answer && answer.route && Array.isArray(answer.route.explain) ? answer.route.explain : [];
    const notes = explainNotes(answer);
    const requestedScopes = Array.isArray(context.scopes) && context.scopes.length
        ? context.scopes.map(String)
        : [...new Set([...explain.map((e) => e && e.scope).filter(Boolean).map(String), ...items.map((r) => r && r.scope).filter(Boolean).map(String)])];
    const okScopes = [...new Set(explain.filter((e) => e && e.ok === true).map((e) => String(e.scope || 'scope')))];
    const emptyLines = () => {
        if (!okScopes.length && notes.length) {
            const allUnindexed = notes.every((n) => n.reasons.every((r) => /not indexed/i.test(r)));
            if (allUnindexed) {
                return [`No results: ${notes.map((n) => n.scope).join(', ')} ${notes.length === 1 ? 'is' : 'are'} not indexed yet.`, '', 'Try the network or web scopes.', ''];
            }
            const details = notes.map((n) => `${n.scope}: ${n.reasons.join('; ')}`);
            const needsSignIn = notes.some((n) => n.reasons.some((r) => /signed[- ]?in|sign[- ]?in/i.test(r)));
            return [`No results: ${details.join('; ')}.`, '', needsSignIn ? 'Sign in to search scopes that need a signed-in person.' : 'Try the network or web scopes.', ''];
        }
        const searchedScopes = okScopes.length ? okScopes : (requestedScopes.length ? requestedScopes : []);
        let headline = 'No public passages matched this query.';
        if (searchedScopes.length && searchedScopes.every((s) => s === 'mine')) {
            headline = 'No results: the mine scope was searched and matched nothing.';
        } else if (searchedScopes.includes('mine')) {
            headline = `No results: the searched scopes (${searchedScopes.join(', ')}) matched nothing.`;
        }
        const out = [headline, ''];
        if (notes.length) out.push(formatExplainNote(notes), '');
        out.push(searchedScopes.includes('mine')
            ? 'Try fewer or different words, or search other scopes.'
            : 'Try fewer or different words; only public, published pages and the open web are searchable.', '');
        return out;
    };
    const body = [];
    for (const r of items.slice(0, 10)) {
        const url = r && r.url ? String(r.url) : '';
        if (!url) continue;
        const target = knownTwinUrl(url, r) ? twinUrl(url) : url;
        const rawScore = r ? r.score : null;
        const n = rawScore === null || rawScore === undefined || rawScore === '' ? NaN : Number(rawScore);
        const score = Number.isFinite(n) ? ` (score: ${Math.max(0, n).toFixed(2)})` : '';
        const title = String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const passage = String(r.snippet || r.summary || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        body.push(`## ${target}${score}`, '');
        if (title) body.push(`**${title.replace(/[*_`\[\]]/g, '\\$&')}**`, '');
        if (passage) body.push(passage, '');
        body.push('---', '');
    }
    if (!body.length) {
        lines.push(...emptyLines());
        return lines.join('\n');
    }
    if (notes.length) lines.push(formatExplainNote(notes), '');
    lines.push(...body);
    return lines.join('\n');
}

/** A Markdown twin is known for our sites' public pages; external web URLs and Pics pictures stay canonical. */
function knownTwinUrl(url, result) {
    let u;
    try { u = new URL(String(url)); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (!OURS.test(host)) return false;
    const path = u.pathname.replace(/\/+$/, '') || '/';
    if (host === 'openvibe.pics' || host.endsWith('.openvibe.pics')) return PICS_TWIN_PATH.test(path);
    return true;
}

async function readRequestBody(req) {
    const declaredLength = req.headers && req.headers['content-length'];
    if (declaredLength != null && /^\d+$/.test(String(declaredLength).trim()) && Number(declaredLength) > MAX_BODY_BYTES) {
        throw httpError(413, 'search query body is too large');
    }
    if (req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) {
            if (req.body.length > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
            return { raw: req.body.toString('utf8'), parsed: null };
        }
        if (typeof req.body === 'string') {
            if (Buffer.byteLength(req.body, 'utf8') > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
            return { raw: req.body, parsed: null };
        }
        if (Array.isArray(req.body)) throw httpError(400, 'QUERY JSON body must be an object');
        if (req.body && typeof req.body === 'object') {
            const keys = Object.keys(req.body);
            if (keys.length || req._body) {
                let size = 0;
                try { size = Buffer.byteLength(JSON.stringify(req.body), 'utf8'); } catch { size = 0; }
                if (size > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
                return { raw: null, parsed: req.body };
            }
            // A generic JSON middleware sets `{}` on a non-JSON QUERY without consuming the raw stream.
        } else if (req.body !== undefined) {
            throw httpError(400, 'QUERY body must be plain text or a JSON object');
        }
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        total += buf.length;
        if (total > MAX_BODY_BYTES) throw httpError(413, 'search query body is too large');
        chunks.push(buf);
    }
    return { raw: Buffer.concat(chunks, total).toString('utf8'), parsed: null };
}

function fieldsOf(obj, url) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw httpError(400, 'QUERY JSON body must be an object');
    if (obj.q !== undefined && typeof obj.q !== 'string') throw httpError(400, 'QUERY JSON q must be a string');
    return {
        q: obj.q === undefined ? '' : obj.q, limit: obj.limit, site: obj.site,
        scopes: Array.isArray(obj.scopes) ? obj.scopes.join(',') : obj.scopes, freshness: obj.freshness,
    };
}

function queryParams(url) {
    return {
        q: url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q')),
        limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

async function readRequest(req, url) {
    if (req.method !== 'QUERY') return queryParams(url);
    const input = await readRequestBody(req);
    if (input.parsed) return fieldsOf(input.parsed, url);
    const raw = input.raw;
    if (!raw.length) return queryParams(url);
    if (!raw.trim()) throw httpError(400, 'QUERY body must not be only whitespace');
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    const isJson = contentType === 'application/json' || /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+\+json$/.test(contentType);
    if (isJson) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { throw httpError(400, 'QUERY JSON body is not valid JSON'); }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw httpError(400, 'QUERY JSON body must be an object');
        return fieldsOf(parsed, url);
    }
    return {
        q: raw.trim(), limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

function clientIp(req) {
    return req.ip || (req.socket && req.socket.remoteAddress) || '';
}

function hostMatches(host, site) {
    const h = String(host || '').toLowerCase().replace(/^www\./, '');
    const s = String(site || '').toLowerCase().replace(/^www\./, '');
    return Boolean(h && s) && (h === s || h.endsWith(`.${s}`));
}

const HTTP_DATE_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;

async function upstreamRetryAfter(upstream) {
    const header = upstream && upstream.headers && typeof upstream.headers.get === 'function' ? upstream.headers.get('retry-after') : null;
    const rawHeader = header == null ? '' : String(header).trim();
    if (/^\d+$/.test(rawHeader)) {
        const fromHeader = parseInt(rawHeader, 10);
        if (Number.isFinite(fromHeader) && fromHeader >= 0) return Math.min(86400, fromHeader);
    } else if (rawHeader && HTTP_DATE_RE.test(rawHeader) && Number.isFinite(Date.parse(rawHeader))) {
        return rawHeader;
    }
    try {
        let body = null;
        if (upstream && typeof upstream.json === 'function') body = await upstream.json();
        else if (upstream && typeof upstream.text === 'function') { try { body = JSON.parse(await upstream.text()); } catch { /* not json */ } }
        const n = Number(body && (body.retry_after_seconds != null ? body.retry_after_seconds : (body.retry_after != null ? body.retry_after : body.retryAfter)));
        if (Number.isFinite(n) && n >= 0) return Math.min(86400, Math.ceil(n));
    } catch { /* no body */ }
    return null;
}

/** Express middleware for OpenVibe.Network's cross-site search facade. */
function searchFacade({ config, fetchImpl = globalThis.fetch, timeoutMs = 8000, log = console, now = () => Date.now() } = {}) {
    const base = String((config && config.services && config.services.search && config.services.search.internalUrl) || 'http://127.0.0.1:4710').replace(/\/+$/, '');
    const anonHits = new Map();
    function anonymousBudget(req) {
        const auth = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
        if (auth) return null;
        const key = clientIp(req) || 'unknown';
        const t = now();
        const min = Math.floor(t / MINUTE_MS), hr = Math.floor(t / HOUR_MS);
        let hit = anonHits.get(key);
        if (!hit) {
            hit = { min, minCount: 0, hr, hrCount: 0 };
            anonHits.set(key, hit);
            if (anonHits.size > 50000) anonHits.delete(anonHits.keys().next().value);
        }
        if (hit.min !== min) { hit.min = min; hit.minCount = 0; }
        if (hit.hr !== hr) { hit.hr = hr; hit.hrCount = 0; }
        if (hit.minCount >= ANON_LIMITS.minute) return Math.max(1, Math.ceil(((min + 1) * MINUTE_MS - t) / 1000));
        if (hit.hrCount >= ANON_LIMITS.hour) return Math.max(1, Math.ceil(((hr + 1) * HOUR_MS - t) / 1000));
        hit.minCount++;
        hit.hrCount++;
        return null;
    }
    return async function searchFacadeMiddleware(req, res, next) {
        if (!['GET', 'HEAD', 'QUERY'].includes(req.method)) return next();
        let url;
        try { url = new URL(req.url, 'https://openvibe.network'); } catch { return next(); }
        if (url.pathname !== '/.well-known/search') return next();
        const methodHead = req.method === 'HEAD';
        const auth = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
        const credential = Boolean(auth || (req.headers && req.headers.cookie));
        const send = (status, body, { retryAfter = null, extraHeaders = null } = {}) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.setHeader('Vary', 'Accept, Authorization, Cookie');
            res.setHeader('Cache-Control', 'no-store');
            if (retryAfter != null) res.setHeader('Retry-After', String(retryAfter));
            if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) if (v != null) res.setHeader(k, String(v));
            if (status === 200 && req.method === 'GET' && !credential) {
                const tag = `W/"search-${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22)}"`;
                res.setHeader('ETag', tag);
                if (String(req.headers['if-none-match'] || '').split(/,\s*/).some((t) => t === tag || t === '*')) {
                    res.statusCode = 304;
                    res.removeHeader('Content-Type');
                    return res.end();
                }
            }
            return res.end(methodHead ? undefined : body);
        };
        try {
            const limitedFor = anonymousBudget(req);
            if (limitedFor != null) return send(429, `# Search is busy\n\nToo many searches from this caller; ask again in ${limitedFor} seconds.\n`, { retryAfter: limitedFor });
            let parsed;
            try { parsed = await readRequest(req, url); }
            catch (err) {
                if (err && err.status === 413) return send(413, '# Search request too large\n\nA QUERY body is at most 64 KB of plain text or JSON.\n');
                if (err && err.status === 400) return send(400, '# Search request refused\n\nThe query body must be plain text or a JSON object.\n');
                throw err;
            }
            const q = String(parsed.q == null ? '' : parsed.q).trim();
            if (!q) return send(200, '# Search\n\nNo query was given. Ask with `?q=your question` (GET) or send the question in a QUERY request body.\n\nResults are Markdown passages from the network\'s public pages and the open web, each naming its source URL and score.\n');
            if (charLength(q) > 200) return send(400, '# Search query too long\n\nQueries are at most 200 characters.\n');
            const rawLimit = parseInt(parsed.limit, 10);
            const limit = Math.min(10, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 10));
            const scopes = parsed.scopes ? String(parsed.scopes).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10) : ['network', 'web'];
            if (!scopes.length || scopes.some((s) => !SCOPES.has(s))) return send(400, '# Search scopes are not valid\n\nUse scopes from network, mine, web and the vertical scopes.\n');
            let site = null;
            if (parsed.site != null && String(parsed.site).trim() !== '') {
                site = String(parsed.site).trim().toLowerCase();
                if (!SITE_RE.test(site)) return send(400, '# Invalid site filter\n\nsite must be a host name.\n');
            }
            // HEAD is metadata only: answer locally without touching Search, so a cold hybrid query cannot start a
            // billable embedding (depth=quick still does) and no provider is ever dispatched.
            if (methodHead) return send(200, '');
            const outHeaders = { Accept: 'application/json' };
            if (auth) outHeaders.Authorization = auth;
            const ip = clientIp(req);
            if (ip) outHeaders['X-Forwarded-For'] = String(ip);
            const siteMatches = (results) => {
                if (!site) return results;
                return results.filter((r) => {
                    if (!r || typeof r !== 'object') return false;
                    let host = r.site ? String(r.site) : '';
                    if (!host && r.url) { try { host = new URL(String(r.url)).hostname; } catch { host = ''; } }
                    return hostMatches(host, site);
                });
            };
            const allResults = [];
            const explainRows = [];
            const explainKeys = new Set();
            const seenCursors = new Set();
            let firstAnswer = null;
            let cursor = null;
            // A site filter may match below Search's per-page cap; when Search returns a network/mine cursor, follow
            // it until enough site matches are collected (bounded), instead of dropping valid matches after page one.
            const maxPages = site ? 10 : 1;
            for (let page = 0; page < maxPages; page++) {
                const target = new URL(`${base}/api/v1/query`);
                target.searchParams.set('q', q);
                target.searchParams.set('scopes', scopes.join(','));
                target.searchParams.set('limit', String(site ? 50 : limit));
                if (site) target.searchParams.set('site', site);
                if (cursor) target.searchParams.set('cursor', cursor);
                if (parsed.freshness && ['any', 'day', 'week', 'month', 'year'].includes(String(parsed.freshness))) target.searchParams.set('freshness', String(parsed.freshness));
                let upstream;
                try {
                    upstream = await fetchImpl(target.href, {
                        method: 'GET', redirect: 'error', headers: outHeaders,
                        signal: AbortSignal.timeout(Math.max(250, Number(timeoutMs) || 8000)),
                    });
                } catch (err) {
                    log.warn(`[agent-search] Search unavailable: ${err && err.message ? err.message : err}`);
                    return send(503, '# Search is unavailable\n\nThe network index could not be read. Ask again in half a minute.\n', { retryAfter: 30 });
                }
                if (!upstream || !upstream.ok) {
                    const status = upstream ? upstream.status : 503;
                    const retry = upstream ? await upstreamRetryAfter(upstream) : null;
                    const extra = {};
                    const wwwAuth = upstream && upstream.headers && typeof upstream.headers.get === 'function' ? upstream.headers.get('www-authenticate') : null;
                    if (wwwAuth) extra['WWW-Authenticate'] = wwwAuth;
                    if (status === 400) return send(400, '# Search request refused\n\nThe query is not valid.\n');
                    if (status === 401) return send(401, '# Search needs sign-in\n\nThe search fabric needs a valid sign-in for this request.\n', { extraHeaders: extra });
                    if (status === 403) return send(403, '# Search refused this caller\n\nThe search fabric refused this request.\n', { extraHeaders: extra });
                    if (status === 413) return send(413, '# Search request too large\n\nThe query is too large.\n');
                    if (status === 429) return send(429, '# Search is busy\n\nToo many searches; retry after the wait.\n', { retryAfter: retry != null ? retry : 30 });
                    return send(503, '# Search is unavailable\n\nThe network index could not be read. Ask again in half a minute.\n', { retryAfter: retry != null ? retry : 30 });
                }
                const pageAnswer = await upstream.json().catch(() => null);
                if (!pageAnswer || !Array.isArray(pageAnswer.results)) return send(503, '# Search is unavailable\n\nThe network index answered unexpectedly.\n', { retryAfter: 30 });
                if (!firstAnswer) firstAnswer = pageAnswer;
                allResults.push(...pageAnswer.results);
                const explain = pageAnswer.route && Array.isArray(pageAnswer.route.explain) ? pageAnswer.route.explain : [];
                for (const row of explain) {
                    let key;
                    try { key = JSON.stringify(row); } catch { key = String(row); }
                    if (explainKeys.has(key)) continue;
                    explainKeys.add(key);
                    explainRows.push(row);
                }
                const nextCursor = pageAnswer.next_cursor != null && String(pageAnswer.next_cursor).trim() ? String(pageAnswer.next_cursor) : null;
                if (!site) break;
                if (siteMatches(allResults).length >= limit) break;
                if (!nextCursor || seenCursors.has(nextCursor)) break;
                seenCursors.add(nextCursor);
                cursor = nextCursor;
            }
            const mergedAnswer = firstAnswer
                ? { ...firstAnswer, route: { ...(firstAnswer.route || {}), explain: explainRows } }
                : firstAnswer;
            const filtered = siteMatches(allResults);
            const seenUrls = new Set();
            const deduped = [];
            for (const r of filtered) {
                const key = r && r.url ? String(r.url) : null;
                if (key) {
                    if (seenUrls.has(key)) continue;
                    seenUrls.add(key);
                }
                deduped.push(r);
            }
            return send(200, searchMarkdown(q, deduped.slice(0, limit), mergedAnswer, { scopes }));
        } catch (err) {
            return next(err);
        }
    };
}

module.exports = { searchFacade, searchMarkdown, readRequest };
