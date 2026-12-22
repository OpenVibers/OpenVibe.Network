'use strict';
/**
 * Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search.
 *
 * One call searches every OpenVibe site's public passages (scopes=network,web by default), optionally narrowed
 * with site=<host>; limit defaults to 10 (at most 10 passages). It delegates to OpenVibe.Search's fabric
 * (config.services.search.internalUrl, fixed /api/v1/query path) using this operator-configured URL only, forwarding
 * the caller's Authorization or Search's ov_token session cookie so the fabric applies the same access rules.
 * The answer is Markdown passages, with a canonical URL unless Search proves an exact public twin, and a score
 * when known; never a generated answer. The site-filter path requires Search #501's pre-limit filtering. Empty queries answer 200 with guidance; over
 * 200 characters or a bad site/scope answers 400; auth/throttling statuses (401/403/429) and backoff are preserved;
 * an unavailable index answers 503 + Retry-After. Search responses are never publicly cached (the fabric enforces
 * immediate privacy changes); each anonymous caller keeps its own per-address budget. HEAD is answered locally as
 * metadata (no upstream search, so no paid provider or embedding work can start), since a cold hybrid query could
 * otherwise bill an embedding even at depth=quick.
 */
const crypto = require('crypto');
const { twinUrl } = require('openvibe-shared/agent-layer');

const SITE_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SCOPES = new Set(['network', 'mine', 'web', 'news', 'images', 'video', 'products', 'people', 'places', 'code']);
const MAX_BODY_BYTES = 65536;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const ANON_LIMITS = { minute: 30, hour: 600 };
// OpenVibe hosts whose public Markdown twins the shared agent layer serves.
const OURS = /(?:^|\.)(?:openvibe\.[a-z]+|openre\.stream|open\.shoes)$/i;
// A named file is already its own representation, even if discovery proposes a twin.
const FILE_SUFFIX = /\.[a-z][a-z0-9]{0,11}$/i;
const PICS_TWIN_PATH = /^\/(?:exif|content-policy|ai-training|terms|privacy|dmca|updates)?$/;
const NO_TWIN_PATH = /^\/(?:api|auth|oauth|internal|admin|metrics|release-metrics|realtime|ws|mcp|_openvibe|\.well-known|shared|assets|static)(?:\/|$|\.)/i;
const SIGN_IN_PATH = /^\/(?:login|log-in|signin|sign-in|signup|sign-up|register)(?:\/|$)/i;
// Steps that read one independent index: Video/Places fan out to several `index` rows, and the web ladder reads each
// open-index owner as its own `open_index` row. Any one failing leaves its scope incomplete, whatever else answered.
const INDEX_STEPS = new Set(['index', 'open_index']);
const PRIVATE_PATH = /^\/(?:account|accounts|settings|preferences|my|me|dashboard|profile\/edit|notifications?|messages?|inbox|dms?|saved|bookmarks|library|history|billing|wallet|subscriptions?|checkout|console|manage|studio|moderation|reports?|sessions?|tokens?|keys?|integrations?|private|drafts?|signout|logout)(?:\/|$)/i;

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

/**
 * Distinguish an incomplete read, unindexed answers, sign-in guidance, and a search that actually completed.
 * Mixed unindexed plus sign-in guidance is actionable, not an outage.
 */
function incompleteAnswer(answer) {
    const explain = answer.route?.explain || [];
    const answered = new Set(explain.filter((row) => row?.ok === true).map((row) => row.scope));
    return explain.some((row) => row
        // Search #501's bounded web fallback can have hits but still lack full site coverage.
        && (/site-filtered results are incomplete/i.test(String(row.skipped || ''))
            // An index scope can fan out: e.g. Video/Places returns one successful row and one failure if only
            // one of its indexes could be read, and Web reads each open-index owner separately. A healthy sibling
            // (another index or a later ladder step) is not coverage. A skipped step is not a failure.
            || (row.ok === false && !row.skipped && (INDEX_STEPS.has(row.step) || !answered.has(row.scope)))));
}

