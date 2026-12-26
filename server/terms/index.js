'use strict';
/**
 * OpenVibe Terms: the registry behind the network's links (plan-link-graph-1218, piece 2).
 *
 * The owner, 12-18: "links like this … Connect … actually link to the site that it's on, or Mac and Linux installer link
 * to a relevant installer, or Tailscale Funnel or Cloudflare Tunnel would link to a wiki article on openvibe … all that
 * stuff should be interconnected more … modular, SDK, API enabled."
 *
 * A term is something OpenVibe has a page for. The registry is built in memory from what Network already knows and
 * rebuilt when that changes: every open site (its OpenVibe.<Name>, "OpenVibe <Name>" and host), every tool in the Tools
 * catalog (multi-word names only: a one-word tool name is too often an ordinary word), the features and pages listed in
 * CURATED below, and every concept whose term request has been answered with an OpenVibe page (OpenVibe.Wiki, piece 3).
 * OpenVibe.Wiki articles handed in as `wiki` (seeds.wikiTerms: public titles, redirect titles as aliases) join after
 * those and before harvested docs pages; nothing hands them in yet, so production serves no Wiki article terms.
 * openvibe-shared/ov-terms.js links them; this serves them.
 *
 *   GET  /api/v1/terms                 { version, terms: [{ id, label, aliases, url, summary, site, kind, sameAs? }] }
 *                                      public, CORS *, ETag = version, kept 5 minutes
 *   GET  /api/v1/terms/:id             one term
 *   POST /api/v1/terms/request         { name, context_url? } a concept that needs a page (signed in; 30 a day each)
 *   GET  /api/v1/terms/requests        the open requests, most asked first (public: names only)
 *   POST /api/v1/terms/requests/done   { name, url, summary? } OpenVibe.Wiki answers one (staff or the Wiki service)
 *   POST /api/v1/terms/mentions        { mentions: [{ term_id, url, revision, title? }] } a linking site records where
 *                                      it linked a term (the page's site comes from its URL; staff/service only,
 *                                      one transaction per batch, bounded per caller per day;
 *                                      matching stays in shared ov-terms; a service-token capability is the
 *                                      follow-up once Contracts registers it); a page its publisher withdrew
 *                                      through discovery is refused ({ withdrawn: n }), and so is a report from a
 *                                      revision older than the page's public head or its stored row ({ stale: n })
 *   GET  /api/v1/terms/:id             one term, with backlinks (the pages that mentioned it, newest first, never
 *                                      a withdrawn one; backlinks_unavailable when the read failed)
 *
 * Never a person: a request that looks like a username or a person's name is refused. Never a private identifier: a
 * request is read in its NFKC safety form, so a full-width email, IP or domain is refused like its ASCII spelling, a
 * middle dot or a two-dot leader reads as a dot (10·0·0·1, 10‥0‥0‥1), and a host under any top-level domain is a domain.
 * Every field is a JSON string (or absent where it is optional): a number, an array or an object is refused, never
 * turned into text.
 *
 * Bounded (plan 197): the sites that read this list refuse a whole reply that is too large or too long
 * (openvibe-shared/ov-terms-linker: 2 MiB, 10,000 terms) and drop a term whose fields are too long (OpenVibe.Live's
 * glossary: 500-character URLs). So the registry stays well inside the strictest of them (LIMITS): each term's fields
 * are bounded or the term is left out, answered concepts are capped (most asked kept), and the list is cut from its
 * end, so curated features, sites, products, tools and answered concepts are kept before harvested docs pages.
 */
const crypto = require('crypto');
const express = require('express');
const seeds = require('./seeds');

