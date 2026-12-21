'use strict';
/**
 * OpenVibe Terms seeding sources beyond the open-site list, Tools catalog and CURATED list
 * (plan-link-graph-1218 piece 2): product domains from OpenVibe.Contracts and each open site's published
 * documentation pages, read from that site's own /llms.txt docs list.
 *
 * The owner, 12-18: "links like this … Connect … actually link to the site that it's on, or Mac and Linux
 * installer link to a relevant installer, or Tailscale Funnel or Cloudflare Tunnel would link to a wiki article
 * on openvibe … all that stuff should be interconnected more."
 *
 * Product terms come from the manifest's name, host and tagline; a product that already has an open service site
 * is left to the site list, and operational/moved/closed addresses stay out. Docs terms keep only https pages on
 * the site's own host whose Markdown list entry links a published page under /docs, /documentation or /developers;
 * a slug-shaped label is skipped, labels never replace a term already in the registry, and each site keeps its
 * last good list when a refresh fails. One guarded request per open site, at most 256 KB and 3 s each, six at a
 * time, once an hour (server/index.js), never more terms than a small bounded list.
 */
const crypto = require('crypto');
const https = require('https');
const { safeLookup } = require('openvibe-shared/egress');

const DOCS_PER_SITE = 25;
const DOCS_SITES_MAX = 90;
const DOCS_BYTES_MAX = 256 * 1024;
const DOCS_TIMEOUT_MS = 3000;
const DOCS_AT_ONCE = 6;
const DOCS_LINES_MAX = 5000;
const DOCS_REFRESH_MS = 60 * 60_000;

const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);
const key = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const firstSentence = (s) => {
    const t = String(s || '').trim();
    const m = t.match(/^[\s\S]*?[.!?](?=\s|$)/);
    return (m ? m[0] : t).trim();
};
const plain = (s, n) => clip(String(s == null ? '' : s).replace(/[<>]/g, '').replace(/\s+/g, ' '), n);
// Generic docs-link titles ("The API", "For developers", "API docs", "Contracts") make noisy links across sites.
const GENERIC_DOC_LABEL = /^(?:(?:the\s+)?(?:api|docs?|developer|developers?|reference|service|services|contract|contracts|event|events|tool|tools|capabilit(?:y|ies)|sdk|guide|documentation|explorer)(?:\s+(?:docs?|guide|documentation|explorer|index|reference|developers?))?|for\s+developers?)$/i;

/** Product catalog entries as site terms: name, host, tagline and one line, only for real two-label product domains. */
function productTerms(products, listed) {
    const openHosts = new Set((Array.isArray(listed) ? listed : [])
        .filter((s) => s && s.status === 'open' && s.host)
        .map((s) => String(s.host).toLowerCase()));
    const seen = new Set();
    const out = [];
    for (const p of Array.isArray(products) ? products : []) {
        if (!p || typeof p !== 'object' || !p.domain || p.kind) continue;
        const domain = String(p.domain).toLowerCase();
        // Two labels only: operational network hosts (admin., auth., api., status., themes., realtime.) are not products.
        if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain) || domain.split('.').length !== 2) continue;
        if (openHosts.has(domain) || seen.has(domain)) continue;
        let url;
        try {
            const u = new URL(`https://${domain}/`);
            if (u.protocol !== 'https:' || u.username || u.password || u.hostname.toLowerCase() !== domain) continue;
            url = u.href;
        } catch { continue; }
        const label = clip(p.name || p.tld || domain, 80);
        if (!label || /[<>]/.test(label)) continue;
        const aliases = [];
        if (/^OpenVibe\./.test(label)) aliases.push(label.replace(/^OpenVibe\./, 'OpenVibe '));
        aliases.push(domain);
        const site = clip((p.relationships && p.relationships.service) || p.tld || domain, 40);
        const slug = String(p.tld || domain.replace(/\..*$/, '')).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || domain.replace(/\./g, '-');
        seen.add(domain);
        out.push({
            id: `product:${slug}`,
            label,
            aliases: [...new Set(aliases)].filter((a) => a && a !== label),
            url,
            summary: plain(p.tagline || firstSentence(p.description), 160),
            site,
            kind: 'site',
        });
    }
    return out;
}

