'use strict';
/**
 * Search for agents (plan-agent-web item 04): OpenVibe.Network's cross-site GET|QUERY /.well-known/search.
 *
 * One call searches every OpenVibe site's public passages (scopes=network,web by default), optionally narrowed
 * with site=<host>; limit defaults to 10 (at most 10 passages). It delegates to OpenVibe.Search's fabric
 * (config.services.search.internalUrl, fixed /api/v1/query path) using this operator-configured URL only, forwarding
 * the caller's Authorization so a signed-in person keeps the fabric's rules while anonymous callers get only public
 * results. The answer is Markdown passages, each naming its source Markdown twin URL and score; never a generated
 * answer. Empty queries answer 200 with guidance; over 200 characters or a bad site/scope answers 400; an unavailable
 * index answers 503 + Retry-After. Anonymous GET is cached 60 s with ETag; signed-in/QUERY answers are no-store.
 */
const crypto = require('crypto');
const { twinUrl } = require('openvibe-shared/agent-layer');

const SITE_RE = /^[a-z0-9.-]{1,253}$/;
const SCOPES = new Set(['network', 'mine', 'web', 'news', 'images', 'video', 'products', 'people', 'places', 'code']);

function searchMarkdown(q, results) {
    const query = String(q == null ? '' : q).replace(/\s+/g, ' ').trim().slice(0, 200);
    const lines = [`# Search results for: "${query.replace(/"/g, '\\"')}"`, ''];
    const items = Array.isArray(results) ? results : [];
    if (!items.length) {
        lines.push('No public passages matched this query.', '', 'Try fewer or different words; only public, published pages and the open web are searchable.', '');
        return lines.join('\n');
    }
    for (const r of items.slice(0, 10)) {
        const url = r && r.url ? String(r.url) : '';
        if (!url) continue;
        const score = Number.isFinite(Number(r && r.score)) ? Math.max(0, Number(r.score)).toFixed(2) : '0.00';
        const title = String(r.title || '').replace(/\s+/g, ' ').trim().slice(0, 300);
        const passage = String(r.snippet || r.summary || '').replace(/\r\n?/g, '\n').trim().slice(0, 1000).replace(/</g, '&lt;').replace(/>/g, '&gt;');
        lines.push(`## ${twinUrl(url)} (score: ${score})`, '');
        if (title) lines.push(`**${title.replace(/[*_`\[\]]/g, '\\$&')}**`, '');
        if (passage) lines.push(passage, '');
        lines.push('---', '');
    }
    if (lines.length <= 2) lines.push('No public passages matched this query.', '');
    return lines.join('\n');
}

async function readRequest(req, url) {
    if (req.method !== 'QUERY') {
        return {
            q: url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q')),
            limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
            scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
        };
    }
    let raw = '';
    if (req.body !== undefined) {
        if (Buffer.isBuffer(req.body)) raw = req.body.toString('utf8');
        else if (typeof req.body === 'string') raw = req.body;
        else if (req.body && typeof req.body === 'object') {
            return {
                q: req.body.q == null ? '' : String(req.body.q), limit: req.body.limit, site: req.body.site,
                scopes: Array.isArray(req.body.scopes) ? req.body.scopes.join(',') : req.body.scopes, freshness: req.body.freshness,
            };
        }
    } else {
        for await (const chunk of req) {
            raw += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
            if (raw.length > 65536) throw Object.assign(new Error('search query body is too large'), { status: 413 });
        }
    }
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (/application\/json|\+json/.test(contentType) || /^\s*[{[]/.test(raw)) {
        try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return {
                    q: parsed.q == null ? '' : String(parsed.q), limit: parsed.limit, site: parsed.site,
                    scopes: Array.isArray(parsed.scopes) ? parsed.scopes.join(',') : parsed.scopes, freshness: parsed.freshness,
                };
            }
        } catch { /* plain text query that happens to start with a bracket */ }
    }
    const text = raw.trim();
    return {
        q: text || (url.searchParams.get('q') == null ? '' : String(url.searchParams.get('q'))),
        limit: url.searchParams.get('limit'), site: url.searchParams.get('site'),
        scopes: url.searchParams.get('scopes'), freshness: url.searchParams.get('freshness'),
    };
}

/** Express middleware for OpenVibe.Network's cross-site search facade. */
function searchFacade({ config, fetchImpl = globalThis.fetch, timeoutMs = 8000, log = console }) {
    const base = String((config && config.services && config.services.search && config.services.search.internalUrl) || 'http://127.0.0.1:4710').replace(/\/+$/, '');
    return async function searchFacadeMiddleware(req, res, next) {
        if (!['GET', 'HEAD', 'QUERY'].includes(req.method)) return next();
        let url;
        try { url = new URL(req.url, 'https://openvibe.network'); } catch { return next(); }
        if (url.pathname !== '/.well-known/search') return next();
        const methodHead = req.method === 'HEAD';
        const send = (status, body, { publicCache = false, retryAfter = null } = {}) => {
            res.statusCode = status;
            res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
            res.setHeader('Vary', 'Accept, Authorization');
            res.setHeader('Cache-Control', publicCache ? 'public, max-age=60' : 'no-store');
            if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
            if (status === 200 && publicCache) {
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
            let parsed;
            try { parsed = await readRequest(req, url); }
            catch (err) {
                if (err && err.status === 413) return send(413, '# Search request too large\n\nA QUERY body is at most 64 KB of plain text or JSON.\n');
                throw err;
            }
            const q = String(parsed.q == null ? '' : parsed.q).trim();
            if (!q) return send(200, '# Search\n\nNo query was given. Ask with `?q=your question` (GET) or send the question in a QUERY request body.\n\nResults are Markdown passages from the network\'s public pages and the open web, each naming its source Markdown twin URL and score.\n', { publicCache: true });
            if (q.length > 200) return send(400, '# Search query too long\n\nQueries are at most 200 characters.\n');
            const rawLimit = parseInt(parsed.limit, 10);
            const limit = Math.min(10, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 10));
            const scopes = parsed.scopes ? String(parsed.scopes).split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10) : ['network', 'web'];
            if (!scopes.length || scopes.some((s) => !SCOPES.has(s))) return send(400, '# Search scopes are not valid\n\nUse scopes from network, mine, web and the vertical scopes.\n');
            let site = null;
            if (parsed.site != null && String(parsed.site).trim() !== '') {
                site = String(parsed.site).trim().toLowerCase();
                if (!SITE_RE.test(site)) return send(400, '# Invalid site filter\n\nsite must be a host name.\n');
            }
            const target = new URL(`${base}/api/v1/query`);
            target.searchParams.set('q', q);
            target.searchParams.set('scopes', scopes.join(','));
            target.searchParams.set('limit', String(limit));
            if (site) target.searchParams.set('site', site);
            if (parsed.freshness && ['any', 'day', 'week', 'month', 'year'].includes(String(parsed.freshness))) target.searchParams.set('freshness', String(parsed.freshness));
            const auth = req.headers && req.headers.authorization ? String(req.headers.authorization) : '';
            let upstream;
            try {
                upstream = await fetchImpl(target.href, {
                    method: 'GET', redirect: 'error',
                    headers: { Accept: 'application/json', ...(auth ? { Authorization: auth } : {}) },
                    signal: AbortSignal.timeout(Math.max(250, Number(timeoutMs) || 8000)),
                });
            } catch (err) {
                log.warn(`[agent-search] Search unavailable: ${err && err.message ? err.message : err}`);
                return send(503, '# Search is unavailable\n\nThe network index could not be read. Ask again in half a minute.\n', { retryAfter: 30 });
            }
            if (!upstream || !upstream.ok) {
                if (upstream && upstream.status === 400) return send(400, '# Search request refused\n\nThe query is not valid.\n');
                return send(503, '# Search is unavailable\n\nThe network index could not be read. Ask again in half a minute.\n', { retryAfter: 30 });
            }
            const answer = await upstream.json().catch(() => null);
            if (!answer || !Array.isArray(answer.results)) return send(503, '# Search is unavailable\n\nThe network index answered unexpectedly.\n', { retryAfter: 30 });
            const publicCache = !auth && req.method === 'GET';
            return send(200, searchMarkdown(q, answer.results.slice(0, limit)), { publicCache });
        } catch (err) {
            return next(err);
        }
    };
}

module.exports = { searchFacade, searchMarkdown, readRequest };
