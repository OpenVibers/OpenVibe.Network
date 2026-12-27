'use strict';
// Public aggregates and published examples, shared by /ai and the feed highlight.
const seo = require('openvibe-shared/seo');
const icons = require('openvibe-shared/ov-icons');
const { SITES } = require('./frame/sites');
const { createExamples } = require('./ai-work-examples');
const pageLinks = require('./frame/page-links');

const esc = seo.esc;
const shareCard = require('openvibe-shared/social').url('network', 'https://openvibe.network/shared');
const TTL_MS = 5 * 60_000;
const exact = (n) => Math.round(Number(n)).toLocaleString('en-US');

// The work by the site it was done for: a sentence about what it is, then each workflow's words after its number.
const AREAS = [
    { site: 'live', name: 'Watching the streams', text: 'AI looks at a stream while it runs, says what is happening and keeps the best moments.', href: 'https://openvibe.live/', work: {
        'live.stream.describe_frame': 'looks at the picture', 'live.stream.summarize': 'summaries of what happened', 'live.moments.pick': 'moments picked out',
        'live.moments.rank': 'moment selections compared', 'live.stream.titles': 'title ideas', 'live.stream.recap': 'recaps after a stream',
        'live.media.overview': 'recordings summed up', 'live.translate': 'translations', 'live.hero.slogans': 'lines for the home page', 'live.home.star': 'streamers of the day chosen',
        'live.complete': 'other short texts',
    } },
    { site: 'live', key: 'rundown', name: 'Writing The Rundown', text: 'What streamers talked about, turned into something you can read.', href: 'https://openvibe.live/rundown', work: {
        'live.rundown.segment': 'stretches of talk written up', 'live.rundown.topic': 'topics written', 'live.rundown.today': 'updates of the day’s summary', 'live.rundown.episode': 'episodes finished',
    } },
    { site: 'search', name: 'Learning what pages mean', text: 'So search finds a page by what it is about, not only by its words.', href: 'https://search.openvibe.network/', work: { 'ai.embed': 'pages and posts read' } },
    { site: 'tours', name: 'Telling you about places', text: 'Short, sourced stories for the travel guide.', href: 'https://openvibe.tours/', work: { 'ai.summarize': 'places written about' } },
    { site: 'trade', name: 'Explaining prices', text: 'What moved, in plain words, beside the chart.', href: 'https://openvibe.trade/', work: { 'trade.summarize_market_context': 'market summaries' } },
    { site: 'blog', name: 'Keeping up with what’s new', text: 'Every change to OpenVibe sorted, and the bigger ones written up.', href: 'https://openvibe.blog/', work: {
        'blog.changelog.tag': 'changes sorted', 'blog.draft_post': 'posts drafted', 'blog.write_digest': 'digests written', 'blog.write_satire': 'satirical drafts', 'publishing.review_cited': 'sources checked',
    } },
    { site: 'news', name: 'Reading the news', text: 'Stories summed up with their sources, then checked.', href: 'https://openvibe.news/', work: { 'news.summarize_story': 'stories summed up', 'news.review_brief': 'briefs checked' } },
    { site: 'food', name: 'Thinking up dinner', text: 'Recipe ideas from what people cook.', href: 'https://openvibe.food/', work: { 'food.suggest_recipes': 'recipe collections' } },
]
    // Seven colours a stacked chart keeps apart, in the order the areas stand. The sites' own hues put four greens on each
    // other (12-27: Live, Search, Blog and Food), and the festive look moves them besides.
    .map((a, i) => ({ ...a, key: a.key || a.site, color: `hsl(${['352 74% 58%', '28 88% 58%', '204 80% 56%', '282 62% 66%', '46 90% 56%', '168 62% 45%', '326 70% 66%', '92 48% 50%', '232 70% 70%'][i % 9]})` }));

