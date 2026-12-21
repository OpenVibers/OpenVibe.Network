'use strict';
const https = require('https');
const { safeLookup } = require('openvibe-shared/egress');
/**
 * /agents — the network's front door for AI agents (12-17, M19; plan-seo-agents section 2).
 *
 * Every open site grouped as crawl-sites.json groups them, from the one source the crawl files read:
 * what the site says it is for (its /.well-known/agent.json purpose, falling back to the crawl file's
 * description), where its MCP server is when it has one, and whether it answered at all — a site that
 * is down is listed plainly as not answering, never dressed up and never dropped. The network's own
 * MCP tools (openvibe.services/mcp tools/list) and five tested recipes follow, with the exact calls.
 *
 * Data is gathered live (each site's agent.json, 1.5 s timeout, in parallel) and cached for an hour;
 * the page renders from that snapshot, so a slow or dead site can delay at most its own timeout and
 * never break the page. The same render is the page's Markdown twin (server/agent-pages.js).
 */
const seo = require('openvibe-shared/seo');
const icons = require('openvibe-shared/ov-icons');
const fs = require('fs');
const path = require('path');
// crawl-sites.json is not in openvibe-shared's exports map, so read it beside the resolved footer module
// (the installed package's root) rather than through a subpath the map refuses.
function loadCrawl() {
    try {
        const file = path.join(path.dirname(require.resolve('openvibe-shared/footer')), 'crawl-sites.json');
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
        console.warn('[agents] crawl-sites.json unreadable:', err.message);
        return { groups: [], sites: [] };
    }
}
const crawl = loadCrawl();

const esc = seo.esc;
const TTL_MS = 3600_000;
const SITE_TIMEOUT_MS = 1500;
const MCP_TIMEOUT_MS = 3000;
const MCP_URL = 'https://openvibe.services/mcp';
const DELEGATED_DOCS = 'https://github.com/OpenVibers/OpenVibe.Network/blob/main/docs/developer-projects.md';

let cache = { at: 0, value: null, inflight: null };
function resetCache() { cache = { at: 0, value: null, inflight: null }; }

/** An MCP server address from an agent.json `mcp` field: a string, or the usual object spellings. */
function mcpUrl(mcp) {
    const raw = typeof mcp === 'string' ? mcp : (mcp && typeof mcp === 'object' ? mcp.url || mcp.endpoint || mcp.server || mcp.http : '');
    if (!raw) return '';
    try {
        const u = new URL(String(raw));
        return u.protocol === 'https:' ? u.href : '';
    } catch { return ''; }
}

function createGuardedTransport({ lookup = safeLookup, request = https.request } = {}) {
    return function guarded(url, { method = 'GET', headers = {}, body, timeoutMs = 3000 } = {}) {
        return new Promise((resolve, reject) => {
            let u;
            try { u = new URL(url); } catch (e) { return reject(e); }
            if (u.protocol !== 'https:') return reject(new Error('MCP and descriptor URLs must use https'));
            let settled = false;
            let timer = null;
            const done = (err, value) => {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                if (err) reject(err); else resolve(value);
            };
            const req = request(u, { method, headers, lookup, agent: false }, (res) => {
                if (res.statusCode >= 300 && res.statusCode < 400) { res.destroy(); return done(new Error('redirect refused')); }
                const chunks = []; let size = 0;
                res.on('data', (chunk) => {
                    size += chunk.length;
                    if (size > 256 * 1024) { req.destroy(); return done(new Error('response too large')); }
                    chunks.push(chunk);
                });
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf8');
                    if (res.statusCode < 200 || res.statusCode >= 300) return done(new Error(`status ${res.statusCode}`));
                    try { done(null, { ok: true, status: res.statusCode, json: async () => JSON.parse(text) }); } catch (e) { done(e); }
                });
                res.on('error', done);
            });
            timer = setTimeout(() => { req.destroy(); done(Object.assign(new Error('request deadline exceeded'), { code: 'ETIMEDOUT' })); }, timeoutMs);
            req.on('error', done);
            if (body != null) req.write(body);
            req.end();
        });
    };
}
const guardedTransport = createGuardedTransport();

