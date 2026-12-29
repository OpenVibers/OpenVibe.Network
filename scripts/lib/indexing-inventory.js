'use strict';
// What a search crawler is offered on each OpenVibe site, and why an address would stay out of an index (plan 341).
// Read-only: it sends GET requests to public addresses and changes nothing. Fetch is injected, so tests run on stubs.
// It reads each host's robots.txt, the sitemaps robots.txt names, the home page and an evenly spaced sample of
// sitemap addresses (first and last included), and gives each address exactly one reason. A 200 is not "indexed":
// provider coverage (Search Console, Bing) is not read here and the report says so.
const { DOMParser, parseHTML } = require('linkedom');

// triage: fix = the site offers something a crawler will not index; retry = a passing failure, check again before
// fixing; low = benign (a redirect); ok = nothing stops a crawler (still not proof that it is indexed).
const REASONS = {
    ok: ['ok', 'Nothing stops a crawler (not proof that it is indexed)'],
    'robots-blocked': ['fix', 'robots.txt keeps Googlebot out'],
    'soft-404': ['fix', 'Answers 200 with a not-found page'],
    noindex: ['fix', 'The page or its header says noindex'],
    'canonical-elsewhere': ['fix', 'Its canonical is another address (a duplicate)'],
    'not-found': ['fix', 'Answers 404 or 410'],
    auth: ['fix', 'Needs sign-in (401 or 403)'],
    'post-only': ['fix', 'Takes only POST (405): not a page to list'],
    'other-status': ['fix', 'Another 4xx, or a 2xx that is not 200'],
    'off-host': ['fix', 'The sitemap lists an address on another host'],
    'no-sitemap-in-robots': ['fix', 'robots.txt names no sitemap on this host'],
    'sitemap-missing': ['fix', 'The sitemap answers 4xx'],
    'sitemap-invalid': ['fix', 'The sitemap is not a sitemap'],
    'server-error': ['retry', 'A 5xx or 429: check again before fixing'],
    timeout: ['retry', 'No answer in time'],
    'network-error': ['retry', 'The request failed'],
    'robots-unavailable': ['retry', 'robots.txt failed, so a crawler stops here: no page was checked'],
    'sitemap-unavailable': ['retry', 'The sitemap failed: check again'],
    redirect: ['low', 'Redirects (a sitemap should list the final address)'],
    'robots-redirects': ['low', 'robots.txt redirects: a host with nothing of its own to index'],
    'sitemap-redirects': ['low', 'The sitemap redirects'],
    'sitemap-empty': ['low', 'The sitemap lists no address'],
    'sitemap-partial': ['low', 'A sitemap index names more sitemaps than are read: the count and the sample leave the rest out'],
};
const EXAMPLES = 10;
const CHILD_SITEMAPS = 20;
const UA = 'OpenVibe-IndexingInventory/1 (+https://openvibe.network/bot)';

const header = (res, name) => String(res.headers.get(name) || '');
const failure = (status) => status === 429 || status >= 500;

/** The body as text, or null once it passes maxBytes: read in chunks and cancelled there, so a body sent without a
 *  Content-Length (or with a wrong one) is never held whole. */
async function capped(res, maxBytes) {
    if (!res.body) return '';
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) { reader.cancel().catch(() => {}); return null; }
        chunks.push(value);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

/** One GET with redirects left alone, a deadline that holds even when fetch ignores its signal, and a size cap. */
async function get(fetchImpl, url, { timeoutMs, maxBytes, body = true }) {
    const controller = new AbortController();
    let alarm;
    const work = (async () => {
        const res = await fetchImpl(url, { redirect: 'manual', signal: controller.signal, headers: { 'user-agent': UA } });
        if (!body || res.status !== 200 || Number(header(res, 'content-length')) > maxBytes) {
            res.body?.cancel?.().catch(() => {});
            return { res, text: null };
        }
        return { res, text: await capped(res, maxBytes) };
    })();
    const late = new Promise((_, reject) => {
        alarm = setTimeout(() => { const err = new Error(`no answer in ${timeoutMs} ms`); err.timeout = true; reject(err); controller.abort(err); }, timeoutMs);
    });
    try { return await Promise.race([work, late]); } catch (err) {
        return { error: err.timeout ? 'timeout' : 'network-error', detail: String(err.message || err).slice(0, 120) };
    } finally { clearTimeout(alarm); }
}