function emptyAnswerState(answer, incomplete) {
    if (incomplete) return 'unavailable';
    const explain = answer && answer.route && Array.isArray(answer.route.explain) ? answer.route.explain : [];
    if (explain.some((row) => row && row.ok === true)) return 'indexed';
    const notes = explainNotes(answer);
    if (!notes.length) return 'indexed';
    const reasons = notes.flatMap((n) => n.reasons);
    const unindexed = (r) => /not indexed/i.test(r);
    const signin = (r) => /signed[- ]?in|sign[- ]?in/i.test(r);
    if (reasons.every(unindexed)) return 'unindexed';
    if (reasons.some(signin) && reasons.every((r) => signin(r) || unindexed(r))) return 'signin';
    return 'unavailable';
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
        if (context.incomplete) return ['Search did not finish; no passages were available from the pages read.', '', ...(notes.length ? [formatExplainNote(notes), ''] : [])];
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
        const target = knownTwinUrl(url, r) ? r.markdown_url : url;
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
    if (context.incomplete) lines.push('> Partial results: search did not finish.', '');
    if (notes.length) lines.push(formatExplainNote(notes), '');
    lines.push(...body);
    return lines.join('\n');
}

function twinMarkersPrivate(result) {
    if (!result || typeof result !== 'object') return false;
    const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
    if (lower(result.scope) === 'mine' || result.mine === true) return true;
    if (result.visibility != null && lower(result.visibility) !== 'public') return true;
    if (result.private === true || result.isPrivate === true || result.is_private === true || result.confidential === true) return true;
    if (result.restricted === true || result.isRestricted === true || result.is_restricted === true) return true;
    if (result.public === false || result.isPublic === false || result.is_public === false) return true;
    if (result.indexable === false || result.indexable === 'false' || result.isIndexable === false || result.is_indexable === false) return true;
    if (result.requiresAuth === true || result.requires_auth === true || result.authRequired === true || result.auth_required === true) return true;
    if (result.ownerOnly === true || result.owner_only === true || result.personal === true || result.isPersonal === true) return true;
    if (result.acl != null || result.acl_subjects != null || result.aclSubjects != null || result.aclUsers != null || result.aclGroups != null
        || result.accessControl != null || result.access_control != null || result.allowed_subjects != null || result.allowedSubjects != null
        || result.allowed_users != null || result.allowedUsers != null || result.allowed_groups != null || result.allowedGroups != null) return true;
    return false;
}
function resultIsPrivate(result) {
    if (twinMarkersPrivate(result)) return true;
    if (!result || typeof result !== 'object') return false;
    return [result.document, result.doc].some((nested) => nested && typeof nested === 'object' && twinMarkersPrivate(nested));
}
function twinMarkersPublic(result) {
    if (!result || typeof result !== 'object') return false;
    const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();
    if (result.visibility != null) return lower(result.visibility) === 'public';
    if (result.public === true || result.isPublic === true || result.is_public === true) return true;
    if (result.indexable === true || result.isIndexable === true || result.is_indexable === true) return true;
    return false;
}
function resultIsPublic(result) {
    if (twinMarkersPublic(result)) return true;
    if (!result || typeof result !== 'object') return false;
    return [result.document, result.doc].some((nested) => nested && typeof nested === 'object' && twinMarkersPublic(nested));
}

/** A public result is not by itself proof that this particular representation exists. */
function knownTwinUrl(url, result) {
    if (resultIsPrivate(result)) return false;
    let u;
    try { u = new URL(String(url)); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (!OURS.test(host)) return false;
    const path = u.pathname.replace(/\/+$/, '') || '/';
    let filename;
    try { filename = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1)); } catch { return false; }
    if (FILE_SUFFIX.test(filename) || NO_TWIN_PATH.test(path) || SIGN_IN_PATH.test(path) || PRIVATE_PATH.test(path)) return false;
    if ((host === 'openvibe.pics' || host.endsWith('.openvibe.pics')) && !PICS_TWIN_PATH.test(path)) return false;
    // The assigned Search transport does not send this proof yet; stay canonical until it does.
    const alternate = result?.markdown_url;
    return resultIsPublic(result) && typeof alternate === 'string' && alternate === twinUrl(url);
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