// Features and pages worth a link wherever they are named. Every URL was checked 12-18.
const CURATED = [
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port on your computer with the people you pick', site: 'connect', kind: 'feature' },
    { id: 'link-app', label: 'OpenVibe Link', aliases: ['the Link app', 'Link app'], url: 'https://openvibe.link/', summary: 'Your computers, phones and robots, joined to your account', site: 'link', kind: 'feature' },
    { id: 'link-download', label: 'the Link installer', aliases: ['Mac and Linux installer', 'Windows installer', 'Link installer', 'install OpenVibe Link'], url: 'https://openvibe.network/download', summary: 'Download OpenVibe Link for Windows, Mac and Linux', site: 'network', kind: 'page' },
    { id: 'whip', label: 'WHIP ingest', aliases: ['WHIP'], url: 'https://openvibe.live/docs/whip', summary: 'Publish a stream to OpenVibe.Live with WHIP', site: 'live', kind: 'page' },
    { id: 'go-live-browser', label: 'go live from your browser', aliases: ['go live in your browser', 'going live from a browser'], url: 'https://openvibe.live/docs/go-live-in-your-browser', summary: 'No OBS, no downloads, no follower minimum', site: 'live', kind: 'page' },
    { id: 'agent-streams', label: 'agent streams', aliases: ['agent stream'], url: 'https://openvibe.live/docs/agent-streams', summary: 'Streams an AI agent runs', site: 'live', kind: 'page' },
    { id: 'rundown', label: 'The Rundown', url: 'https://openvibe.live/docs/rundown', summary: 'What streamers talked about, written up from their speech', site: 'live', kind: 'page' },
    { id: 'restreaming', label: 'restreaming', aliases: ['restream to Twitch', 'restream to YouTube'], url: 'https://openvibe.live/docs/restreaming', summary: 'Go live once, stream everywhere', site: 'live', kind: 'page' },
    { id: 'vods-clips', label: 'VODs and clips', aliases: ['VODs', 'clips and VODs'], url: 'https://openvibe.live/docs/vods-and-clips', summary: 'Recordings and clips of every stream', site: 'live', kind: 'page' },
    { id: 'api-tokens', label: 'API tokens', aliases: ['API token'], url: 'https://openvibe.live/docs/api-tokens', summary: 'Tokens for bots and integrations', site: 'live', kind: 'page' },
    { id: 'how-it-works', label: 'How OpenVibe works', aliases: ['How it works page'], url: 'https://openvibe.network/how-it-works', summary: 'Where OpenVibe runs and what a page does on your device', site: 'network', kind: 'page' },
    { id: 'machine-list', label: 'public machine list', aliases: ['official nodes', 'official machines', 'community machines', 'community computers'], url: 'https://openvibe.network/how-it-works#where-openvibe-runs', summary: 'Every machine that does work for other people', site: 'network', kind: 'page' },
    { id: 'all-sites', label: 'every OpenVibe site', aliases: ['all OpenVibe sites'], url: 'https://openvibe.network/sites', summary: 'Every site, grouped by what you came to do', site: 'network', kind: 'page' },
    // External concepts: authoritative documentation pages, never OpenVibe property; they only need a link and one sourced line.
    { id: 'oauth2', label: 'OAuth 2.0', aliases: ['OAuth'], url: 'https://www.rfc-editor.org/rfc/rfc6749', summary: 'An open standard for letting a person sign in to a site without giving it their password', site: 'external', kind: 'concept' },
    { id: 'webauthn', label: 'WebAuthn', aliases: ['passkeys', 'passkey'], url: 'https://www.w3.org/TR/webauthn-2/', summary: 'The web standard for signing in with a passkey or a security key', site: 'external', kind: 'concept' },
    { id: 'webrtc', label: 'WebRTC', aliases: [], url: 'https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API', summary: 'The browser standard for live audio, video and data between people', site: 'external', kind: 'concept' },
    { id: 'hls', label: 'HLS', aliases: ['HTTP Live Streaming'], url: 'https://www.rfc-editor.org/rfc/rfc8216', summary: 'The segmented HTTP video format a player follows through a playlist', site: 'external', kind: 'concept' },
    { id: 'json-ld', label: 'JSON-LD', aliases: [], url: 'https://www.w3.org/TR/json-ld11/', summary: 'A way to write linked data as JSON so a page is readable as structured facts', site: 'external', kind: 'concept' },
    { id: 'llms-txt', label: 'llms.txt', aliases: [], url: 'https://llmstxt.org/', summary: 'A plain-text index a site publishes for AI agents at /llms.txt', site: 'external', kind: 'concept' },
    { id: 'activitypub', label: 'ActivityPub', aliases: [], url: 'https://www.w3.org/TR/activitypub/', summary: 'The open protocol for sharing posts between independently run social servers', site: 'external', kind: 'concept' },
    { id: 'rss', label: 'RSS', aliases: ['RSS feed'], url: 'https://www.rssboard.org/rss-specification', summary: 'An XML feed format for subscribing to a site\'s new items', site: 'external', kind: 'concept' },
    { id: 'webp', label: 'WebP', aliases: [], url: 'https://developers.google.com/speed/webp', summary: 'An image format for photos and screenshots on the web', site: 'external', kind: 'concept' },
    { id: 'avif', label: 'AVIF', aliases: [], url: 'https://aomediacodec.github.io/av1-avif/', summary: 'An image format built on AV1 video compression', site: 'external', kind: 'concept' },
    { id: 'json-schema', label: 'JSON Schema', aliases: [], url: 'https://json-schema.org/', summary: 'A shared vocabulary for describing and validating JSON documents', site: 'external', kind: 'concept' },
];