/** robots.txt groups and Sitemap lines (RFC 9309). */
function parseRobots(text) {
    const groups = [], sitemaps = [];
    let group = null, agentLine = false;
    for (const raw of String(text || '').split(/\r?\n/)) {
        const m = /^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/.exec(raw.replace(/#.*/, ''));
        if (!m) continue;
        const key = m[1].toLowerCase();
        if (key === 'sitemap') { sitemaps.push(m[2]); continue; }
        if (key === 'user-agent') {
            if (!agentLine) groups.push(group = { agents: [], rules: [] });
            group.agents.push(m[2].toLowerCase());
            agentLine = true;
            continue;
        }
        agentLine = false;
        if (group && (key === 'allow' || key === 'disallow') && m[2]) group.rules.push({ allow: key === 'allow', path: m[2] });
    }
    return { groups, sitemaps };
}

const pattern = (path) => new RegExp('^' + path.replace(/\$$/, '').split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + (path.endsWith('$') ? '$' : ''));
/** Google's reading: the groups naming the agent (else *), the longest matching rule, Allow on a tie. */
function robotsAllows(robots, path, agent = 'googlebot') {
    const named = robots.groups.filter((g) => g.agents.includes(agent));
    const rules = (named.length ? named : robots.groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
    let best = null;
    for (const rule of rules) {
        if (!pattern(rule.path).test(path)) continue;
        if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.allow)) best = rule;
    }
    return !best || best.allow;
}

const NOINDEX = (value) => String(value).toLowerCase().split(/[\s,]+/).some((t) => t === 'noindex' || t === 'none');
const AGENT_ONLY = /^\s*([a-z][\w-]*)\s*:\s*(.*)$/i;
const DIRECTIVE_WITH_COLON = new Set(['unavailable_after', 'max-snippet', 'max-image-preview', 'max-video-preview']);
/** X-Robots-Tag: a directive with no agent, or one for Googlebot, counts; "OpenVibeBot: noindex" does not. */
function headerNoindex(value) {
    let agent = null;
    for (const part of String(value || '').split(',')) {
        const m = AGENT_ONLY.exec(part);
        let directive = part;
        if (m && !DIRECTIVE_WITH_COLON.has(m[1].toLowerCase())) { agent = m[1].toLowerCase(); directive = m[2]; }
        if ((agent === null || agent === 'googlebot') && NOINDEX(directive)) return true;
    }
    return false;
}

const GONE = /^(?:404\b|410\b|(?:page |post |file )?not found\b|(?:this )?page (?:does not|doesn't|doesn’t) exist\b)/i;
/** One reason for one fetched address, read from the parsed page, never from a single-line match. */
function classify(url, found) {
    if (found.error) return { reason: found.error, detail: found.detail };
    const { res, text } = found, s = res.status;
    if (s >= 300 && s < 400) return { reason: 'redirect', detail: `${s} → ${header(res, 'location') || '(no Location)'}` };
    if (failure(s)) return { reason: 'server-error', detail: String(s) };
    if (s === 404 || s === 410) return { reason: 'not-found', detail: String(s) };
    if (s === 401 || s === 403) return { reason: 'auth', detail: String(s) };
    const allow = header(res, 'allow').toUpperCase().split(/[\s,]+/);
    if (s === 405 && allow.includes('POST') && !allow.includes('GET')) return { reason: 'post-only', detail: `Allow: ${header(res, 'allow')}` };
    if (s !== 200) return { reason: 'other-status', detail: String(s) };
    if (headerNoindex(header(res, 'x-robots-tag'))) return { reason: 'noindex', detail: `X-Robots-Tag: ${header(res, 'x-robots-tag')}` };
    if (!/^(text\/html|application\/xhtml\+xml)/i.test(header(res, 'content-type'))) return { reason: 'ok', detail: header(res, 'content-type') };
    if (text == null) return { reason: 'other-status', detail: 'the page is larger than the size cap' };
    const { document } = parseHTML(text);
    // No element at all (an empty body, a bare doctype, plain words): nothing below can be read, and an empty page is
    // what a crawler calls a soft 404.
    if (!document.documentElement) {
        return text.replace(/<!--[\s\S]*?-->|<!doctype[^>]*>/gi, '').trim() ? { reason: 'ok', detail: 'no markup' } : { reason: 'soft-404', detail: 'an empty page' };
    }
    const title = (document.title || '').replace(/\s+/g, ' ').trim();
    const h1 = (document.querySelector('h1')?.textContent || '').replace(/\s+/g, ' ').trim();
    if (document.querySelector('.ovk-gone') || GONE.test(title) || GONE.test(h1)) return { reason: 'soft-404', detail: title || h1 || 'kit.gone' };
    const meta = Array.from(document.querySelectorAll('meta[name]'))
        .find((m) => /^(robots|googlebot)$/i.test(m.getAttribute('name')) && NOINDEX(m.getAttribute('content') || ''));
    if (meta) return { reason: 'noindex', detail: `meta ${meta.getAttribute('name')}: ${meta.getAttribute('content')}` };
    const canonicals = [
        ...[...header(res, 'link').matchAll(/<([^>]*)>\s*;[^,]*rel="?canonical"?/gi)].map((m) => m[1]),
        ...Array.from(document.querySelectorAll('link[rel]'))
            .filter((l) => l.getAttribute('rel').toLowerCase().split(/\s+/).includes('canonical')).map((l) => l.getAttribute('href') || ''),
    ];
    for (const href of canonicals) {
        let target = null;
        try { target = new URL(href, url).href; } catch { /* unreadable: another address */ }
        if (target !== new URL(url).href) return { reason: 'canonical-elsewhere', detail: `canonical ${target || href}` };
    }
    return { reason: 'ok', detail: '' };
}

/** Sitemap addresses: a urlset's locs, or a sitemap index's children (one level, same host, at most CHILD_SITEMAPS). */
function readSitemap(text) {
    const doc = new DOMParser().parseFromString(String(text || ''), 'text/xml');
    const root = doc.documentElement?.localName;
    if (root !== 'urlset' && root !== 'sitemapindex') return null;
    return { index: root === 'sitemapindex', locs: Array.from(doc.querySelectorAll('loc')).map((n) => n.textContent.trim()).filter(Boolean) };
}

/** An evenly spaced sample with the first and the last entry. */
function spread(list, n) {
    if (list.length <= n) return list.slice();
    if (n <= 1) return list.slice(0, n);
    return [...new Set(Array.from({ length: n }, (_, i) => list[Math.round(i * (list.length - 1) / (n - 1))]))];
}

const sameHost = (loc, host) => { try { const u = new URL(loc); return u.protocol === 'https:' && u.hostname === host; } catch { return false; } };

async function auditHost(host, { fetch: fetchImpl, sample = 10, timeoutMs = 15000, maxBytes = 12 * 1024 * 1024 } = {}) {
    const opts = { timeoutMs, maxBytes };
    const out = { host, problems: [], listed: 0, checked: 0, counts: {}, examples: {} };
    const note = (reason, detail) => out.problems.push({ reason, triage: REASONS[reason][0], detail: detail || '' });
    const record = (url, { reason, detail }) => {
        out.checked++;
        out.counts[reason] = (out.counts[reason] || 0) + 1;
        const list = out.examples[reason] = out.examples[reason] || [];
        if (list.length < EXAMPLES) list.push({ url, detail: detail || '' });
    };
    const robotsUrl = `https://${host}/robots.txt`;
    const r = await get(fetchImpl, robotsUrl, opts);
    let robots;
    if (r.error) return note('robots-unavailable', `${r.error}: ${r.detail}`), out;
    const rs = r.res.status;
    if (rs >= 300 && rs < 400) return note('robots-redirects', `${rs} → ${header(r.res, 'location')}`), out;
    if (failure(rs)) return note('robots-unavailable', String(rs)), out;
    if (rs === 200 && r.text == null) return note('robots-unavailable', 'larger than the size cap'), out;
    // RFC 9309: a 4xx robots.txt means no rules at all.
    robots = rs === 200 ? parseRobots(r.text) : { groups: [], sitemaps: [] };

    let maps = robots.sitemaps.filter((loc) => sameHost(loc, host));
    for (const loc of robots.sitemaps.filter((x) => !sameHost(x, host))) note('off-host', `robots.txt Sitemap: ${loc}`);
    if (!maps.length) { note('no-sitemap-in-robots', `checked https://${host}/sitemap.xml instead`); maps = [`https://${host}/sitemap.xml`]; }
    const locs = [];
    const readMap = async (loc, depth) => {
        const m = await get(fetchImpl, loc, opts);
        if (m.error) return note('sitemap-unavailable', `${loc}: ${m.error}`);
        const s = m.res.status;
        if (s >= 300 && s < 400) return note('sitemap-redirects', `${loc}: ${s} → ${header(m.res, 'location')}`);
        if (failure(s)) return note('sitemap-unavailable', `${loc}: ${s}`);
        if (s !== 200) return note('sitemap-missing', `${loc}: ${s}`);
        const map = m.text == null ? null : readSitemap(m.text);
        if (!map || (map.index && depth > 0)) return note('sitemap-invalid', `${loc}: ${map ? 'an index inside an index' : m.text == null ? 'larger than the size cap' : 'not a urlset or sitemapindex'}`);
        if (!map.index) return locs.push(...map.locs);
        const children = map.locs.filter((c) => sameHost(c, host));
        for (const c of map.locs.filter((x) => !sameHost(x, host))) note('off-host', `${loc} lists ${c}`);
        if (children.length > CHILD_SITEMAPS) note('sitemap-partial', `${loc}: read ${CHILD_SITEMAPS} of ${children.length} sitemaps`);
        for (const child of children.slice(0, CHILD_SITEMAPS)) await readMap(child, depth + 1);
    };
    for (const loc of maps) await readMap(loc, 0);
    const unique = [...new Set(locs)];
    out.listed = unique.length;
    if (!unique.length && !out.problems.some((p) => p.reason.startsWith('sitemap-'))) note('sitemap-empty');

    const home = `https://${host}/`;
    for (const url of [...new Set([home, ...spread(unique, sample)])]) {
        if (!sameHost(url, host)) { record(url, { reason: 'off-host', detail: 'not fetched' }); continue; }
        const u = new URL(url);
        if (!robotsAllows(robots, u.pathname + u.search)) { record(url, { reason: 'robots-blocked', detail: 'not fetched' }); continue; }
        record(url, classify(url, await get(fetchImpl, url, opts)));
    }
    return out;
}

/** Every host, one after another, and totals by reason and by triage. */
async function inventory(hosts, options = {}) {
    const results = [];
    for (const host of hosts) results.push(await auditHost(host, options));
    const totals = { hosts: results.length, checked: 0, reasons: {}, triage: { fix: 0, retry: 0, low: 0, ok: 0 } };
    for (const h of results) {
        totals.checked += h.checked;
        for (const [reason, n] of Object.entries(h.counts)) { totals.reasons[reason] = (totals.reasons[reason] || 0) + n; totals.triage[REASONS[reason][0]] += n; }
        for (const p of h.problems) { totals.reasons[p.reason] = (totals.reasons[p.reason] || 0) + 1; totals.triage[p.triage]++; }
    }
    return { provider: 'not read', results, totals };
}

module.exports = { inventory, auditHost, classify, parseRobots, robotsAllows, headerNoindex, readSitemap, spread, REASONS, EXAMPLES, CHILD_SITEMAPS };