/** Match the bare alias, but check DNS label boundaries on both forms before dispatch. */
function parseSite(raw) {
    const host = String(raw).trim().toLowerCase().replace(/\.$/, '');
    if (host === 'www' || host.length > 253 || !host.split('.').every((label) => SITE_LABEL.test(label))) return null;
    return host.replace(/^www\./, '');
}

// The operator-configured Search recognizes this exact cookie. Keep the original wire value and
// duplicate precedence; never carry another site's ambient cookies or user-supplied identity headers.
function searchCookie(header) {
    for (const item of String(header || '').split(';')) {
        const eq = item.indexOf('=');
        if (eq <= 0 || item.slice(0, eq).trim() !== 'ov_token') continue;
        const value = item.slice(eq + 1).trim();
        return value ? 'ov_token=' + value : '';
    }
    return '';
}

function hostMatches(host, site) {
    const h = String(host || '').toLowerCase().replace(/^www\./, '');
    const s = String(site || '').toLowerCase().replace(/^www\./, '');
    return Boolean(h && s) && (h === s || h.endsWith(`.${s}`));
}

const HTTP_DATE_RE = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/;

function retryValue(raw) {
    if (raw == null || raw === '') return null;
    if (typeof raw === 'boolean' || typeof raw === 'object') return null;
    if (typeof raw === 'string' && !/^\s*\d+(?:\.\d+)?\s*$/.test(raw)) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.min(86400, Math.ceil(n)) : null;
}

function retryAfterHeader(upstream) {
    const header = upstream && upstream.headers && typeof upstream.headers.get === 'function' ? upstream.headers.get('retry-after') : null;
    const rawHeader = header == null ? '' : String(header).trim();
    if (/^\d+$/.test(rawHeader)) return Math.min(86400, parseInt(rawHeader, 10));
    if (rawHeader && HTTP_DATE_RE.test(rawHeader) && Number.isFinite(Date.parse(rawHeader))) return rawHeader;
    return null;
}