async function fetchJson(fetchImpl, url, timeoutMs, init = {}) {
    if (fetchImpl === globalThis.fetch) {
        const res = await guardedTransport(url, { method: init.method || 'GET', headers: init.headers, body: init.body, timeoutMs });
        return res.json();
    }
    const res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res || !res.ok) throw new Error(`status ${res && res.status}`);
    return res.json();
}

async function siteRow(site, fetchImpl) {
    let host = '';
    try { host = new URL(site.url).host; } catch { /* fall through: the row still lists plainly */ }
    const base = { id: site.id, name: site.name, host, url: site.url, group: site.group, purpose: site.description || '', mcp: '', down: true };
    if (!host) return base;
    try {
        const j = await fetchJson(fetchImpl, `https://${host}/.well-known/agent.json`, SITE_TIMEOUT_MS);
        return {
            ...base,
            name: (j && j.name) || site.name,
            purpose: (j && j.purpose) || site.description || '',
            mcp: mcpUrl(j && j.mcp),
            down: false,
        };
    } catch {
        return base;
    }
}

async function gatherMcp(fetchImpl) {
    try {
        const j = await fetchJson(fetchImpl, MCP_URL, MCP_TIMEOUT_MS, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        const tools = (j && j.result && Array.isArray(j.result.tools)) ? j.result.tools : [];
        return { ok: true, tools: tools.map((t) => ({ name: String(t.name || ''), description: String(t.description || '').split('\n')[0].trim() })).filter((t) => t.name) };
    } catch {
        return { ok: false, tools: [] };
    }
}

/** The page's data snapshot: every crawl site with what it answered, plus the network MCP tools. Cached an hour. */
async function gather({ fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
    const t = now();
    if (cache.value && t - cache.at < TTL_MS) return cache.value;
    if (cache.inflight) return cache.inflight;
    cache.inflight = (async () => {
        const [sites, mcp] = await Promise.all([
            Promise.all((crawl.sites || []).map((s) => siteRow(s, fetchImpl))),
            gatherMcp(fetchImpl),
        ]);
        const value = { at: t, sites, mcp, groups: crawl.groups || [] };
        cache = { at: t, value, inflight: null };
        return value;
    })();
    return cache.inflight;
}

const RECIPES = [
    {
        title: 'Who is live now, and what is their chat saying?',
        body: 'No sign-in needed. The streams list is public JSON; the chat briefs are the same summaries the site shows its staff, readable by anyone.',
        calls: [
            '# everyone live right now (streams[].user_id, title, viewer_count)',
            'curl -s https://openvibe.live/api/streams',
            '',
            "# one streamer's chat, summarized (insight is null until their room has been talked in)",
            'curl -s https://openvibe.live/api/chat/ai/user/<user_id>',
            '',
            '# the whole network\'s chat, summarized',
            'curl -s https://openvibe.live/api/chat/ai/global',
        ],
    },
    {
        title: 'Find a converter on Tools and run it',
        body: 'Search the catalog, then run the tool. Anonymous calls run on the lowest tier; a sign-in token raises the limit.',
        calls: [
            "curl -s 'https://openvibe.tools/api/v1/tools?q=base64'",
            '',
            "curl -s -X POST https://openvibe.tools/api/v1/tools/base64/run \\",
            "  -H 'Content-Type: application/json' \\",
            '  -d \'{"input":{"text":"hello","mode":"encode"}}\'',
            '# -> {"state":"succeeded","result":{"text":"aGVsbG8="}}',
        ],
    },
    {
        title: 'Read any wiki page as Markdown',
        body: 'Every wiki page has a Markdown twin at its own address plus .md — the same words, no chrome.',
        calls: [
            'curl -s https://openvibe.wiki/index.md',
            '',
            '# any page: https://openvibe.wiki/<page>.md',
        ],
    },
    {
        title: 'Post on Community for a person',
        body: 'With the person\'s sign-in token, a post is theirs. An agent the person authorized posts as that person too — an OpenVibe agent token or a delegated person token (scope write) with X-OV-Origin: agent — and every post or comment it makes is labelled "via <agent name>" beside the person\'s name, under the person\'s own limits and moderation. The person revokes the agent from their account and its posting stops at once. Community\'s llms.txt has the full "Posting for a person" section with every call: https://openvibe.community/llms.txt',
        calls: [
            "# the person posting (their Network sign-in token)",
            'curl -s -X POST https://openvibe.community/api/v1/spaces/<space>/threads \\',
            '  -H "Authorization: Bearer $TOKEN" -H \'Content-Type: application/json\' \\',
            '  -d \'{"title":"Hello","body":"Markdown here"}\'',
            '',
            '# an agent posting for a person (their agent token; the post is the person\'s, labelled "via <agent>")',
            'curl -s -X POST https://openvibe.community/api/v1/spaces/general/threads \\',
            '  -H "Authorization: Bearer $AGENT_TOKEN" -H \'X-OV-Origin: agent\' -H \'Content-Type: application/json\' \\',
            '  -d \'{"title":"Hello","body":"Markdown here"}\'',
        ],
    },
    {
        title: 'Follow a streamer for a person',
        body: 'One call with the person\'s sign-in token; the follow is theirs and lands in their follow list.',
        calls: [
            'curl -s -X POST https://openvibe.live/api/streams/channel/<username>/follow \\',
            '  -H "Authorization: Bearer $TOKEN"',
        ],
    },
];

const shareCard = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared') || 'https://openvibe.network/assets/logo-512.png';

function siteCard(row) {
    const mcp = row.mcp
        ? `<small class="agents-mcp">MCP: <a href="${esc(row.mcp)}">${esc(row.mcp.replace(/^https?:\/\//, ''))}</a></small>`
        : '<small class="agents-mcp">No MCP server</small>';
    const state = row.down ? '<small>Not answering right now</small>' : '';
    return `<div class="agents-site"><a class="sc-card" id="${esc(row.id)}" href="${esc(row.url)}"><span><b>${esc(row.name)}</b><small>${esc(row.purpose)}</small>${state}</span></a>${mcp}</div>`;
}

function render({ releaseId = '', data } = {}) {
    if (!data) return '';
    const groups = (data.groups || []).map((group) => ({
        group,
        sites: data.sites.filter((s) => s.group === group.id),
    })).filter((x) => x.sites.length);
    const grouped = new Set(groups.flatMap((x) => x.sites.map((s) => s.id)));
    const rest = data.sites.filter((s) => !grouped.has(s.id));
    if (rest.length) groups.push({ group: { id: 'more', name: 'More' }, sites: rest });
    const title = 'OpenVibe, for AI agents';
    const desc = 'Everything an AI agent can read and do on OpenVibe: every site, its MCP server, and five tested recipes.';
    const jump = `<nav class="sites-jump" aria-labelledby="h-jump"><h2 id="h-jump">On this page</h2><ol>`
        + groups.map(({ group, sites }) => `<li><a href="#group-${esc(group.id)}">${esc(group.name)}<small>${sites.length}</small></a></li>`).join('')
        + `<li><a href="#recipes">Recipes</a></li><li><a href="#mcp">The network's MCP tools</a></li></ol></nav>`;
    const sitesHtml = groups.map(({ group, sites }) => `<section class="sc-sec" id="group-${esc(group.id)}" aria-labelledby="h-${esc(group.id)}"><h2 id="h-${esc(group.id)}">${esc(group.name)}</h2><div class="sc-grid">${sites.map(siteCard).join('')}</div></section>`).join('\n');
    const recipesHtml = RECIPES.map((r, i) => `<section class="sc-sec" id="recipe-${i + 1}" aria-labelledby="hr-${i + 1}">
<h3 id="hr-${i + 1}">${i + 1}. ${esc(r.title)}</h3><p>${esc(r.body)}</p>
<div class="sc-code"><figure><pre tabindex="0" role="region" aria-labelledby="hr-${i + 1}"><code>${esc(r.calls.join('\n'))}</code></pre></figure></div>
</section>`).join('\n');
    const mcpHtml = data.mcp.ok
        ? `<p>${esc(data.mcp.tools.length)} tools, live from <a href="${esc(MCP_URL)}">openvibe.services/mcp</a> (tools/list):</p><ul>${data.mcp.tools.map((t) => `<li><code>${esc(t.name)}</code>${t.description ? ` — ${esc(t.description)}` : ''}</li>`).join('')}</ul>`
        : `<p>The network's MCP server (<a href="${esc(MCP_URL)}">openvibe.services/mcp</a>) did not answer just now; its tools are listed in its own agent.json and docs.</p>`;
    const ld = {
        '@context': 'https://schema.org', '@type': 'WebPage',
        name: title, description: desc, url: 'https://openvibe.network/agents',
        isPartOf: { '@id': 'https://openvibe.network/#site' },
        publisher: { '@type': 'Organization', '@id': 'https://openvibe.network/#org', name: 'OpenVibe' },
        mainEntity: seo.jsonLd.itemList(title, data.sites.map((s) => ({ name: s.name, url: s.url, description: s.purpose }))),
    };
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · OpenVibe.Network</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://openvibe.network/agents">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="website"><meta property="og:url" content="https://openvibe.network/agents">
<meta property="og:site_name" content="OpenVibe.Network"><meta property="og:image" content="${esc(shareCard)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(shareCard)}">
${require('../boost').meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<link rel="stylesheet" href="/shared/showcase.css">
<script src="/shared/theme-loader.js" defer></script>
${seo.jsonLdTag(ld)}
</head>
<body>
<main class="sc-main">
<h1>OpenVibe, for AI agents</h1>
<p class="sc-lede">One front door for the whole network: what each site is for, whether it answered just now, where its MCP server is, the network's own tools, and five things agents commonly come to do — with the exact calls. Everything here is gathered live from each site's own <code>/.well-known/agent.json</code>, cached for an hour; a site that does not answer is listed plainly as not answering.</p>
${jump}
${sitesHtml}
<section class="sc-sec" id="recipes" aria-labelledby="h-recipes"><h2 id="h-recipes">Recipes</h2>
<p class="sc-lede">Tested against production when this page was written. Where a call needs a person's sign-in, it says so and sends their token — an agent never borrows a person's credentials to do these; it acts with the person's token or with delegated grants (below).</p>
${recipesHtml}</section>
<section class="sc-sec" id="mcp" aria-labelledby="h-mcp"><h2 id="h-mcp">The network's MCP tools</h2>
${mcpHtml}
<p>Sign in once with OpenVibe and your agent acts with <strong>delegated tokens</strong>: grants you give it, inside a ceiling you set, revocable any time — <a href="${esc(DELEGATED_DOCS)}">delegated tokens and agent grants in the developer docs</a>.</p></section>
</main>
</body>
</html>`;
}

/** Gather (cached an hour) and render. Never throws: a dead site or a dead MCP becomes a plain line. */
async function renderPage({ releaseId = '', fetchImpl, now } = {}) {
    let data = null;
    try { data = await gather({ fetchImpl, now }); } catch { data = null; }
    if (!data) data = { sites: (crawl.sites || []).map((s) => ({ ...s, down: true, mcp: '', purpose: s.description || '' })), mcp: { ok: false, tools: [] }, groups: crawl.groups || [] };
    return render({ releaseId, data });
}

module.exports = { gather, render, renderPage, resetCache, RECIPES, mcpUrl, createGuardedTransport, TTL_MS };
