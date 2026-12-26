'use strict';
/**
 * OpenVibe Terms seeding sources beyond the open-site list, Tools catalog and CURATED list
 * (plan-link-graph-1218 piece 2): product domains from OpenVibe.Contracts, OpenVibe.Wiki article titles and
 * redirects, and each open site's published documentation pages, read from that site's own /llms.txt docs list.
 *
 * The owner, 12-18: "links like this … Connect … actually link to the site that it's on, or Mac and Linux
 * installer link to a relevant installer, or Tailscale Funnel or Cloudflare Tunnel would link to a wiki article
 * on openvibe … all that stuff should be interconnected more."
 *
 * Product terms come from the manifest's name, host and tagline; a product that already has an open service site
 * is left to the site list, and operational/moved/closed addresses stay out. Docs terms keep only https pages on
 * the site's own host whose Markdown list entry links a published page under /docs, /documentation or /developers;
 * a slug-shaped label is skipped, labels never replace a term already in the registry, and each site keeps its
 * last good list when a refresh fails. A site that had docs and now answers with zero pages (a plain-text
 * "Service unavailable" or custom-tag maintenance page parses that way) keeps its list for DOCS_EMPTY_HOLD_MS; only
 * an empty answer that lasts that long clears it. One guarded request per open site, at most 256 KB and 3 s each, six at a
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
// How long a site that had docs must keep answering with zero pages before its list is cleared.
const DOCS_EMPTY_HOLD_MS = 24 * 60 * 60_000;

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

// Wiki article terms: a person's or a bare name's article never becomes an automatic link anywhere it is named.
const WIKI_NO_LINK_KINDS = /^(?:person|people|user|profile|name|account|member)$/i;
const WIKI_PATH = /^\/w\/[A-Za-z0-9._~%-]{1,64}\/[A-Za-z0-9._~%-]{1,200}$/;
const WIKI_TERMS_MAX = 1000;
const WIKI_ALIASES_MAX = 8;

/** A Wiki title or redirect title fit to be linked: two or more words, plain text, not a handle or a slug. */
function wikiLabel(raw) {
    if (typeof raw !== 'string' || /[<>]/.test(raw)) return null;
    const label = plain(raw.replace(/[`*_]/g, ''), 80);
    if (label.length < 3 || !/\s/.test(label) || /^@|[{}\\]|https?:/i.test(label)) return null;
    return label;
}

/**
 * OpenVibe.Wiki articles as concept terms: each public article's title, with the titles that redirect to it as
 * aliases. Only https pages on the Wiki's own host at /w/<space>/<slug> are kept, at their exact canonical path:
 * the path's case is kept and a literal /index page is its own article, never folded into its parent. An entry
 * for a path already seen is a genuine alias of that article (its title joins the aliases), never a second term;
 * a later article whose title another article already claimed is left out. An entry is kept only when it says, in
 * the Wiki's own page fields, that it is published (state 'published'), public (visibility 'public') and indexable
 * (noindex absent or false): a draft, scheduled, unpublished or deleted page, a noindex page, and an entry that
 * leaves out its state or visibility stay out, and a path that any entry marks so is left out entirely. Person and
 * name articles (by kind or type) stay out too, so name and person auto-linking stays off. The registry adds these
 * after its curated, site, product, tool and approved terms, so none of those ever loses its label or alias to a
 * Wiki title.
 */
/** Published, public and indexable by the Wiki's own page fields (state, visibility, noindex); unknown is not. */
function wikiListable(e) {
    if (e.state !== 'published' || e.visibility !== 'public' || e.indexable === false || e.public === false) return false;
    if (e.noindex != null && e.noindex !== false && e.noindex !== 0) return false;
    return ![e.kind, e.type].some((k) => WIKI_NO_LINK_KINDS.test(String(k == null ? '' : k)));
}

function wikiTerms(catalogue, { host = 'openvibe.wiki' } = {}) {
    const list = Array.isArray(catalogue) ? catalogue : (catalogue && Array.isArray(catalogue.pages) ? catalogue.pages : []);
    const wikiHost = String(host || '').toLowerCase();
    const entries = [];
    const withheld = new Set();   // a path any entry marks unpublished, private, noindex or a person stays out
    for (const e of list.slice(0, WIKI_TERMS_MAX * 2)) {
        if (!e || typeof e !== 'object' || typeof e.url !== 'string') continue;
        let u;
        try { u = new URL(e.url); } catch { continue; }
        if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hostname.toLowerCase() !== wikiHost) continue;
        if (!WIKI_PATH.test(u.pathname) || /(?:^|\/)\.\.?(?:\/|$)/.test(u.pathname)) continue;
        if (!wikiListable(e)) withheld.add(u.pathname);
        else entries.push({ e, path: u.pathname });
    }
    const byPath = new Map();
    const claimed = new Set();
    for (const { e, path } of entries) {
        if (withheld.has(path)) continue;
        const names = [e.title, ...(Array.isArray(e.redirects) ? e.redirects : [])].map(wikiLabel);
        let t = byPath.get(path);
        if (!t) {
            if (!names[0] || claimed.has(key(names[0])) || byPath.size >= WIKI_TERMS_MAX) continue;
            const slug = path.slice(3).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'page';
            const pathHash = crypto.createHash('sha256').update(path).digest('hex').slice(0, 10);
            t = { id: `wiki:${slug}-${pathHash}`, label: names[0], aliases: [], url: `https://${wikiHost}${path}`,
                summary: plain(e.summary, 160) || 'An article on OpenVibe.Wiki', site: 'wiki', kind: 'concept' };
            claimed.add(key(t.label));
            byPath.set(path, t);
        }
        for (const name of names) {
            if (!name || claimed.has(key(name)) || t.aliases.length >= WIKI_ALIASES_MAX) continue;
            claimed.add(key(name));
            t.aliases.push(name);
        }
    }
    return [...byPath.values()];
}

