'use strict';
const pageLinks = require('../frame/page-links');

// The network's share card (SEO-21): link previews of this page show it, as the home and legal pages do.
const SHARE_CARD = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared');
const cache = require('openvibe-shared/cache-policy');
/**
 * What shipped, network-wide (roadmap WS-A):
 *
 *   GET /api/v1/changelog?service=&limit=&before=   cached proxy of OpenVibe.Blog's network changelog
 *       (its public /api/v1/changelog), so every OpenVibe site's shared "shipped" widget reads it from
 *       openvibe.network, which each site's CSP already allows. CORS *, 60 s cache, stale on failure.
 *       It also carries latest_devblog: the newest devblog for the requested service (network-wide
 *       without one) as the "What's new" card's lead — null when Blog cannot answer, never failing the
 *       changelog itself.
 *   GET /updates[?site=<id|host>]                  the whole network's update log: server-rendered
 *       first page (useful without JavaScript), then openvibe-shared/shipped.js's log view (days,
 *       "Load more", a filter per site, the Patch notes posts).
 */
const express = require('express');
const boost = require('../boost');
const shipped = require('openvibe-shared/shipped');

const TTL_MS = 60 * 1000;
const MAX_KEYS = 300;
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SERVICE_RE = /^[a-z][a-z0-9-]{1,39}$/;
const CURSOR_RE = /^[A-Za-z0-9_-]{1,120}$/;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const https = (v) => (typeof v === 'string' && /^https:\/\//.test(v) ? v : null);

/** Blog's devblog item → the "What's new" card's lead: text capped, only https URLs. Blog sends the figure as
 *  its art ({ mediaId, url }), or already as a URL. */
function devblogLead(post) {
    if (!post || typeof post !== 'object') return null;
    const figure = post.figure && typeof post.figure === 'object' ? post.figure.url : post.figure;
    return {
        title: text(post.title, 200),
        summary: text(post.summary, 400),
        figure: https(figure),
        url: https(post.url),
        published_at: typeof post.published_at === 'string' && post.published_at ? post.published_at : null,
    };
}

function createUpdatesRoutes({ blogUrl = 'http://127.0.0.1:4810', release = null, fetchImpl = globalThis.fetch, now = () => Date.now(), log = console } = {}) {
    const base = String(blogUrl).replace(/\/+$/, '');
    const feedCache = new Map();   // key -> { at, body }

    function serviceOf(q) {
        return q && q.service && SERVICE_RE.test(String(q.service)) ? String(q.service) : null;
    }

    function queryOf(q) {
        const out = new URLSearchParams();
        const service = serviceOf(q);
        if (service) out.set('service', service);
        if (['new', 'better', 'fixed'].includes(String(q.kind || ''))) out.set('kind', String(q.kind));
        const n = parseInt(q.limit, 10);
        out.set('limit', String(Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : 20));
        if (q.before && CURSOR_RE.test(String(q.before))) out.set('before', String(q.before));
        return out.toString();
    }

    /**
     * One Blog call, cached for TTL_MS like the changelog. A failure never rejects: the changelog falls back
     * to its stale copy (its widget keeps the list), while the devblog lead is null — a card, not the log, so
     * sites never show a stale "What's new".
     */
    async function readBlog(key, path, { label, staleOnFailure }) {
        const hit = feedCache.get(key);
        if (hit && now() - hit.at < TTL_MS) return hit.body;
        try {
            const res = await fetchImpl(`${base}${path}`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) });
            if (!res.ok) throw new Error(`blog answered ${res.status}`);
            const body = await res.json();
            if (feedCache.size >= MAX_KEYS) feedCache.delete(feedCache.keys().next().value);
            feedCache.set(key, { at: now(), body });
            return body;
        } catch (err) {
            if (log && log.warn) log.warn(`[updates] ${label} unavailable: ${err.message}`);
            return staleOnFailure && hit ? hit.body : null;
        }
    }

    /** The feed for a normalised query string: fresh from cache, else Blog, else stale, else null. */
    function feed(qs) {
        return readBlog(qs, `/api/v1/changelog?${qs}`, { label: 'changelog', staleOnFailure: true });
    }

    /** The newest published devblog for a service (network-wide without one): null when Blog cannot answer. */
    async function latestDevblog(service) {
        try {
            const q = new URLSearchParams();
            if (service) q.set('service', service);
            q.set('limit', '1');
            const body = await readBlog(`devblogs:${service || ''}`, `/api/v1/devblogs?${q}`, { label: 'devblog list', staleOnFailure: false });
            return devblogLead(body && Array.isArray(body.posts) ? body.posts[0] : null);
        } catch (err) {
            if (log && log.warn) log.warn(`[updates] devblog list unavailable: ${err.message}`);
            return null;
        }
    }

    const r = express.Router();
    r.get('/api/v1/changelog', async (req, res) => {
        res.set('Access-Control-Allow-Origin', '*');
        const [body, latest] = await Promise.all([feed(queryOf(req.query)), latestDevblog(serviceOf(req.query))]);
        if (!body) return res.status(502).set('Cache-Control', 'no-store').json({ error: 'changelog_unavailable', detail: 'The network changelog could not be read just now.' });
        res.set('Cache-Control', 'public, max-age=60').json({ ...body, latest_devblog: latest });
    });
    r.options('/api/v1/changelog', (_req, res) => res.set('Access-Control-Allow-Origin', '*').set('Access-Control-Allow-Methods', 'GET').set('Access-Control-Max-Age', '86400').status(204).end());

    r.get('/updates', async (req, res) => {
        const asked = String(req.query.site || '').toLowerCase().trim();
        const site = serviceFor(asked);
        const body = await feed(queryOf({ service: site, limit: 50 }));
        res.set('Content-Type', 'text/html; charset=utf-8').set('Cache-Control', cache.htmlHeaders({ maxAge: 60 }));
        // The unfiltered log is the page; a per-site view is a filter of it (followed, not indexed).
        if (asked) res.set('X-Robots-Tag', 'noindex, follow');
        res.send(renderPage({ site, filtered: Boolean(asked), body, releaseId: release && release.release }));
    });
    return { router: r, feed, queryOf };
}