/** Docs pages listed in one site's /llms.txt Markdown: same host, a .md twin under docs/documentation/developers. */
function parseDocLinks(markdown, site) {
    const host = String((site && site.host) || '').toLowerCase();
    if (!host || typeof markdown !== 'string') return [];
    const siteId = clip(site.id || host, 40);
    const out = [];
    const seenPath = new Set();
    const lines = markdown.split(/\r?\n/);
    let fence = null;   // an open ``` or ~~~ fence: examples inside it are not real links
    for (let i = 0; i < lines.length && i < DOCS_LINES_MAX && out.length < DOCS_PER_SITE; i++) {
        const line = lines[i];
        const fenceMark = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            if (fenceMark && fenceMark[1][0] === fence.char && fenceMark[1].length >= fence.len && !fenceMark[2].trim()) fence = null;
            continue;
        }
        if (fenceMark) { fence = { char: fenceMark[1][0], len: fenceMark[1].length }; continue; }
        if (line.length > 2000) continue;
        const m = /^\s*[-*]\s+\[([^\]]{1,120})\]\(([^)\s]+)\)(?:\s*[:—–-]\s*(.*))?\s*$/.exec(line);
        if (!m) continue;
        let u;
        try { u = new URL(m[2], `https://${host}/`); } catch { continue; }
        if (u.protocol !== 'https:' || u.username || u.password || u.hostname.toLowerCase() !== host) continue;
        if (!/\.md$/i.test(u.pathname)) continue;
        // Keep the literal path case and do not collapse a served /index page into its parent: docs paths are
        // case-sensitive and a site may serve both /docs.md and /docs/index.md as distinct pages.
        const path = u.pathname.replace(/\.md$/i, '') || '/';
        if (!/^\/(?:docs|documentation|developers)(?:\/|$)/i.test(path)) continue;
        if (!/^[a-z0-9/_-]+$/i.test(path) || /\.\./.test(path)) continue;
        if (seenPath.has(path)) continue;
        const label = clip(String(m[1]).replace(/[`*_]/g, '').replace(/\s+/g, ' '), 80).replace(/\s*\((?:developer )?docs?\)$/i, '').trim();
        if (label.length < 3 || /[<>]/.test(label)) continue;
        // A site's own slug list ("whip") and generic titles ("The API", "For developers") are not readable terms;
        // a titled entry for the same page wins.
        if (!/\s/.test(label) || /^[a-z0-9][a-z0-9-]*$/.test(label) || GENERIC_DOC_LABEL.test(label)) continue;
        const slug = path.replace(/^\/+/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'index';
        // Distinct paths need distinct ids even when their readable slugs collide (nested vs hyphenated, a long
        // shared prefix, or case-distinct paths): a short hash of the exact case-sensitive path keeps the id
        // injective. Only the same path (ignoring its #fragment) is a genuine alias and deduped.
        const pathHash = crypto.createHash('sha256').update(path).digest('hex').slice(0, 10);
        const hash = /^#[A-Za-z0-9_-]+$/.test(u.hash || '') ? u.hash : '';
        const summary = plain(m[3], 160) || `Documentation on ${host}`;
        seenPath.add(path);
        out.push({ id: `docs:${siteId}:${slug}-${pathHash}`, label, aliases: [], url: `https://${host}${path}${hash}`, summary, site: siteId, kind: 'page' });
    }
    return out;
}

/** A 200 HTML maintenance page is not a valid docs listing: reject it so the site's last good terms stay. */
function validDocsListing(text) {
    const s = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    if (s.includes('\u0000')) return false;
    if (/^\s*<(?:!doctype\s+html\b|html\b|head\b|body\b|title\b|meta\b|h[1-6]\b|p\b|div\b|main\b|section\b|center\b|script\b|style\b)/i.test(s)) return false;
    return !/(?:<!doctype\s+html\b|<html[\s>]|<\/html>|<head[\s>]|<\/head>|<body[\s>]|<\/body>)/i.test(s.slice(0, 4096));
}

/** One guarded https GET (fixed open-site hosts, safe lookup, no redirects, bounded bytes and time). */
function guardedGet(rawUrl, { timeoutMs = DOCS_TIMEOUT_MS, maxBytes = DOCS_BYTES_MAX, request = https.request, lookup = safeLookup } = {}) {
    return new Promise((resolve, reject) => {
        let u;
        try { u = new URL(rawUrl); } catch (e) { return reject(e); }
        if (u.protocol !== 'https:') return reject(new Error('docs URL must use https'));
        let settled = false;
        let timer = null;
        const done = (err, value) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (err) reject(err); else resolve(value);
        };
        const req = request(u, { method: 'GET', headers: { accept: 'text/plain', 'user-agent': 'OpenVibe-Terms/1.0' }, lookup, agent: false }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400) { res.destroy(); return done(new Error('redirect refused')); }
            if (res.statusCode !== 200) { res.resume(); return done(new Error(`status ${res.statusCode}`)); }
            const type = String((res.headers && res.headers['content-type']) || '');
            if (/^\s*text\/html\b/i.test(type)) { res.destroy(); return done(new Error('HTML response')); }
            const chunks = [];
            let size = 0;
            res.on('data', (chunk) => {
                size += chunk.length;
                if (size > maxBytes) { res.destroy(); return done(new Error('response too large')); }
                chunks.push(chunk);
            });
            res.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')));
            res.on('error', done);
        });
        timer = setTimeout(() => { req.destroy(); done(Object.assign(new Error('request deadline exceeded'), { code: 'ETIMEDOUT' })); }, timeoutMs);
        if (timer.unref) timer.unref();
        req.on('error', done);
        req.end();
    });
}