// Only relevant Markdown blocks: the same outside-code lines feed both discovery and the HTML check.
// A marker-only item keeps a container with one space of padding, even when the marker ends the line.
const THEMATIC = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;
const SETEXT = /^ {0,3}(?:-+|=+) *$/;
const LIST_ITEM = /^( {0,3})([-+*]|\d{1,9}[.)])(?:( {1,4})(?=\S)| *$)/;
const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const COMMENT_OPEN = /^ {0,3}<!--/;
const RAW_HTML_OPEN = /^ {0,3}<(pre|script|style|textarea)(?=[\s>]|$)/i;
const BLOCK_HTML_OPEN = /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?= |\/?>|$)/i;
const STANDALONE_HTML_TAG = /^ {0,3}<\/?[a-z][a-z0-9-]*(?= |\/?>)(?:[^<>"']|"[^"]*"|'[^']*')*> *$/i;
const HTML_TYPE = /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/i;
const JSON_TYPE = /^\s*(?:application|text)\/(?:[a-z0-9!#$&^_.-]+\+)?json\s*(?:;|$)/i;
const unsupportedDocsType = (type) => HTML_TYPE.test(type) ? 'HTML response' : JSON_TYPE.test(type) ? 'JSON response' : null;
const indentOf = (line) => /^ */.exec(line)[0].length;

// A named raw block can contain blank lines; an ordinary block tag or a standalone tag cannot.
function htmlBlockStart(line, inParagraph = false) {
    const raw = RAW_HTML_OPEN.exec(line);
    if (raw) return { end: new RegExp('</' + raw[1] + '[ \\t]*>', 'i') };
    if (/^ {0,3}<\?/.test(line)) return { end: /\?>/ };
    if (/^ {0,3}<![a-z]/i.test(line)) return { end: />/ };
    if (/^ {0,3}<!\[CDATA\[/.test(line)) return { end: /\]\]>/ };
    if (BLOCK_HTML_OPEN.test(line) || (!inParagraph && STANDALONE_HTML_TAG.test(line))) return { end: null };
    return null;
}

function docsMarkdownLines(markdown) {
    const outside = [];
    const links = [];   // content of items the block scanner actually opened on this line
    const lists = [];   // indentation where each enclosing item starts its content
    let fence = null;
    let html = null;
    let paragraph = null;
    for (let line of markdown.replace(/^\uFEFF/, '').split(/\r\n?|\n/, DOCS_LINES_MAX)) {
        let extra = 0;
        line = line.replace(/\t/g, (_, at) => {
            const width = 4 - (at + extra) % 4;
            extra += width - 1;
            return ' '.repeat(width);
        });
        const blank = !line.trim();
        if (fence) {
            if (!blank && indentOf(line) < fence.indent) {
                // An unclosed fence ends at the end of its enclosing list item (or at EOF at the top level).
                fence = null;
            } else {
                const hit = FENCE_LINE.exec(line.slice(fence.indent));
                if (hit && hit[1][0] === fence.char && hit[1].length >= fence.len && !hit[2].trim()) fence = null;
                continue;
            }
        }

        let strippedComment = false;
        if (html) {
            if ((blank && html.end === null) || (!blank && indentOf(line) < html.indent)) {
                html = null; // Like fences, HTML blocks cannot consume the next sibling.
            } else {
                const close = html.end && html.end.exec(line);
                if (!close) continue;
                const block = html;
                html = null;
                if (!block.comment) continue;
                line = ' '.repeat(block.indent) + line.slice(close.index + close[0].length).trimStart();
                strippedComment = true;
            }
        }
        if (!line.trim()) { paragraph = null; continue; }

        const indent = indentOf(line);
        while (lists.length && indent < lists[lists.length - 1]) lists.pop();
        let base = strippedComment ? indent : (lists[lists.length - 1] || 0);
        let boundary = false;
        let listed = false;
        while (!strippedComment) {
            const inner = line.slice(base);
            if (THEMATIC.test(inner) || (paragraph === base && SETEXT.test(inner))) {
                boundary = true;
                break;
            }
            const marker = LIST_ITEM.exec(inner);
            if (!marker) break;
            // A non-1 ordered marker or empty marker cannot interrupt a paragraph.
            const ordered = /^\d/.test(marker[2]);
            if (paragraph === base && (!marker[3] || (ordered && Number(marker[2].slice(0, -1)) !== 1))) break;
            // A marker-only item still opens a container with one padding space.
            base += marker[1].length + marker[2].length + (marker[3] ? marker[3].length : 1);
            lists.push(base);
            listed = true;
            paragraph = null; // Opening an item starts fresh, even at a sibling's indentation.
        }
        if (boundary) { paragraph = null; outside.push(line); continue; }
        let content = line.slice(base);
        let opening;
        while ((opening = COMMENT_OPEN.exec(content))) {
            const end = content.indexOf('-->', opening[0].length);
            if (end < 0) {
                html = { indent: base, end: /-->/, comment: true };
                content = '';
                break;
            }
            content = content.slice(end + 3).trimStart();
            strippedComment = true;
        }
        // Keep a trailing HTML preamble for maintenance detection, not Markdown links after a comment.
        if (!content.trim() || (strippedComment && !content.startsWith('<'))) { paragraph = null; continue; }
        const outsideLine = strippedComment ? content : line;
        const raw = htmlBlockStart(content, !strippedComment && paragraph === base);
        if (raw) {
            if (!raw.end || !raw.end.test(content)) html = { indent: base, end: raw.end };
            outside.push(outsideLine);
            paragraph = null;
            continue;
        }
        const hit = FENCE_LINE.exec(content);
        if (hit && (hit[1][0] !== '`' || !hit[2].includes('`'))) {
            fence = { indent: base, char: hit[1][0], len: hit[1].length };
            paragraph = null;
        } else if (!/^ {4}/.test(content)) {
            outside.push(outsideLine);
            if (listed && !strippedComment) links.push(content);
            paragraph = /^ {0,3}(?:#{1,6}(?: |$)|>|\[[^\]]+\]:)/.test(content) ? null : base;
        }
    }
    return { outside, links };
}

/** Docs pages listed in one site's /llms.txt Markdown: same host, a .md twin under docs/documentation/developers. */
function parseDocLinks(markdown, site) {
    return typeof markdown === 'string' ? parseDocLines(docsMarkdownLines(markdown).links, site) : [];
}

function parseDocLines(lines, site) {
    const host = String((site && site.host) || '').toLowerCase();
    if (!host) return [];
    const siteId = clip(site.id || host, 40);
    const out = [];
    const seenPath = new Set();
    for (const line of lines) {
        if (out.length >= DOCS_PER_SITE) break;
        if (line.length > 2000) continue;
        const m = /^\s*\[([^\]]{1,120})\]\(([^)\s]+)\)(?:\s*[:—–-]\s*(.*))?\s*$/.exec(line);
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

// A leading HTML fragment with no real docs is unavailable, not a confirmed empty listing.
function validDocsListing(text, lines, hasDocs) {
    if (text.includes('\u0000')) return false;
    // A valid JSON object/array served as text/plain is not a confirmed empty Markdown listing either.
    if (!hasDocs && /^\s*[\[{]/.test(text)) {
        try {
            JSON.parse(text.replace(/^\uFEFF/, ''));
            return false;
        } catch { /* ordinary Markdown may start with a bracket */ }
    }
    const preamble = lines.join('\n').slice(0, 4096).trimStart();
    if (/^\s*<(?:!doctype\s+html\b|\/?(?:html|head|body)(?=[\s/>]))/im.test(preamble)) return false;
    const [first, next = ''] = preamble.split('\n', 2);
    // A provider maintenance caption followed by a top-level form/table is not a docs listing.
    const outageHeading = /^(?:maintenance(?:\s+(?:now|in progress|underway)\b|[.!:]?$)|(?:scheduled|planned|under)\s+maintenance\b|(?:service\s+)?temporarily unavailable\b|back soon\b)/i;
    const outageForm = /^ {0,3}<\/?(?:table|form)(?=\s|\/?>|$)/i;
    if (!hasDocs && outageHeading.test(first.trim()) && outageForm.test(next)) return false;
    return hasDocs || (!htmlBlockStart(first) && !/^<\/?meta(?= |\/?>|$)/i.test(first));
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
            const unsupported = unsupportedDocsType(type);
            if (unsupported) { res.destroy(); return done(new Error(unsupported)); }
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
    const emptySince = new Map();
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
        const unsupported = unsupportedDocsType(type);
        if (unsupported) throw new Error(unsupported);
        const text = String(await res.text());
        if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error('response too large');
        return text;
    } : (url) => guardedGet(url, { timeoutMs, maxBytes });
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
                    const { outside, links } = docsMarkdownLines(text);
                    const terms = parseDocLines(links, { ...site, host });
                    if (!validDocsListing(text, outside, terms.length > 0)) throw new Error('invalid docs listing');
                    // Zero pages from a site that had pages is more often an outage page than a real change:
                    // keep the last good list until the empty answer has lasted DOCS_EMPTY_HOLD_MS.
                    const had = (byHost.get(host) || []).length > 0;
                    if (terms.length) emptySince.delete(host);
                    else if (had) {
                        const at = now();
                        if (!emptySince.has(host)) emptySince.set(host, at);
                        if (at - emptySince.get(host) < DOCS_EMPTY_HOLD_MS) throw new Error('empty docs listing held');
                    }
                    if (!terms.length) emptySince.delete(host);
                    byHost.set(host, terms);
                    ok += 1;
                } catch {
                    failed += 1;
                    if (!byHost.has(host)) byHost.set(host, []);
                }
            });
            const keep = new Set(list.map((s) => String(s.host).toLowerCase()));
            for (const host of [...byHost.keys()]) if (!keep.has(host)) { byHost.delete(host); emptySince.delete(host); }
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
    productTerms, wikiTerms, parseDocLinks, createDocsSource, guardedGet,
    DOCS_PER_SITE, DOCS_SITES_MAX, DOCS_BYTES_MAX, DOCS_TIMEOUT_MS, DOCS_AT_ONCE, DOCS_REFRESH_MS, DOCS_EMPTY_HOLD_MS,
};