const SITES = ['live', 'network', 'tools', 'media', 'community', 'space', 'chat', 'games', 'blog', 'wiki', 'news', 'reviews', 'deals', 'coupons', 'trade', 'codes', 'services', 'host', 'ai', 'search', 'sources', 'events', 'billing', 'tips', 'vip', 'openre', 'bot', 'actor', 'food', 'help', 'work', 'quest', 'rent', 'watch', 'media-hub', 'inventory', 'play', 'zone', 'sites'];
const NAMES = { ai: 'AI', vip: 'VIP', openre: 'OpenRe.Stream' };
const nameOf = (id) => NAMES[id] || (id ? id.charAt(0).toUpperCase() + id.slice(1) : '');

/** A registry id from an id or a hostname (openvibe.wiki → wiki, pdf.openvibe.tools → tools). */
function serviceFor(v) {
    const s = String(v || '').toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
    if (!s) return null;
    if (SITES.includes(s)) return s;
    if (/(^|\.)openre\.stream$/.test(s)) return 'openre';
    if (/(^|\.)openvibe\.tools$/.test(s)) return 'tools';
    if (/(^|\.)openvibe\.network$/.test(s)) { const sub = s.replace(/\.?openvibe\.network$/, ''); return SITES.includes(sub) ? sub : 'network'; }
    const m = /(?:^|\.)openvibe\.([a-z]+)$/.exec(s);
    return m && SITES.includes(m[1]) ? m[1] : null;
}