// Half of what the shared reader accepts, and the field lengths of the strictest site reader.
const LIMITS = Object.freeze({ terms: 5000, bytes: 1024 * 1024, answered: 2000, aliases: 32,
    id: 120, label: 120, alias: 120, url: 500, summary: 240, site: 40, kind: 40 });

const ONE_WORD_OK = (s) => /\s/.test(s);
const https = (u) => (/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s"<>]*)?$/i.test(String(u || '')) ? String(u) : null);
const key = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
const clip = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, n);

/** The term as served: known fields only, each within LIMITS; null when its id, label or URL is too long to keep. */
function bounded(t) {
    if (!t || typeof t !== 'object') return null;
    const id = typeof t.id === 'string' ? t.id : '';
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    const url = https(t.url);
    if (!id || id.length > LIMITS.id || !label || label.length > LIMITS.label || !url || url.length > LIMITS.url) return null;
    const aliases = (Array.isArray(t.aliases) ? t.aliases : [])
        .filter((a) => typeof a === 'string' && a.trim() && a.length <= LIMITS.alias).slice(0, LIMITS.aliases);
    const out = { id, label, aliases, url, summary: clip(t.summary, LIMITS.summary), site: clip(t.site, LIMITS.site), kind: clip(t.kind, LIMITS.kind) };
    const sameAs = https(t.sameAs);
    if (sameAs && sameAs.length <= LIMITS.url) out.sameAs = sameAs;
    if (t.bareStart === true) out.bareStart = true;
    return out;
}

/** Keep terms in order until the count or the reply's size would pass LIMITS. */
function withinLimits(terms) {
    const kept = [];
    let bytes = 100;   // the reply's envelope: {"version":"…","count":N,"terms":[]}
    for (const t of terms) {
        if (kept.length >= LIMITS.terms) break;
        bytes += Buffer.byteLength(JSON.stringify(t)) + 1;
        if (bytes > LIMITS.bytes) break;
        kept.push(t);
    }
    return kept;
}

function siteTerms(listed) {
    return (listed || []).filter((s) => s && s.status === 'open' && s.host).map((s) => {
        const name = String(s.name || s.id);
        return { id: `site:${s.id}`, label: `OpenVibe.${name}`, aliases: [`OpenVibe ${name}`, s.host].filter((a) => a && a !== `OpenVibe.${name}`),
            url: `https://${s.host}/`, summary: clip(s.tagline || s.what, 160), site: s.id, kind: 'site' };
    });
}

function toolTerms(catalog) {
    const tools = (catalog && Array.isArray(catalog.tools)) ? catalog.tools.slice(0, LIMITS.terms) : [];
    return tools.filter((t) => t && t.name && ONE_WORD_OK(t.name)).map((t) => {
        const host = t.hosts && (t.hosts.canonical || t.hosts.short);
        const url = https(t.url) || (host ? `https://${host}/` : null);
        return url ? { id: `tool:${t.id}`, label: clip(t.name, 80), aliases: [], url, summary: clip(t.tagline, 160), site: 'tools', kind: 'tool' } : null;
    }).filter(Boolean);
}

