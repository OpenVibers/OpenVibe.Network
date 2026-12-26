'use strict';
/**
 * GET /ai: what AI did for OpenVibe in the last 24 completed hours, for anyone, drawn on the server.
 *
 * The counts are OpenVibe.AI's own (GET /api/v1/work-day: finished runs of the sites' own work, by workflow and by
 * hour; nobody is in them). This page gives each workflow its plain words and the site it was done for.
 * Read at most every five minutes, behind the visitor: an old answer is shown while the next one is fetched. When AI has
 * not answered once, the page says so; it never shows a zero for a number it does not have.
 *
 * Until 2026-12-26 the page drew GET /api/v1/ai/activity, the consent-aware event counts (server/ai-activity.js), which no
 * site feeds yet: it said "No public counts were published for this window" to everybody (the owner: "Seems like this
 * feature doesn't really work"). That API stays for the day it has something to say.
 */
const seo = require('openvibe-shared/seo');
const icons = require('openvibe-shared/ov-icons');
const { SITES, ICON_ALIAS } = require('./frame/sites');
const pageLinks = require('./frame/page-links');

const esc = seo.esc;
const shareCard = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared');
const TTL_MS = 5 * 60_000;
const exact = (n) => Math.round(Number(n)).toLocaleString('en-US');

// The work by the site it was done for: a sentence about what it is, then each workflow's words after its number.
const AREAS = [
    { site: 'live', name: 'Watching the streams', text: 'AI looks at a stream while it runs, says what is happening and keeps the best moments.', href: 'https://openvibe.live/', work: {
        'live.stream.describe_frame': 'looks at the picture', 'live.stream.summarize': 'summaries of what happened', 'live.moments.pick': 'moments picked out',
        'live.moments.rank': 'rounds of ranking them', 'live.stream.titles': 'title ideas', 'live.stream.recap': 'recaps after a stream',
        'live.media.overview': 'recordings summed up', 'live.translate': 'translations', 'live.hero.slogans': 'lines for the home page', 'live.home.star': 'streamers of the day chosen',
        'live.complete': 'other short texts',
    } },
    { site: 'live', icon: 'news', name: 'Writing The Rundown', text: 'What streamers talked about, turned into something you can read.', href: 'https://openvibe.live/rundown', work: {
        'live.rundown.segment': 'stretches of talk written up', 'live.rundown.topic': 'topics written', 'live.rundown.today': 'updates of the day’s summary', 'live.rundown.episode': 'episodes finished',
    } },
    { site: 'search', name: 'Learning what pages mean', text: 'So search finds a page by what it is about, not only by its words.', href: 'https://search.openvibe.network/', work: { 'ai.embed': 'pages and posts read' } },
    { site: 'tours', name: 'Telling you about places', text: 'Short, sourced stories for the travel guide.', href: 'https://openvibe.tours/', work: { 'ai.summarize': 'places written about' } },
    { site: 'trade', name: 'Explaining prices', text: 'What moved, in plain words, beside the chart.', href: 'https://openvibe.trade/', work: { 'trade.summarize_market_context': 'market summaries' } },
    { site: 'blog', name: 'Keeping up with what’s new', text: 'Every change to OpenVibe sorted, and the bigger ones written up.', href: 'https://openvibe.blog/', work: {
        'blog.changelog.tag': 'changes sorted', 'blog.draft_post': 'posts drafted', 'blog.write_digest': 'digests written', 'blog.write_satire': 'jokes attempted', 'publishing.review_cited': 'sources checked',
    } },
    { site: 'chat', name: 'Answering in chat', text: 'Vibe replies in the public room when somebody asks.', href: 'https://openvibe.chat/', work: { 'chat.global': 'replies' } },
    { site: 'news', name: 'Reading the news', text: 'Stories summed up with their sources, then checked.', href: 'https://openvibe.news/', work: { 'news.summarize_story': 'stories summed up', 'news.review_brief': 'briefs checked' } },
    { site: 'food', name: 'Thinking up dinner', text: 'Recipe ideas from what people cook.', href: 'https://openvibe.food/', work: { 'food.suggest_recipes': 'rounds of recipe ideas' } },
];