async function upstreamRetryAfter(upstream) {
    const header = retryAfterHeader(upstream);
    if (header != null) return header;
    try {
        let body = null;
        if (upstream && typeof upstream.json === 'function') body = await upstream.json();
        else if (upstream && typeof upstream.text === 'function') { try { body = JSON.parse(await upstream.text()); } catch { /* not json */ } }
        // An absent/invalid field (or a JSON null body) is not a zero backoff; an actual 0 stays 0.
        if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
        const raw = Object.prototype.hasOwnProperty.call(body, 'retry_after_seconds') ? body.retry_after_seconds
            : Object.prototype.hasOwnProperty.call(body, 'retry_after') ? body.retry_after
                : body.retryAfter;
        return retryValue(raw);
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
        const forwardedCookie = auth ? '' : searchCookie(req.headers?.cookie);
        const credential = Boolean(auth || req.headers?.cookie);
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
            const scopes = parsed.scopes
                ? [...new Set(String(parsed.scopes).split(',').map((s) => s.trim()).filter(Boolean))]
                : ['network', 'web'];
            if (!scopes.length || scopes.some((s) => !SCOPES.has(s))) return send(400, '# Search scopes are not valid\n\nUse scopes from network, mine, web and the vertical scopes.\n');
            let site = null;
            if (parsed.site != null && String(parsed.site).trim() !== '') {
                site = parseSite(parsed.site);
                if (!site) return send(400, '# Invalid site filter\n\nsite must be a host name.\n');
            }
            // HEAD is metadata only: answer locally without touching Search, so a cold hybrid query cannot start a
            // billable embedding (depth=quick still does) and no provider is ever dispatched.
            if (methodHead) return send(200, '');
            const outHeaders = { Accept: 'application/json' };
            if (auth) outHeaders.Authorization = auth;
            else if (forwardedCookie) outHeaders.Cookie = forwardedCookie;
            const ip = clientIp(req);
            if (ip) outHeaders['X-Forwarded-For'] = String(ip);
            const resultsByUrl = new Map();
            const collect = (rows) => {
                for (const r of rows) {
                    if (!r || typeof r.url !== 'string') continue;
                    let url;
                    try { url = new URL(r.url); } catch { continue; }
                    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
                    if (site && !hostMatches(url.hostname, site)) continue;
                    if (!resultsByUrl.has(url.href)) resultsByUrl.set(url.href, { ...r, url: url.href });
                }
            };
            const explainRows = [];
            const explainKeys = new Set();
            let incomplete = false;
            let throttled = false;
            let retryAfter = null;
            const keepBackoff = (retry) => {
                const until = (value) => typeof value === 'number' ? now() + value * 1000 : Date.parse(value);
                if (retry != null && (retryAfter == null || until(retry) > until(retryAfter))) retryAfter = retry;
            };
            const freshAllowed = parsed.freshness && ['any', 'day', 'week', 'month', 'year'].includes(String(parsed.freshness));
            const addExplain = (explain) => {
                if (!Array.isArray(explain)) return;
                for (const row of explain) {
                    let key;
                    try { key = JSON.stringify(row); } catch { key = String(row); }
                    if (explainKeys.has(key)) continue;
                    explainKeys.add(key);
                    explainRows.push(row);
                }
            };
            const buildTarget = (scopeParam, cursor = null) => {
                const target = new URL(`${base}/api/v1/query`);
                target.searchParams.set('q', q);
                target.searchParams.set('scopes', scopeParam);
                target.searchParams.set('limit', String(site ? 50 : limit));
                if (site) target.searchParams.set('site', site);
                if (cursor) target.searchParams.set('cursor', cursor);
                if (freshAllowed) target.searchParams.set('freshness', String(parsed.freshness));
                return target;
            };
            const failureOf = async (upstream) => {
                const status = upstream ? upstream.status : 503;
                const retry = upstream ? await upstreamRetryAfter(upstream) : null;
                const extra = {};
                const wwwAuth = upstream && upstream.headers && typeof upstream.headers.get === 'function' ? upstream.headers.get('www-authenticate') : null;
                if (wwwAuth) extra['WWW-Authenticate'] = wwwAuth;
                return { status, retry, extra };
            };
            const sendFailure = (failure) => {
                const status = failure.status;
                if (status === 400) return send(400, '# Search request refused\n\nThe query is not valid.\n');
                if (status === 401) return send(401, '# Search needs sign-in\n\nThe search fabric needs a valid sign-in for this request.\n', { extraHeaders: failure.extra });
                if (status === 403) return send(403, '# Search refused this caller\n\nThe search fabric refused this request.\n', { extraHeaders: failure.extra });
                if (status === 413) return send(413, '# Search request too large\n\nThe query is too large.\n');
                if (status === 429) return send(429, '# Search is busy\n\nToo many searches; retry after the wait.\n', { retryAfter: failure.retry != null ? failure.retry : 30 });
                return send(503, '# Search is unavailable\n\nThe network index could not be read. Ask again in half a minute.\n', { retryAfter: failure.retry != null ? failure.retry : 30 });
            };
            const fetchPage = async (target) => {
                let upstream;
                try {
                    upstream = await fetchImpl(target.href, {
                        method: 'GET', redirect: 'error', headers: outHeaders,
                        signal: AbortSignal.timeout(Math.max(250, Number(timeoutMs) || 8000)),
                    });
                } catch (err) {
                    return { error: err, failure: { status: 503, retry: null, extra: {} } };
                }
                if (!upstream || !upstream.ok) return { failure: await failureOf(upstream) };
                const answer = await upstream.json().catch(() => null);
                const retry = retryAfterHeader(upstream);
                if (!answer || !Array.isArray(answer.results)
                    || (answer.route?.explain != null && !Array.isArray(answer.route.explain))) {
                    return { failure: { status: 503, retry, extra: {} } };
                }
                return { answer, retry };
            };
            const acceptPage = ({ answer, retry }) => {
                collect(answer.results);
                addExplain(answer.route?.explain);
                if (retry != null && incompleteAnswer(answer)) keepBackoff(retry);
            };
            if (!site) {
                const result = await fetchPage(buildTarget(scopes.join(',')));
                if (result.error) log.warn('[agent-search] Search unavailable:', result.error.message || result.error);
                if (result.failure) return sendFailure(result.failure);
                acceptPage(result);
            } else {
                let anyScopeOk = false;
                const failures = [];
                const unfinished = (scope, reason, retry = null) => {
                    incomplete = true;
                    keepBackoff(retry);
                    addExplain([{ scope, step: 'index', ok: false, count: 0, skipped: reason }]);
                };
                scopesLoop:
                for (const scope of scopes) {
                    let cursor = null;
                    const seen = new Set();
                    for (let page = 0; page < 10; page++) {
                        const result = await fetchPage(buildTarget(scope, cursor));
                        if (result.failure) {
                            const failure = result.failure;
                            if (result.error) log.warn('[agent-search] Search unavailable:', result.error.message || result.error);
                            if (page === 0) {
                                if ([400, 401, 403, 413].includes(failure.status)) return sendFailure(failure);
                                failures.push(failure);
                            }
                            unfinished(scope, page ? 'continuation unavailable' : 'unavailable', failure.retry);
                            if (failure.status === 429) { throttled = true; break scopesLoop; } // shared upstream; honor the wait
                            break;
                        }
                        anyScopeOk = true;
                        const answer = result.answer;
                        acceptPage(result);
                        if (resultsByUrl.size >= limit) break;
                        const next = answer.next_cursor;
                        if (next == null) {
                            // A truly exhausted paginated scope explicitly sends null. Older Search without
                            // this contract may have capped before filtering, and cannot prove an empty result.
                            if (!Object.hasOwn(answer, 'next_cursor') && ['network', 'mine'].includes(scope)
                                && !explainNotes(answer).some(n => n.reasons.some(r => /not indexed|signed[- ]?in|sign[- ]?in/i.test(r)))) {
                                unfinished(scope, 'continuation status unavailable');
                            }
                            break;
                        }
                        if (typeof next !== 'string' || !next.trim()) {
                            unfinished(scope, 'continuation cursor unavailable');
                            break;
                        }
                        if (seen.has(next)) {
                            unfinished(scope, 'continuation stopped at a repeated cursor');
                            break;
                        }
                        if (page === 9) {
                            unfinished(scope, 'continuation page limit reached');
                            break;
                        }
                        seen.add(next);
                        cursor = next;
                    }
                }
                if (!anyScopeOk && failures.length) return sendFailure(failures.find((f) => f.status === 429) || failures[0]);
            }
            const answer = { route: { explain: explainRows } };
            incomplete ||= incompleteAnswer(answer);
            const items = [...resultsByUrl.values()].slice(0, limit);
            const rendered = searchMarkdown(q, items, answer, { scopes, incomplete });
            if (!items.length) {
                const state = emptyAnswerState(answer, incomplete);
                if (state === 'unindexed') return send(503, rendered);
                if (state === 'unavailable') return send(throttled ? 429 : 503, rendered, { retryAfter: retryAfter ?? 30 });
            }
            return send(200, rendered, { retryAfter: incomplete ? (retryAfter ?? 30) : null });
        } catch (err) {
            return next(err);
        }
    };
}

module.exports = { searchFacade, searchMarkdown, readRequest };