/** A request must be a concept: two to five words or one word with a capital or digit, no @, no URL, not a known name. */
function conceptName(raw) {
    if (typeof raw !== 'string') return null;   // ['A B'], 12345 or { toString } would pass once made text
    const name = clip(raw, 80).replace(/\s+/g, ' ');
    if (name.length < 3 || /[@<>{}\\]|https?:|\.\w{2,}\//i.test(name)) return null;
    const words = name.split(' ');
    if (words.length > 5) return null;
    if (words.length === 1 && !/[A-Z0-9]/.test(name)) return null;
    return name;
}

/** Private identifiers and data that must never enter the public request list or the unknown-term queue. */
const PRIVATE_ID_PATTERNS = [
    /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i,                       // email address
    /\b\d{1,3}(?:\.\d{1,3}){3}\b/,                                      // IPv4 address
    /\b(?:[a-f0-9]{1,4}:){2,}[a-f0-9]{1,4}\b/i,                         // IPv6 address
    /\bwww\.[a-z0-9-]+/i,                                               // bare www host
    /\bhttps?:\/\//i,                                                   // URL
    // Any host name, not only a list of top-level domains (example.shop, example.online, 例子.中国, example.xn--p1ai);
    // a few file suffixes that are no top-level domain stay concepts (Node.js, Vue.js).
    /(?<![\p{L}\p{N}_-])[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.(?:xn--[a-z0-9-]+|(?!(?:js|ts|jsx|tsx|mjs|cjs|json|ya?ml|toml|txt)(?![\p{L}\p{N}_-]))\p{L}{2,63})(?![\p{L}\p{N}_-])/iu,
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, // UUID
    /\b(?:usr|obj|chn|msg|tok|run|prj|app|bea|sk|pk|rk|gh[sopur]|AKIA|AIza)[_-][A-Za-z0-9_-]{6,}\b/, // ids/tokens/keys
    /\b[a-f0-9]{24,}\b/i,                                               // long hex hash/token
    /(^|\s)(?:~\/|\/?(?:home|Users|etc|var|tmp|private)\/|\b[A-Za-z]:\\)/, // file path
    /^\+?[()\d][\d ()-]{6,}$/,                                         // phone-like string
];
/**
 * The form the safety checks read: NFKC (full-width ＠ ． and digits become ASCII), invisible format characters
 * dropped, the ideographic full stop NFKC keeps read as a dot, dash lookalikes as '-'.
 */
const safetyForm = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\u3002/g, '.').replace(/[\u2010-\u2015\u2212]/g, '-');
/** Characters NFKC keeps that a reader still takes for a dot: middle dots, bullets, dot operators, other scripts' full stops. */
const DOT_LOOKALIKES = /[\u00b7\u0387\u06d4\u0701\u0702\u1362\u16eb\u2022\u2027\u2219\u22c5\u2981\u2e31\u2e33\u2e3c\u3002\u30fb\ua60e\uff61\uff65]/gu;
/**
 * The form the private-identifier check also reads (never stored): the safety form with every dot lookalike as '.' and
 * a run of dots (the two-dot leader ‥ is '..' after NFKC) as one, so 10·0·0·1, 10・0・0・1 and 10‥0‥0‥1 read as 10.0.0.1.
 */
const dotForm = (s) => safetyForm(s).replace(DOT_LOOKALIKES, '.').replace(/\.{2,}/g, '.');
function isPrivateIdentifier(name) {
    const forms = [String(name || ''), safetyForm(name), dotForm(name)];
    return forms.some((f) => PRIVATE_ID_PATTERNS.some((re) => re.test(f)));
}
/**
 * A name that may be asked for in public: read in its safety form (so a full-width email or IP is refused like its
 * ASCII spelling, and the stored name is that form), a concept name, and no private identifier.
 */
function requestName(raw) {
    if (typeof raw !== 'string' || isPrivateIdentifier(raw)) return null;
    const name = conceptName(safetyForm(raw));
    return name && !isPrivateIdentifier(name) ? name : null;
}

/** Terms from a seeding source whose id and label are still free; an alias another term already uses is dropped. */
function joinUnclaimed(list, taken, ids, max) {
    const out = [];
    for (const t of list.slice(0, max)) {
        if (!t || !t.id || !https(t.url) || ids.has(t.id)) continue;
        const k = key(t.label);
        if (!k || taken.has(k)) continue;
        ids.add(t.id);
        taken.add(k);
        const aliases = [];
        for (const a of Array.isArray(t.aliases) ? t.aliases : []) {
            if (typeof a !== 'string' || !key(a) || taken.has(key(a))) continue;
            taken.add(key(a));
            aliases.push(a);
        }
        out.push({ ...t, aliases });
    }
    return out;
}

const optionalText = (v) => v === undefined || v === null || typeof v === 'string';

/** Why a request body is refused before anything is counted or recorded, or null when it may go on. */
function requestProblem(rawName, contextUrl) {
    if (!requestName(rawName)) return 'not a concept name';
    if (!optionalText(contextUrl)) return 'context_url must be a string';
    return null;
}

function createTerms({ db, sites, catalog, products, docs, wiki, now = () => Date.now(), log = console } = {}) {
    let cached = null;
    let answered = [];   // done requests: concept terms with an OpenVibe page
    async function loadAnswered() {
        if (!db) return;
        try {
            // The most asked answers are kept when there are more than LIMITS.answered; served in name order.
            const rows = await db.prepare(`SELECT name, url, summary FROM (SELECT name_key, name, url, summary FROM term_requests
                WHERE status = 'done' AND url IS NOT NULL ORDER BY count DESC, name_key LIMIT ?) AS kept ORDER BY name_key`).all(LIMITS.answered);
            answered = rows.map((r) => ({ id: `concept:${key(r.name).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`, label: r.name, aliases: [],
                url: https(r.url), summary: clip(r.summary, 160), site: 'wiki', kind: 'concept' })).filter((t) => t.url).slice(0, LIMITS.answered);
        } catch (err) { if (log.warn) log.warn(`[terms] answered requests: ${err && err.message}`); }
    }
    function productList() {
        if (products !== undefined) return products;
        try { return require('openvibe-contracts').products.manifests; } catch { return []; }
    }
    function build() {
        const listed = typeof sites === 'function' ? sites() : sites;
        const cat = catalog && typeof catalog.peek === 'function' ? catalog.peek().catalog || catalog.peek() : catalog;
        const base = [...CURATED, ...siteTerms(listed), ...seeds.productTerms(productList(), listed), ...toolTerms(cat)];
        // A source with nothing to give (not read yet, away) answers null: the registry is built without it.
        const listOf = (src) => { const list = src && typeof src.terms === 'function' ? src.terms() : src; return Array.isArray(list) ? list : []; };
        // Curated/base terms and approved Wiki answers keep their labels and aliases: Wiki article titles and
        // redirects join next, then harvested docs, and neither ever overrides a term already in the registry
        // by normalized title or alias (a Wiki redirect that names a curated term is dropped from its aliases).
        const taken = new Set([...base, ...answered].flatMap((t) => [key(t.label), ...((t.aliases || []).map(key))]));
        const ids = new Set([...base, ...answered].map((t) => t.id));
        const wikiTerms = joinUnclaimed(listOf(wiki), taken, ids, 2000);
        const docTerms = joinUnclaimed(listOf(docs), taken, ids, 1000);
        // Curated, sites, products, tools, approved answers and Wiki articles come before harvested docs, so a cut
        // drops docs first.
        const all = [...base, ...answered, ...wikiTerms, ...docTerms];
        const seen = new Set();
        const externalOk = (t) => t.site !== 'external' || !/(^|\.)openvibe\.[a-z]+$/i.test(new URL(t.url).hostname);
        const terms = withinLimits(all.map(bounded).filter((t) => t && externalOk(t) && !seen.has(t.id) && seen.add(t.id)));
        const version = crypto.createHash('sha256').update(JSON.stringify(terms)).digest('base64url').slice(0, 16);
        return { version, terms, at: now() };
    }
    function get() {
        if (!cached || now() - cached.at > 5 * 60_000) cached = build();
        return cached;
    }
    async function refresh() { await loadAnswered(); cached = build(); return cached; }
    async function request(rawName, contextUrl) {
        const problem = requestProblem(rawName, contextUrl);
        if (problem) return { ok: false, error: problem };
        const name = requestName(rawName);
        const k = key(name);
        if (get().terms.some((t) => key(t.label) === k || (t.aliases || []).some((a) => key(a) === k))) return { ok: true, known: true };
        await db.prepare(`INSERT INTO term_requests (name_key, name, context_url) VALUES (?, ?, ?)
            ON CONFLICT (name_key) DO UPDATE SET count = term_requests.count + 1, last_at = ov_now()`).run(k, name, https(contextUrl));
        return { ok: true, requested: name };
    }
    /** Take back one ask (the discovery worker's, when its source pages are gone): an open request nobody else asked for is removed. */
    async function retract(rawName) {
        const name = conceptName(safetyForm(rawName));
        if (!name) return { ok: false, error: 'not a concept name' };
        const k = key(name);
        await db.prepare("UPDATE term_requests SET count = count - 1, last_at = ov_now() WHERE name_key = ? AND status = 'open' AND count > 0").run(k);
        const removed = await db.prepare("DELETE FROM term_requests WHERE name_key = ? AND status = 'open' AND count <= 0").run(k);
        return { ok: true, removed: !!(removed && (removed.changes || removed.rowCount)) };
    }
    async function open(limit = 100) {
        // The list is public: a request kept from before the safety check that reads as a private identifier is never shown.
        const rows = await db.prepare("SELECT name, count, first_at, last_at FROM term_requests WHERE status = 'open' ORDER BY count DESC, first_at ASC LIMIT ?").all(Math.min(500, limit));
        return rows.filter((r) => !isPrivateIdentifier(r.name));
    }
    async function done(rawName, url, summary) {
        if (typeof rawName !== 'string' || !rawName.trim()) return { ok: false, error: 'name must be a string' };
        if (!optionalText(summary)) return { ok: false, error: 'summary must be a string' };
        const k = key(rawName);
        if (typeof url !== 'string' || !https(url) || !/^https:\/\/([a-z0-9-]+\.)*openvibe\.[a-z]+\//i.test(url)) return { ok: false, error: 'an OpenVibe page, https' };
        if (url.length > LIMITS.url) return { ok: false, error: `an address of at most ${LIMITS.url} characters` };
        // Transition only an open request: a second answer must not overwrite the first (409), and a
        // missing request is missing (404) — neither reports success.
        const r = await db.prepare("UPDATE term_requests SET status = 'done', url = ?, summary = ?, last_at = ov_now() WHERE name_key = ? AND status = 'open'").run(url, clip(summary, 200) || null, k);
        if ((r && (r.changes || r.rowCount || 0)) > 0) { await refresh(); return { ok: true, updated: 1 }; }
        const existing = await db.prepare('SELECT status FROM term_requests WHERE name_key = ?').get(k);
        if (!existing) return { ok: false, missing: true, error: 'no such request' };
        return { ok: false, conflict: true, error: 'already answered' };
    }
    // Mentions are the outcome records of in-process linking (shared ov-terms): the linking site reports
    // the term ids it linked on a page, and only known terms on pages of open OpenVibe sites enter the store.
    // A page is keyed by the canonical publication key discovery uses (server/terms/discovery.js locatePage), so
    // a publisher's unpublish/hide/delete there removes its backlinks, and a late report for a withdrawn
    // publication is refused here rather than republishing its title and URL. Each report names the publisher's
    // publication revision it was rendered from (the one discovery compares): a report older than the page's
    // public head, or than the row it would overwrite, is refused as stale, so a delayed report from a withdrawn or
    // superseded revision never brings back a title the publisher has since changed. A report without a revision
    // cannot be checked and is dropped.
    const discoveryModule = () => require('./discovery');
    async function recordMentions(list) {
        const { locatePage, normalizeRevision } = discoveryModule();
        const known = new Set(get().terms.map((t) => t.id));
        const clean = [];
        for (const row of Array.isArray(list) ? list.slice(0, 100) : []) {
            const termId = clip(row && (row.term_id || row.id), 120);
            const page = row && typeof row.url === 'string' ? locatePage(row.url, sites) : null;
            const revision = row ? normalizeRevision(row.revision) : null;
            if (!known.has(termId) || !page || page.url.length > LIMITS.url || !revision) continue;
            clean.push({ termId, url: page.url, key: page.key, site: page.site, revision, title: clip(row.title, 200) || null });
        }
        const out = { ok: true, recorded: 0, withdrawn: 0, stale: 0 };
        if (!clean.length || !db) return out;
        // One transaction, so a failure part way records nothing (the route refunds the whole reservation). Lock
        // order matches discovery's withdrawal: the publication head first, then the page's mention rows; heads in
        // key order so two batches never wait on each other.
        clean.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        await db.tx(async () => {
            out.recorded = 0; out.withdrawn = 0; out.stale = 0;
            for (const m of clean) out[await recordOne(m)]++;
        });
        return out;
    }
    // One report: 'recorded', 'withdrawn' or 'stale'. Insert, or lock the existing row and overwrite it only from the
    // same or a newer revision: two reports of one page racing cannot leave the older one standing. On a page with no
    // head yet, discovery's first sight of it may delete the row between our insert's conflict and our lock (a row
    // from an older revision); then the head it created is read again and the report is written anew, so a report
    // counted as recorded is always a stored row.
    async function recordOne(m) {
        const { compareRevisions } = discoveryModule();
        for (let attempt = 0; attempt < 3; attempt++) {
            const head = await db.prepare('SELECT status, revision FROM term_discovery_heads WHERE publication_key = ? FOR UPDATE').get(m.key);
            if (head && head.status === 'withdrawn') return 'withdrawn';
            if (head && compareRevisions(m.revision, head.revision) < 0) return 'stale';
            const created = await db.prepare(`INSERT INTO term_mentions (term_id, url, publication_key, site, title, revision) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT (term_id, url) DO NOTHING`).run(m.termId, m.url, m.key, m.site, m.title, m.revision);
            if (created && (created.changes || created.rowCount) > 0) return 'recorded';
            const row = await db.prepare('SELECT revision FROM term_mentions WHERE term_id = ? AND url = ? FOR UPDATE').get(m.termId, m.url);
            if (!row) continue;
            if (row.revision != null && compareRevisions(m.revision, row.revision) < 0) return 'stale';
            await db.prepare(`UPDATE term_mentions SET publication_key = ?, site = ?, title = ?, revision = ?, seen_at = ov_now()
                WHERE term_id = ? AND url = ?`).run(m.key, m.site, m.title, m.revision, m.termId, m.url);
            return 'recorded';
        }
        // The row kept vanishing under us: fail the batch (rolled back and refunded) rather than claim a backlink.
        throw new Error('term mention row changed while recording');
    }
    /**
     * The pages that mentioned a term, newest first; never a page its publisher withdrew (even one reported while it
     * was being withdrawn), never a row from a revision older than the page's public head (its title may be one the
     * publisher changed), nor a row without a publication key or revision (recorded before 0161), which cannot be
     * checked.
     */
    async function backlinks(termId, limit = 50) {
        if (!db) return [];
        const { compareRevisions } = discoveryModule();
        const rows = await db.prepare(`SELECT m.url, m.site, m.title, m.seen_at, m.revision, h.revision AS head_revision FROM term_mentions m
            LEFT JOIN term_discovery_heads h ON h.publication_key = m.publication_key
            WHERE m.term_id = ? AND m.publication_key IS NOT NULL AND m.revision IS NOT NULL AND (h.status IS NULL OR h.status <> 'withdrawn')
            ORDER BY m.seen_at DESC LIMIT ?`)
            .all(termId, Math.min(200, Math.max(1, Number(limit) || 50)));
        return rows
            .filter((r) => r.head_revision == null || compareRevisions(r.revision, r.head_revision) >= 0)
            .map(({ url, site, title, seen_at }) => ({ url, site, title, seen_at }));
    }
    return { get, refresh, request, retract, open, done, recordMentions, backlinks, CURATED, requestCounts: db ? requestCounts(db) : null };
}

/**
 * The day's request counts in the database (migrations/0138_term_request_days.sql), as an openvibe-sdk/limits store:
 * a restart, a deploy or a second process keeps counting the same day. One statement checks and counts, so two requests
 * at once cannot both take the 30th. The caller is kept only as a SHA-256 of the limit's name and actor, and only for
 * the current UTC day: the first count of a new day deletes the days before it.
 */
function requestCounts(db) {
    let prunedBefore = null;
    return {
        async hit(name, actor, windows, t) {
            if (windows.length !== 1 || windows[0][0] !== 'day') throw new Error('terms: the stored counts keep UTC days only');
            const [, max, len] = windows[0];
            const start = Math.floor(t / len) * len;
            const day = new Date(start * 1000).toISOString().slice(0, 10);
            if (prunedBefore !== day) {
                await db.prepare('DELETE FROM term_request_days WHERE day < ?').run(day);
                prunedBefore = day;
            }
            const who = crypto.createHash('sha256').update(`${name}|${actor}`).digest('hex');
            const counted = await db.prepare(`INSERT INTO term_request_days (who, day, count) VALUES (?, ?, 1)
                ON CONFLICT (who, day) DO UPDATE SET count = term_request_days.count + 1 WHERE term_request_days.count < ?
                RETURNING count`).get(who, day, max);
            return counted ? { limited: false } : { limited: true, window: 'day', max, retry: start + len - t };
        },
    };
}

/**
 * The request limit: 30 a day for each signed-in caller, counted by openvibe-sdk/limits in fixed UTC-day windows. The
 * counts are kept in the database (requestCounts above, from terms.requestCounts), so they survive a restart; only if
 * the database fails is a request counted in this process instead (at most `maxActors` counters, the least recently
 * seen forgotten first). A body that is not a concept name (a string) is refused before it is counted, so a typo never
 * spends the day.
 */
const REQUESTS_PER_DAY = 30;
function requestLimiter({ maxActors = 50_000, now, store = null, log } = {}) {
    const { createActorLimiter, defaultActor } = require('openvibe-sdk/limits');
    return createActorLimiter({ limits: { day: REQUESTS_PER_DAY }, maxActors, standing: false, actor: defaultActor, store,
        ...(now ? { now } : {}), ...(log ? { log } : {}) })('terms.request');
}

function router({ terms, requireAuth, isStaff = (u) => !!u && ['admin', 'global_mod'].includes(u.role), limits = {}, mentionsPerDay = 10000 }) {
    const r = express.Router();
    const cors = (res) => res.set({ 'Access-Control-Allow-Origin': '*', Vary: 'Origin' });
    const perDay = requestLimiter({ store: terms.requestCounts || null, ...limits });
    const conceptFirst = (req, res, next) => {
        const problem = requestProblem(req.body && req.body.name, req.body && req.body.context_url);
        return problem ? res.status(400).json({ ok: false, error: problem }) : next();
    };
    r.get('/', (req, res) => {
        const g = terms.get();
        cors(res).set({ ETag: `"${g.version}"`, 'Cache-Control': 'public, max-age=300' });
        if (String(req.headers['if-none-match'] || '').replace(/^W\//, '') === `"${g.version}"`) return res.status(304).end();
        res.json({ version: g.version, count: g.terms.length, terms: g.terms });
    });
    r.get('/requests', async (req, res) => {
        cors(res).set('Cache-Control', 'public, max-age=60');
        try { res.json({ requests: await terms.open(Number(req.query.limit) || 100) }); } catch { res.status(503).json({ error: 'unavailable' }); }
    });
    r.post('/request', requireAuth, express.json({ limit: '4kb' }), conceptFirst, perDay, async (req, res) => {
        try {
            const out = await terms.request(req.body && req.body.name, req.body && req.body.context_url);
            res.status(out.ok ? 200 : 400).json(out);
        } catch { res.status(503).json({ error: 'unavailable' }); }
    });
    r.post('/requests/done', requireAuth, express.json({ limit: '4kb' }), async (req, res) => {
        if (!isStaff(req.user)) return res.status(403).json({ error: 'staff only' });
        try {
            const out = await terms.done(req.body && req.body.name, req.body && req.body.url, req.body && req.body.summary);
            res.status(out.ok ? 200 : out.missing ? 404 : out.conflict ? 409 : 400).json(out);
        } catch { res.status(503).json({ error: 'unavailable' }); }
    });
    const mentionsByDay = new Map();
    r.post('/mentions', requireAuth, express.json({ limit: '16kb' }), async (req, res) => {
        // Trusted writers only: a plain signed-in user must not publish fabricated backlinks
        // (arbitrary OpenVibe-host URLs and titles) into term_mentions. First-party linking
        // services report as staff-held identities today; a service-token capability for this
        // route is the follow-up once Contracts registers one (requireAuth refuses service
        // tokens, so they cannot be admitted here until that wiring exists).
        if (!isStaff(req.user)) return res.status(403).json({ error: 'staff or service only' });
        const who = req.user && (req.user.subject_id || req.user.id);
        const day = new Date().toISOString().slice(0, 10);
        const k = `${day}:${who}`;
        const raw = req.body && req.body.mentions;
        const batch = Array.isArray(raw) ? Math.min(100, raw.length) : 0;
        const used = mentionsByDay.get(k) || 0;
        const allowed = Math.min(batch, Math.max(0, mentionsPerDay - used));
        if (batch && allowed <= 0) return res.status(429).json({ error: 'mentions quota for today reached' });
        // Reserve the allowed batch synchronously before awaiting DB writes: concurrent calls cannot
        // all pass a stale precheck, and a batch cannot overshoot the remaining daily quota.
        if (allowed > 0) mentionsByDay.set(k, used + allowed);
        try {
            const slice = Array.isArray(raw) ? raw.slice(0, allowed) : raw;
            const out = await terms.recordMentions(slice);
            const recorded = out.recorded || 0;
            if (allowed > recorded) mentionsByDay.set(k, Math.max(0, (mentionsByDay.get(k) || 0) - (allowed - recorded)));
            res.json(out);
        } catch {
            if (allowed > 0) mentionsByDay.set(k, Math.max(0, (mentionsByDay.get(k) || 0) - allowed));
            res.status(503).json({ error: 'unavailable' });
        }
    });
    r.get('/:id', async (req, res) => {
        const t = terms.get().terms.find((x) => x.id === String(req.params.id));
        // The reply carries other sites' page titles, which a publisher can withdraw at any time: no shared cache
        // keeps serving them after that.
        cors(res).set('Cache-Control', 'no-cache');
        if (!t) return res.status(404).json({ error: 'no such term' });
        try { return res.json({ term: t, backlinks: await terms.backlinks(t.id) }); } catch {
            // A failed read is not "no backlinks": say so, and let nothing cache it.
            return res.set('Cache-Control', 'no-store').json({ term: t, backlinks: [], backlinks_unavailable: true });
        }
    });
    return r;
}

module.exports = { createTerms, router, requestLimiter, requestCounts, REQUESTS_PER_DAY, CURATED, LIMITS, bounded, conceptName, requestName, safetyForm, dotForm, isPrivateIdentifier, siteTerms, toolTerms };