/** AI's answer, checked: anything that is not a count of a workflow this page knows is left out. Null when it is no answer. */
function dayOf(body) {
    if (!body || !Array.isArray(body.work) || !Array.isArray(body.by_hour) || body.by_hour.length !== 24) return null;
    const from = Date.parse(body.from), to = Date.parse(body.as_of);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
    const n = new Map();
    for (const w of body.work) if (w && typeof w.workflow === 'string') n.set(w.workflow, Number.isSafeInteger(w.n) && w.n > 0 ? w.n : null);
    const areas = AREAS.map((a) => {
        const rows = Object.entries(a.work).filter(([k]) => n.has(k)).map(([k, words]) => ({ n: n.get(k), words })).sort((x, y) => (y.n || 0) - (x.n || 0));
        return { ...a, rows, total: rows.reduce((s, r) => s + (r.n || 0), 0) };
    }).filter((a) => a.rows.length).sort((a, b) => b.total - a.total);
    const hours = body.by_hour.map((h) => ({ at: Date.parse(h && h.hour), n: h && Number.isSafeInteger(h.n) && h.n > 0 ? h.n : 0 })).filter((h) => Number.isFinite(h.at));
    return { from, to, areas, hours, total: areas.reduce((s, a) => s + a.total, 0) };
}

const mark = (name) => `<span class="ov-icon aiw-mark" data-icon="${esc(name)}" data-ovi="${esc(name)}" data-fx="none" style="--ovi-size:40px">${icons.svg(name, 40)}</span>`;
const iconOf = (a) => { const s = SITES.find((x) => x.id === a.site); const i = a.icon || (s && s.icon) || a.site; return ICON_ALIAS[i] || i; };
const nameOf = (a) => { const s = SITES.find((x) => x.id === a.site); return s ? `OpenVibe.${s.name}` : 'OpenVibe'; };
const clock = (ms) => `<time datetime="${new Date(ms).toISOString()}" data-ov-time="day">${esc(new Date(ms).toISOString().slice(0, 16).replace('T', ' '))} UTC</time>`;

function chart(day) {
    const max = Math.max(1, ...day.hours.map((h) => h.n));
    const best = day.hours.reduce((a, h) => (h.n > a.n ? h : a), { n: 0 });
    const bars = day.hours.map((h, i) => `<i style="--h:${(h.n / max).toFixed(3)};--i:${i}" title="${new Date(h.at).toISOString().slice(11, 16)} UTC: ${exact(h.n)}"></i>`).join('');
    return `<figure class="aiw-chart"><div class="aiw-bars" role="img" aria-label="Every hour of the day; the busiest had ${exact(best.n)}">${bars}</div>
<figcaption><span>${clock(day.from)}</span><span>busiest hour: ${exact(best.n)}</span><span>${clock(day.to)}</span></figcaption></figure>`;
}

function card(a, i) {
    // One to four of a thing has no number of its own: those share one line under the rest.
    const few = a.rows.filter((r) => r.n == null).map((r) => r.words);
    const rows = a.rows.filter((r) => r.n != null).map((r) => `<li><b>${exact(r.n)}</b> <span>${esc(r.words)}</span></li>`).join('')
        + (few.length ? `<li class="aiw-few">${a.rows.length > few.length ? 'and a few ' : 'a few '}${esc(few.join(', '))}</li>` : '');
    return `<a class="aiw-card" href="${esc(a.href)}" style="--i:${i}">
<span class="aiw-top">${mark(iconOf(a))}<span class="aiw-name"><b>${esc(a.name)}</b><small>${esc(nameOf(a))}</small></span></span>
<span class="aiw-text">${esc(a.text)}</span><ul>${rows}</ul></a>`;
}