const validCount = (n) => Number.isSafeInteger(n) && n >= 0 ? n : null;
function counts(work) {
    const map = new Map((Array.isArray(work) ? work : []).filter(Boolean).map((w) => [w.workflow, validCount(w.n)]));
    return Object.fromEntries(AREAS.map((a) => [a.key, Object.keys(a.work).reduce((n, w) => n + (map.get(w) || 0), 0)]));
}
function period(p) {
    if (!p || !Array.isArray(p.work)) return null;
    const values = counts(p.work), facts = {};
    for (const k of ['average_ms', 'timed_runs', 'own_runs', 'lent_runs', 'located_runs']) facts[k] = validCount(p.facts?.[k]);
    return { total: Object.values(values).reduce((n, x) => n + x, 0), values, facts };
}
function dayOf(body) {
    if (!body || !Array.isArray(body.by_hour) || body.by_hour.length !== 24 || !period(body)) return null;
    const from = Date.parse(body.from), to = Date.parse(body.as_of);
    if (!Number.isFinite(from) || !Number.isFinite(to) || to - from !== 24 * 3600000) return null;
    const bins = (rows) => rows.map((h) => ({ at: Date.parse(h?.hour), values: counts(h?.work) }));
    if (body.by_hour.some((h) => !Array.isArray(h?.work))) return null;
    const hours = bins(body.by_hour);
    if (hours.some((h, i) => h.at !== from + i * 3600000)) return null;
    if (body.history != null && (!Array.isArray(body.history) || body.history.length !== 720 || body.history.some((h) => !Array.isArray(h?.work)))) return null;
    const history = Array.isArray(body.history) ? bins(body.history) : [];
    if (history.some((h, i) => h.at !== to - (720 - i) * 3600000)) return null;
    return { from, to, ...period(body), hours, history, previous: period(body.comparisons?.previous_day),
        lastWeek: period(body.comparisons?.previous_week), week: period(body.periods?.week), month: period(body.periods?.month),
        previousWeek: period(body.periods?.week?.previous), previousMonth: period(body.periods?.month?.previous) };
}
// The compact feed groups the very same released area totals as /ai; no extra read or different time window.
// Every area belongs to exactly one kind, and an incomplete or inconsistent breakdown remains unavailable.
const WORK_KINDS = [
    { key: 'stream', label: 'Stream work', areas: ['live', 'rundown'] },
    { key: 'search', label: 'Pages read', areas: ['search'] },
    { key: 'writing', label: 'Writing and ideas', areas: ['tours', 'trade', 'blog', 'news', 'food'] },
];
function workKinds(day) {
    if (!day?.values || validCount(day.total) === null) return null;
    const kinds = [];
    for (const { key, label, areas } of WORK_KINDS) {
        const counts = areas.map((area) => validCount(day.values[area]));
        if (counts.some((n) => n === null)) return null;
        const count = counts.reduce((sum, n) => sum + n, 0);
        if (validCount(count) === null) return null;
        kinds.push({ key, label, count });
    }
    return kinds.reduce((sum, k) => sum + k.count, 0) === day.total ? kinds : null;
}
const nameOf = (a) => { const site = SITES.find((x) => x.id === a.site); return site ? `OpenVibe.${site.name}` : 'OpenVibe'; };
const date = (ms) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
const difference = (n, old) => old == null ? 'Comparison unavailable' : `${n - old > 0 ? '+' : n - old < 0 ? '−' : ''}${exact(Math.abs(n - old))}${old ? ` (${n - old > 0 ? '+' : ''}${Math.round((n - old) / old * 100)}%)` : ''}`;
function view(day, range) {
    const selected = range === '7d' ? day.week : range === '30d' ? day.month : day;
    const previous = range === '7d' ? day.previousWeek : range === '30d' ? day.previousMonth : day.previous;
    const length = range === '7d' ? 168 : range === '30d' ? 720 : 24;
    const source = length === 24 ? day.hours : day.history.slice(-length);
    const rows = [];
    for (let i = 0; i < source.length; i += length === 24 ? 1 : 24) {
        const chunk = source.slice(i, i + (length === 24 ? 1 : 24)), values = {};
        for (const h of chunk) for (const [k, n] of Object.entries(h.values)) values[k] = (values[k] || 0) + n;
        rows.push({ label: `${date(chunk[0].at)} – ${date(chunk.at(-1).at + 3600000)}`, short: new Date(chunk[0].at).toISOString().slice(length === 24 ? 11 : 5, length === 24 ? 16 : 10), values });
    }
    return { selected, previous, rows, label: range === '7d' ? '7 days' : range === '30d' ? '30 days' : '24 hours' };
}
function card(a, current, previous, rows, examples) {
    const n = current.values[a.key], old = previous?.values[a.key];
    return `<article class="aiw-card" style="--site-color:${a.color};--accent:${a.color}">
<div class="aiw-top">${icons.appHtml(a.site, { size: 44 })}<div><h3><a href="${a.href}">${esc(a.name)}</a></h3><small>${esc(nameOf(a))}</small></div></div>
<div class="ovm-tiles ovm-tiles--plain"><div class="ovm-tile"><span class="ovm-label">Finished work</span><strong class="ovm-value">${exact(n)}</strong><span class="ovm-sub">${difference(n, old)} vs previous period</span></div></div>
<div data-ai-spark="${a.key}"></div><p class="aiw-text">${esc(a.text)}</p>
${examples.length ? `<div class="aiw-results"><h4>Latest public results</h4>${examples.map((x) => `<a class="aiw-result" href="${esc(x.url)}">${x.image ? `<img src="${esc(x.image)}" alt="" width="112" height="72" loading="lazy" referrerpolicy="no-referrer">` : ''}<span>${esc(x.title)}<small>${x.published_at ? esc(new Date(x.published_at).toISOString().slice(0, 10)) + ' · ' : ''}Read on ${esc(nameOf(a))} ↗</small></span></a>`).join('')}</div>` : ''}</article>`;
}
function chart(rows) {
    return `<div id="aiw-chart"></div><details class="aiw-table"><summary>Read the chart as a table</summary><div><table><caption>Finished work by interval (UTC)</caption><thead><tr><th>Interval</th>${AREAS.map((a) => `<th>${esc(a.name)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr><th>${esc(r.label)}</th>${AREAS.map((a) => `<td>${exact(r.values[a.key] || 0)}</td>`).join('')}</tr>`).join('')}</tbody></table></div></details>`;
}
const CSS = `
main.aiw{width:100%;max-width:1280px;margin:0 auto;padding:38px 24px 64px}
.aiw-kicker{margin:0 0 10px;font-size:13px;font-weight:700;letter-spacing:.1em;text-transform:uppercase;color:var(--text-secondary)}
.aiw h1{margin:0;font-size:clamp(34px,5vw,56px);letter-spacing:-.04em;line-height:1.1}
.aiw-hero{display:grid;grid-template-columns:1fr 1fr;align-items:center;gap:40px;padding:28px 0 32px}
.aiw-big{display:block;font-size:clamp(60px,9vw,112px);font-weight:800;letter-spacing:-.06em;line-height:1.1;font-variant-numeric:tabular-nums}
.aiw-lede{max-width:60ch;line-height:1.6;color:var(--text-secondary);margin:10px 0}
.aiw-comparisons{display:grid;gap:20px}.aiw-comparisons strong{display:block;font-size:28px;letter-spacing:-.02em}.aiw-comparisons span{font-size:14px;color:var(--text-secondary)}
.aiw-panel{background:var(--bg-card);border:1px solid var(--border);border-radius:22px;padding:24px;margin:8px 0 32px}
.aiw-panel-head{display:flex;gap:16px;justify-content:space-between;align-items:center;margin-bottom:20px}.aiw h2{font-size:22px;letter-spacing:-.02em;margin:0}
.aiw-ranges{display:flex;gap:4px;flex:none}.aiw-ranges a{display:flex;align-items:center;justify-content:center;min-height:44px;min-width:64px;padding:8px 12px;border-radius:24px;color:var(--text-secondary);text-decoration:none;font-size:14px}.aiw-ranges a[aria-current]{background:var(--text-primary);color:var(--bg-primary)}
.aiw-facts{list-style:none;display:flex;flex-wrap:wrap;gap:12px 28px;padding:0;margin:18px 0 0;color:var(--text-secondary);font-size:14px;line-height:1.6}
.aiw-cards{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:18px;margin-top:18px;align-items:stretch}
.aiw-card{display:flex;flex-direction:column;gap:18px;min-width:0;padding:22px;border:1px solid var(--border);border-top:3px solid var(--site-color);border-radius:20px;background:var(--bg-card)}
.aiw-top{display:flex;align-items:center;gap:12px}.aiw-top>div{min-width:0}.aiw h3{margin:0 0 4px;font-size:18px;line-height:1.3}.aiw h3 a{color:var(--text-primary);text-decoration:none}.aiw small{font-size:12px;color:var(--text-secondary)}
.aiw .ovm-value{font-size:38px}.aiw-text{margin:0;line-height:1.55;color:var(--text-secondary);font-size:14px}.aiw-results{margin-top:auto}.aiw-results h4{font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--text-secondary);margin:0 0 10px}
.aiw-result{display:flex;align-items:center;gap:12px;min-height:48px;padding:8px 0;color:var(--text-primary);text-decoration:none;font-weight:600;font-size:14px;line-height:1.45}.aiw-result img{width:100px;height:70px;object-fit:cover;border-radius:10px}.aiw-result small{display:block;margin-top:4px;font-weight:400}.aiw a:hover{text-decoration:underline}.aiw a:focus-visible,.aiw summary:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
.aiw-note{max-width:84ch;margin-top:32px;color:var(--text-secondary);font-size:14px;line-height:1.7}.aiw-note h2{font-size:16px}.aiw-table{font-size:13px;margin-top:12px}.aiw-table summary{cursor:pointer;min-height:44px;display:flex;align-items:center}.aiw-table>div{overflow:auto;max-height:360px}.aiw-table table{border-collapse:collapse}.aiw-table th,.aiw-table td{padding:8px;text-align:left;white-space:nowrap}
html[data-ov-motion=full] .aiw-result{transition:color .2s}
@media(max-width:1000px){.aiw-cards{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:640px){main.aiw{padding:28px 16px 48px}.aiw-hero{grid-template-columns:1fr;gap:20px}.aiw-comparisons{grid-template-columns:1fr 1fr;gap:14px}.aiw-comparisons strong{font-size:21px}.aiw-panel{padding:16px}.aiw-panel-head{align-items:flex-start;flex-direction:column}.aiw-cards{grid-template-columns:1fr}.aiw-facts{display:block}.aiw-facts li+li{margin-top:8px}}
`;

function render(day, { releaseId = '', range = '24h', examples = {} } = {}) {
    const title = 'AI at work: what AI did for OpenVibe today';
    const desc = 'What AI did across OpenVibe in the last 24 hours: streams watched, talk written up, pages read for search, prices explained. Counts only, open to everyone.';
    const selectedRange = ['7d', '30d'].includes(range) ? range : '24h';
    const v = day ? view(day, selectedRange) : null;
    const visible = day ? AREAS.filter((a) => v.selected?.values[a.key] || examples[a.key]?.length) : [];
    const facts = v?.selected?.facts;
    const busiest = day?.hours.reduce((best, h) => Object.values(h.values).reduce((n, x) => n + x, 0) > Object.values(best.values).reduce((n, x) => n + x, 0) ? h : best, day.hours[0]);
    const body = day ? `<div class="aiw-hero"><div><strong class="aiw-big">${exact(day.total)}</strong><p class="aiw-lede">pieces of work finished in the last 24 completed hours.<br>Through ${esc(date(day.to))}.</p></div><div class="aiw-comparisons"><div><strong>${difference(day.total, day.previous?.total)}</strong><span>vs the day before</span></div><div><strong>${difference(day.total, day.lastWeek?.total)}</strong><span>vs the same day last week</span></div></div></div></header>
<section class="aiw-panel" aria-labelledby="aiw-chart-title"><div class="aiw-panel-head"><h2 id="aiw-chart-title">What the work was made of</h2><nav class="aiw-ranges" aria-label="Time range">${[['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days']].map(([key, label]) => `<a href="/ai?range=${key}"${key === selectedRange ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav></div>
${v.selected ? `<p class="aiw-lede">${exact(v.selected.total)} finished · ${v.label} · ${selectedRange === '24h' ? 'hourly' : '24-hour'} intervals</p>${chart(v.rows)}` : '<p>This period is not available yet.</p>'}
<ul class="aiw-facts">${facts?.average_ms != null ? `<li>Average running time: <b>${esc(require('openvibe-shared/ov-metrics').format.ms(facts.average_ms))}</b> across ${exact(facts.timed_runs)} timed runs.</li>` : ''}${facts?.located_runs > 0 && facts.own_runs != null && facts.lent_runs != null ? `<li>Our computers: <b>${exact(facts.own_runs)}</b>; lent computers: <b>${exact(facts.lent_runs)}</b> — ${Math.round((facts.own_runs + facts.lent_runs) / facts.located_runs * 100)}% of ${exact(facts.located_runs)} runs with a recorded location.</li>` : ''}${busiest && day.total ? `<li>Busiest hour today: <b>${esc(date(busiest.at))}</b>.</li>` : ''}</ul></section>
<section aria-labelledby="aiw-results-title"><h2 id="aiw-results-title">From the work to the result</h2><p class="aiw-lede">${v.label} of work, with the newest things published for everyone.</p><div class="aiw-cards">${v.selected ? visible.map((a) => card(a, v.selected, v.previous, v.rows, examples[a.key] || [])).join('') : ''}</div></section>
<script type="application/json" id="aiw-data">${JSON.stringify({ rows: v.rows, series: visible.map(({ key, name, color }) => ({ key, label: name, color })) }).replace(/</g, '\\u003c')}</script>`
        : '<p class="aiw-lede" role="status">The counts can’t be read right now. Try again in a minute.</p></header>';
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
<link rel="stylesheet" href="/shared/ov-metrics.css">
<meta name="color-scheme" content="dark light">
<!--ov:look-boot-->
<script src="/shared/theme-loader.js" defer></script>
<style>
*,*::before,*::after{box-sizing:border-box}
:root{--bg-primary:#0a0f1c;--bg-secondary:#101828;--bg-card:#0f1729;--border:#1f2d47;--accent:#3b82f6;--text-primary:#e6edf7;--text-secondary:#96a7c2;--text-muted:#7386a3}
html,body{margin:0;background:var(--bg-primary);color:var(--text-primary);font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
html[data-theme=light],html[data-ov-theme=light],html[data-theme-mode=light]{--bg-primary:#f5f7fb;--bg-secondary:#fff;--bg-card:#fff;--border:#d7dfeb;--accent:#185dc2;--text-primary:#13213a;--text-secondary:#506079;--text-muted:#506079}
a{color:var(--accent)}
${icons.CSS}
${icons.APP_CSS}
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
<p>Finished work AI did for the sites themselves. What you ask AI for yourself, in a chat or a tool, isn’t in these numbers, and nobody’s name, prompt or answer is. Hourly counts below five are excluded from totals and comparisons. A finished step is not necessarily a finished publication. Unrecorded facts are left out. Public examples are read from each site’s publication list; a card may have no examples. <a href="/stats">Every site’s numbers</a> · <a href="/privacy">Privacy</a></p></aside>
</main>
${require('openvibe-shared/footer').ssr({ service: 'network', variant: 'compact' })}
<script src="/shared/ov-metrics.js" defer></script>
<script src="/js/ai-work.js" defer></script>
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

function mount(app, { aiUrl = 'http://127.0.0.1:4700', releaseId = '', fetchImpl, now, log, day = createDay({ aiUrl, fetchImpl, now, log }), examples = createExamples({ fetchImpl, now }), applyLook = require('./look-boot').apply } = {}) {
    app.get('/api/v1/ai/work', async (_req, res, next) => {
        try {
            const [d, results] = await Promise.all([day(), examples()]);
            if (!d || validCount(d.total) === null || !Number.isFinite(d.to)) return res.set('Cache-Control', 'no-store').status(503).json({ error: 'Counts unavailable' });
            const latest = Object.entries(results).flatMap(([site, rows]) => rows.map((x) => ({ site, ...x })))
                .filter((x) => Number.isFinite(Date.parse(x.published_at))).sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0] || null;
            return res.set('Cache-Control', 'public, max-age=60').json({ as_of: new Date(d.to).toISOString(), total: d.total,
                kinds: workKinds(d), previous_total: validCount(d.previous?.total), last_week_total: validCount(d.lastWeek?.total), latest });
        } catch (err) { next(err); }
    });
    app.get('/ai', async (req, res, next) => {
        try {
            const [d, results] = await Promise.all([day(), examples()]);
            res.set('Cache-Control', d ? 'public, max-age=60' : 'no-store').type('html').send(applyLook(render(d, { releaseId, range: req.query.range, examples: results })));
        } catch (err) { next(err); }
    });
}

module.exports = { mount, render, dayOf, createDay, AREAS };