async function eachLimit(items, limit, fn) {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const i = next++;
            await fn(items[i], i);
        }
    });
    await Promise.all(workers);
}

/**
 * Docs seeding source: keeps the last good list per site, refreshes all open sites at most DOCS_SITES_MAX with a
 * bounded parallel fetch, and hands the registry a stable snapshot. `fetchImpl` lets tests replace the transport.
 */
function createDocsSource({ sites, fetchImpl = null, now = () => Date.now(), log = console, timeoutMs = DOCS_TIMEOUT_MS, maxBytes = DOCS_BYTES_MAX, enabled = true } = {}) {
    const byHost = new Map();
    let snapshot = [];
    let inflight = null;
    let lastAt = 0;
    let lastWarn = 0;
    const siteList = () => {
        const list = typeof sites === 'function' ? sites() : sites;
        return (Array.isArray(list) ? list : [])
            .filter((s) => s && s.status === 'open' && s.host)
            .slice(0, DOCS_SITES_MAX);
    };
    const read = fetchImpl ? async (url) => {
        const res = await fetchImpl(url, { headers: { accept: 'text/plain' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (!res || res.status !== 200) throw new Error(`status ${res && res.status}`);
        const type = res.headers && typeof res.headers.get === 'function' ? String(res.headers.get('content-type') || '') : '';
        if (/^\s*text\/html\b/i.test(type)) throw new Error('HTML response');
        const text = String(await res.text());
        if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response too large');
        if (!validDocsListing(text)) throw new Error('invalid docs listing');
        return text;
    } : async (url) => {
        const text = await guardedGet(url, { timeoutMs, maxBytes });
        if (!validDocsListing(text)) throw new Error('invalid docs listing');
        return text;
    };
    async function refresh() {
        if (!enabled) return snapshot;
        if (inflight) return inflight;
        inflight = (async () => {
            const list = siteList();
            let ok = 0;
            let failed = 0;
            await eachLimit(list, DOCS_AT_ONCE, async (site) => {
                const host = String(site.host).toLowerCase();
                try {
                    const text = await read(`https://${host}/llms.txt`);
                    byHost.set(host, parseDocLinks(text, { ...site, host }));
                    ok += 1;
                } catch {
                    failed += 1;
                    if (!byHost.has(host)) byHost.set(host, []);
                }
            });
            const keep = new Set(list.map((s) => String(s.host).toLowerCase()));
            for (const host of [...byHost.keys()]) if (!keep.has(host)) byHost.delete(host);
            snapshot = list.flatMap((site) => byHost.get(String(site.host).toLowerCase()) || []);
            lastAt = now();
            const at = now();
            if (failed && (!lastWarn || at - lastWarn > DOCS_REFRESH_MS)) {
                lastWarn = at;
                if (log && typeof log.warn === 'function') log.warn(`[terms] docs: ${ok}/${list.length} sites answered, ${failed} kept their last terms`);
            }
            return snapshot;
        })();
        try { return await inflight; } finally { inflight = null; }
    }
    return {
        enabled: !!enabled,
        refresh,
        terms: () => snapshot,
        status: () => ({ at: lastAt, sites: byHost.size, terms: snapshot.length }),
    };
}

module.exports = {
    productTerms, parseDocLinks, createDocsSource, guardedGet,
    DOCS_PER_SITE, DOCS_SITES_MAX, DOCS_BYTES_MAX, DOCS_TIMEOUT_MS, DOCS_AT_ONCE, DOCS_REFRESH_MS,
};