const CSS = `
.aiw{max-width:1120px;margin:0 auto;padding:28px 16px 64px}
.aiw-kicker{margin:0 0 6px;font-size:.8rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--accent)}
.aiw h1{margin:0;font-size:clamp(1.9rem,6vw,2.9rem);letter-spacing:-.03em;line-height:1.05}
.aiw-big{display:block;margin:18px 0 4px;font-size:clamp(3.4rem,17vw,7rem);font-weight:900;letter-spacing:-.05em;line-height:.95;font-variant-numeric:tabular-nums;color:var(--accent);background:linear-gradient(100deg,var(--accent),color-mix(in srgb,var(--accent) 45%,var(--text-primary)));-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.aiw-lede{margin:0;max-width:60ch;font-size:1.05rem;line-height:1.55;color:var(--text-secondary)}
.aiw-chart{margin:26px 0 34px;padding:16px;border-radius:18px;background:var(--bg-card);border:1px solid var(--border)}
.aiw-bars{display:grid;grid-template-columns:repeat(24,minmax(0,1fr));align-items:end;gap:clamp(2px,.6vw,6px);height:clamp(96px,24vw,170px)}
.aiw-bars i{display:block;height:max(3px,calc(var(--h)*100%));border-radius:5px 5px 2px 2px;background:linear-gradient(var(--accent),color-mix(in srgb,var(--accent) 40%,transparent));transform-origin:bottom;animation:aiw-rise .7s cubic-bezier(.2,.8,.2,1) calc(var(--i)*18ms) backwards}
.aiw-chart figcaption{display:flex;flex-wrap:wrap;justify-content:space-between;gap:4px 12px;margin-top:10px;font-size:.8rem;color:var(--text-muted);font-variant-numeric:tabular-nums}
.aiw-cards{columns:3 310px;column-gap:14px}
.aiw-card{break-inside:avoid;margin:0 0 14px;display:flex;flex-direction:column;gap:12px;min-width:0;padding:18px;border-radius:18px;background:var(--bg-card);border:1px solid var(--border);color:inherit;text-decoration:none;transition:border-color .2s,transform .2s;animation:aiw-in .5s ease calc(var(--i)*50ms) backwards}
.aiw-card:hover,.aiw-card:focus-visible{border-color:var(--accent);transform:translateY(calc(-3px*var(--ov-move,1)))}
.aiw-card:active{transform:scale(.99)}
.aiw-top{display:flex;align-items:center;gap:12px;min-width:0}
.aiw-mark{flex:none;display:grid;place-items:center;width:40px;height:40px}
.aiw-name{display:flex;flex-direction:column;min-width:0}
.aiw-name b{font-size:1.08rem;line-height:1.25}
.aiw-name small{font-size:.82rem;color:var(--text-muted)}
.aiw-text{font-size:.94rem;line-height:1.5;color:var(--text-secondary)}
.aiw-card li.aiw-few{display:block;line-height:1.45;color:var(--text-muted)}
.aiw-card ul{display:grid;gap:7px;margin:0;padding:12px 0 0;border-top:1px solid var(--border);list-style:none}
.aiw-card li{display:flex;align-items:baseline;gap:8px;font-size:.92rem;color:var(--text-secondary)}
.aiw-card li b{flex:none;min-width:3.4em;text-align:right;font-size:1.05rem;color:var(--text-primary);font-variant-numeric:tabular-nums}
.aiw-note{margin:34px 0 0;max-width:72ch;font-size:.9rem;line-height:1.6;color:var(--text-muted)}
.aiw-note h2{margin:0 0 6px;font-size:1rem;color:var(--text-secondary)}
@keyframes aiw-rise{from{transform:scaleY(0)}}
@keyframes aiw-in{from{opacity:0;transform:translateY(calc(14px*var(--ov-move,1)))}}
html[data-ov-motion="off"] .aiw *{animation:none;transition:none}`;