function renderPage({ site, filtered, body, releaseId = '' }) {
    const entries = (body && Array.isArray(body.entries)) ? body.entries : [];
    const posts = (body && Array.isArray(body.posts)) ? body.posts.filter((p) => /^https:\/\//.test(p.url || '')) : [];
    const title = site ? `What shipped on OpenVibe.${nameOf(site)}` : 'What shipped across OpenVibe';
    const days = [];
    for (const e of entries) {
        const d = String(e.deployed_at || '').slice(0, 10);
        if (!days.length || days[days.length - 1].day !== d) days.push({ day: d, list: [] });
        days[days.length - 1].list.push(e);
    }
    // One commit; the OpenVibers account every commit shares is not named on each row.
    const hhmm = (e) => String(e.deployed_at || '').slice(11, 16);
    const row = (e, showSite) => { const repo = String(e.repo || '').split('/').pop(); const sha = String(e.sha || ''); const commit = repo && /^[A-Za-z0-9_.-]+$/.test(repo) && /^[0-9a-f]{7,40}$/i.test(sha) ? `https://git.openvibe.codes/OpenVibers/${repo}/commit/${sha}` : e.url; return `<div class="ov-shipped-entry">${/^https:\/\//.test(commit || '') ? `<a class="ov-shipped-hash" href="${esc(commit)}" rel="noopener">${esc(e.short || sha.slice(0, 7))}</a>` : ''}${showSite ? `<span class="ov-shipped-site">${esc(nameOf(e.service))}</span>` : ''}<span class="ov-shipped-text">${esc(e.subject)}</span><span class="ov-shipped-meta">${esc(e.author && e.author !== 'OpenVibers' ? `${e.author} · ` : '')}${esc(hhmm(e))} UTC</span></div>`; };
    // The same change on many sites is one row (a pin round was thirty identical lines), grouped exactly as
    // openvibe-shared/shipped.js groups the page once its script runs.
    const groupHtml = (g) => {
        if (g.entries.length === 1) return row(g.entries[0], !site);
        const names = [...new Set(g.entries.map((e) => e.service))].map(nameOf);
        const notes = shipped.groupNotes(g);
        const first = hhmm(g.entries[g.entries.length - 1]), last = hhmm(g.entries[0]);
        return `<div class="ov-shipped-entry ov-shipped-group"><span class="ov-shipped-count">${names.length}</span><span class="ov-shipped-text">${esc(shipped.groupTitle(g))}${notes ? ` <a class="ov-shipped-notes" href="${esc(notes)}" rel="noopener">What's in it</a>` : ''}</span><span class="ov-shipped-meta">${esc(first === last ? last : `${first}–${last}`)} UTC</span><details class="ov-shipped-fold"><summary>${esc(names.length > 7 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', '))}</summary><div class="ov-shipped-entries">${g.entries.map((e) => row(e, true)).join('')}</div></details></div>`;
    };
    const dayHtml = days.map((g) => `<section class="ov-shipped-day"><h3>${esc(g.day)}</h3><div class="ov-shipped-entries">${shipped.groupEntries(g.list).map(groupHtml).join('')}</div></section>`).join('\n');
    const postsHtml = posts.length ? `<aside class="ov-shipped-posts"><h3>Patch notes</h3><ul>${posts.map((p) => `<li><a href="${esc(p.url)}">${esc(p.title || 'Patch notes')}</a>${p.published_at ? ` <small>${esc(String(p.published_at).slice(0, 10))}</small>` : ''}</li>`).join('')}</ul></aside>` : '';
    // The no-JS site filter (links): inside the shipped mount, so shipped.js's own filter bar replaces it rather than
    // adding a second row.
    const chips = `<nav class="up-sites" aria-label="Sites"><a href="/updates"${site ? '' : ' aria-current="page"'}>Everything</a>${SITES.filter((s) => s !== 'sites').map((s) => `<a href="/updates?site=${s}"${site === s ? ' aria-current="page"' : ''}>${esc(nameOf(s))}</a>`).join('')}</nav>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · OpenVibe.Network</title>
<meta name="description" content="Every change deployed to the OpenVibe network, newest first: each site's commits as they ship, and the Patch notes posts that gather them.">
<meta property="og:title" content="${esc(title)} · OpenVibe.Network"><meta property="og:description" content="Every change deployed to the OpenVibe network, newest first."><meta property="og:url" content="https://openvibe.network/updates"><meta property="og:type" content="website"><meta property="og:site_name" content="OpenVibe.Network"><meta property="og:image" content="${SHARE_CARD}"><meta property="og:image:alt" content="OpenVibe.Network: one account for every OpenVibe site"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${SHARE_CARD}">
<link rel="canonical" href="https://openvibe.network/updates${filtered && site ? `?site=${esc(site)}` : ''}">
${filtered ? '<meta name="robots" content="noindex, follow">' : ''}
<link rel="alternate" type="application/json" href="/api/v1/changelog${site ? `?service=${esc(site)}` : ''}">
${boost.meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<script src="/shared/theme-loader.js" defer></script>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--border:#1f2d47;--accent:#3b82f6;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
a{color:var(--accent)}
.up{max-width:960px;margin:0 auto;padding:24px 16px 40px}
.up h1{font-size:clamp(1.5rem,4vw,2rem);margin:.2em 0 .3em}.up .lede{color:var(--text-secondary);margin:0 0 18px;line-height:1.55}
.up-sites{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 18px}.up-sites a{font-size:.8rem;padding:4px 12px;border-radius:999px;border:1px solid var(--border);color:var(--text-secondary);text-decoration:none}
.up-sites a[aria-current]{background:var(--accent-strong,#1d4ed8);border-color:var(--accent-strong,#1d4ed8);color:var(--on-accent-strong,#fff)}
.ov-shipped-day h3{font-size:.95rem;color:var(--text-secondary);border-bottom:1px solid var(--border);padding-bottom:8px;margin:18px 0 4px}
.ov-shipped-entry{display:flex;gap:10px;align-items:baseline;padding:8px 12px;flex-wrap:wrap}.ov-shipped-text{flex:1;min-width:0;overflow-wrap:anywhere}
.ov-shipped-meta{font-size:.75rem;color:var(--text-secondary)}.ov-shipped-hash{font-family:ui-monospace,monospace;font-size:.8rem}
.ov-shipped-site{font-size:.72rem;font-weight:700;padding:.05rem .45rem;border-radius:999px;background:rgba(59,130,246,.16)}
.ov-shipped-count{flex:none;min-width:2em;text-align:center;font-size:.72rem;font-weight:800;padding:.12rem .45rem;border-radius:999px;background:rgba(59,130,246,.22)}
.ov-shipped-notes{font-size:.82rem;font-weight:600;text-decoration:none;white-space:nowrap}
.ov-shipped-fold{flex-basis:100%;min-width:0;font-size:.82rem;color:var(--text-secondary)}.ov-shipped-fold summary{cursor:pointer;padding:3px 0}
.ov-shipped-fold .ov-shipped-entries{margin:4px 0 2px;padding-left:10px;border-left:2px solid var(--border)}
@media (pointer:coarse){
[data-ov-shipped] .ov-shipped-bar{row-gap:24px}
[data-ov-shipped] .ov-shipped-kinds{margin-top:24px}
[data-ov-shipped] .ov-shipped-bar .ov-shipped-chip{position:relative}
[data-ov-shipped] .ov-shipped-bar .ov-shipped-chip::after{content:'';position:absolute;left:0;right:0;top:-11px;bottom:-11px}
}
</style>
</head>
<body>
<div id="navbar-mount"></div>
${require('openvibe-shared/frame').noscriptNav({ name: 'OpenVibe.Network', links: [{ label: 'Updates', href: '/updates' }, { label: 'Status', href: '/status' }] })}
<main class="up" id="main">
<h1>${esc(title)}</h1>
<p class="lede">Every change deployed to OpenVibe, newest first. Each line is a commit from the <a href="https://git.openvibe.codes/OpenVibers">OpenVibers repositories</a>, linked to the change itself. When enough have gathered, or a large feature lands, they are written up as <a href="https://openvibe.blog/@openvibe">Patch notes on openvibe.blog</a>. JSON: <a href="/api/v1/changelog"><code>/api/v1/changelog</code></a>.</p>
<div data-ov-shipped="log" data-service="${esc(site || '')}" data-limit="50">
${chips}
${postsHtml}
${dayHtml || '<p class="ov-shipped-empty">The update history could not be loaded just now.</p>'}
</div>
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact', updates: '/updates' })}
<script src="/shared/navbar.js" defer></script>
<script src="/js/account-safety.js" defer></script>
<script src="/shared/shipped.js" defer></script>
${boost.SCRIPT}
<script>document.addEventListener('ov:boost:load',function(){if(window.OpenVibeShipped)OpenVibeShipped.scan(document.getElementById('main'));});</script>
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:location.origin,links:${JSON.stringify(pageLinks.NETWORK)}});}catch(e){}});</script>
</body>
</html>`;
}

module.exports = { createUpdatesRoutes, serviceFor, renderPage };