function render(day, { releaseId = '' } = {}) {
    const title = 'AI at work: what AI did for OpenVibe today';
    const desc = 'What AI did across OpenVibe in the last 24 hours: streams watched, talk written up, pages read for search, prices explained. Counts only, open to everyone.';
    const body = day && day.total
        ? `<span class="aiw-big">${exact(day.total)}</span>
<p class="aiw-lede">things AI finished for OpenVibe’s sites in the last 24 hours. Here is what they were.</p>
</header>
${chart(day)}
<section class="aiw-cards" aria-label="What it did">${day.areas.map(card).join('')}</section>`
        : `<p class="aiw-lede" role="status">The counts can’t be read right now. They come back by themselves: try again in a minute.</p>
</header>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · OpenVibe.Network</title>
<meta name="description" content="${esc(desc)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://openvibe.network/ai">
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:type" content="website"><meta property="og:url" content="https://openvibe.network/ai"><meta property="og:image" content="${esc(shareCard)}"><meta property="og:image:alt" content="OpenVibe.Network: one account for every OpenVibe site"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="${esc(shareCard)}">
${require('./boost').meta(releaseId)}
${require('openvibe-shared/app-icon').headTags({ site: 'network', iconBase: '/assets' })}
<meta name="color-scheme" content="dark light">
<!--ov:look-boot-->
<script src="/shared/theme-loader.js" defer></script>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-card:#0f1729;--border:#1f2d47;--accent:#3b82f6;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
a{color:var(--accent)}
${icons.CSS}
${CSS}
</style>
</head>
<body>
<div id="navbar-mount"></div>
${require('openvibe-shared/frame').noscriptNav({ name: 'OpenVibe.Network', links: [{ label: 'Open stats', href: '/stats' }, { label: 'Privacy', href: '/privacy' }] })}
<main class="aiw" id="main">
<header>
<p class="aiw-kicker">The last 24 hours</p>
<h1>AI at work</h1>
${body}
<aside class="aiw-note"><h2>What is counted</h2>
<p>Finished work AI did for the sites themselves. What you ask AI for yourself, in a chat or a tool, isn’t in these numbers, and nobody’s name, prompt or answer is. “A few” means one to four. <a href="/stats">Every site’s numbers</a> · <a href="/privacy">Privacy</a></p></aside>
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
<script src="/shared/navbar.js" defer></script>
<script src="/js/account-safety.js" defer></script>
${require('./boost').SCRIPT}
<script>document.addEventListener('DOMContentLoaded',function(){try{if(window.OpenVibeNavbar)OpenVibeNavbar.init({service:'network',apiBase:location.origin,links:${JSON.stringify(pageLinks.NETWORK)}});}catch(e){}});</script>
</body>
</html>`;
}

/** AI's counts, kept: at most one read at a time, the last good answer shown for up to a day while AI does not answer. */
function createDay({ aiUrl, fetchImpl = globalThis.fetch, now = Date.now, ttlMs = TTL_MS, log = console }) {
    let kept = null, asked = 0, reading = null;
    const read = () => {
        reading ||= (async () => {
            asked = now();
            try {
                const r = await fetchImpl(`${String(aiUrl).replace(/\/+$/, '')}/api/v1/work-day`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000) });
                const day = r.ok ? dayOf(await r.json()) : null;
                if (day) kept = { day, at: now() };
            } catch (err) { log.warn(`[AI at work] ${String(err && err.message).slice(0, 120)}`); }
        })().finally(() => { reading = null; });
        return reading;
    };
    return async () => {
        if (!kept) await read();
        else if (now() - asked >= ttlMs) void read();
        return kept && now() - kept.at < 24 * 3_600_000 ? kept.day : null;
    };
}

function mount(app, { aiUrl = 'http://127.0.0.1:4700', releaseId = '', fetchImpl, now, log, day = createDay({ aiUrl, fetchImpl, now, log }), applyLook = require('./look-boot').apply } = {}) {
    app.get('/ai', async (_req, res, next) => {
        try {
            const d = await day();
            res.set('Cache-Control', d ? 'public, max-age=60' : 'no-store').type('html').send(applyLook(render(d, { releaseId })));
        } catch (err) { next(err); }
    });
}

module.exports = { mount, render, dayOf, createDay, AREAS };
