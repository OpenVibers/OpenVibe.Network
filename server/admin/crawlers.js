'use strict';
/**
 * Crawlers (the owner, 12-23: "a full breakdown of the crawlers that are going on our site and which ones are pulling the
 * most bandwidth"): a staff page in the admin, read-only, that blocks nobody.
 *
 *   GET /admin/crawlers           cards for today and 7 days (crawlers, people, OpenVibe's own services), and every
 *                                 crawler in a table: ?sort=bytes|requests, ?days=1|7|30
 *   GET /admin/crawlers/:agent    one crawler: who runs it and why, 30 days of requests, its sites and pages
 *
 * The numbers are OpenVibe.Report's traffic (its collector reads the nginx log of every site once; this page reads its
 * API through openvibe-sdk/report and never the log). They are counts: no address and no person reach this page. Who
 * runs a crawler and what for is OPERATORS below, one row per name the shared classifier
 * (openvibe-shared/analytics/agents) gives, with the page where its maker says so. An answer Report did not give is said
 * on the page, never shown as zero.
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const kit = require('openvibe-shared/kit');
const shell = require('openvibe-shared/shell');
const { WHO, WHO_LINE } = require('openvibe-shared/analytics/agents');
const { createClient } = require('openvibe-sdk/core');
const { createReportClient } = require('openvibe-sdk/report');
const { staffClaims } = require('../auth/staff-claims');

const VIEW = 'staff.site.view';

const PURPOSE = Object.freeze({
    search: 'Search', ai_training: 'AI training', ai_answers: 'AI answers', seo: 'SEO tool', preview: 'Link preview',
    monitor: 'Uptime check', unknown: 'Unknown',
});
// A name with no row here: what its kind says, or Unknown.
const PURPOSE_OF_WHO = { search: 'search', ai_assistant: 'ai_answers', seo: 'seo', preview: 'preview', monitor: 'monitor' };

const OPENAI = 'https://platform.openai.com/docs/bots';
const ANTHROPIC = 'https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler';
const PERPLEXITY = 'https://docs.perplexity.ai/guides/bots';
const GOOGLE = 'https://developers.google.com/search/docs/crawling-indexing/overview-google-crawlers';
const META = 'https://developers.facebook.com/docs/sharing/webmasters/web-crawlers';
// name → [who runs it, what for, the maker's own page (null: none found)]. Checked 12-23.
const OPERATORS = Object.freeze({
    'GPTBot': ['OpenAI', 'ai_training', OPENAI],
    'OAI-SearchBot': ['OpenAI', 'ai_answers', OPENAI],
    'ChatGPT-User': ['OpenAI', 'ai_answers', OPENAI],
    'ClaudeBot': ['Anthropic', 'ai_training', ANTHROPIC],
    'Claude-SearchBot': ['Anthropic', 'ai_answers', ANTHROPIC],
    'Claude-User': ['Anthropic', 'ai_answers', ANTHROPIC],
    'PerplexityBot': ['Perplexity', 'ai_answers', PERPLEXITY],
    'Perplexity-User': ['Perplexity', 'ai_answers', PERPLEXITY],
    'MistralAI-User': ['Mistral AI', 'ai_answers', 'https://docs.mistral.ai/robots'],
    'CCBot': ['Common Crawl', 'ai_training', 'https://commoncrawl.org/ccbot'],
    'Bytespider': ['ByteDance', 'ai_training', null],
    'Amazonbot': ['Amazon', 'ai_training', 'https://developer.amazon.com/amazonbot'],
    'Meta AI crawler': ['Meta', 'ai_training', META],
    'Meta fetcher': ['Meta', 'ai_answers', META],
    'Facebook preview': ['Meta', 'preview', META],
    'AI2Bot': ['Allen Institute for AI', 'ai_training', 'https://allenai.org/crawler'],
    'cohere-ai': ['Cohere', 'ai_training', null],
    'Googlebot': ['Google', 'search', GOOGLE],
    'GoogleOther': ['Google', 'unknown', GOOGLE],
    'Google-CloudVertexBot': ['Google', 'ai_answers', GOOGLE],
    'Google Gemini fetcher': ['Google', 'ai_answers', GOOGLE],
    'Bingbot': ['Microsoft', 'search', 'https://www.bing.com/webmasters/help/which-crawlers-does-bing-use-8c184ec0'],
    'Applebot': ['Apple', 'search', 'https://support.apple.com/en-us/119829'],
    'DuckDuckBot': ['DuckDuckGo', 'search', 'https://duckduckgo.com/duckduckgo-help-pages/results/duckduckbot'],
    'DuckAssistBot': ['DuckDuckGo', 'ai_answers', 'https://duckduckgo.com/duckduckgo-help-pages/results/duckassistbot'],
    'YandexBot': ['Yandex', 'search', 'https://yandex.com/support/webmaster/robot-workings/check-yandex-robots.html'],
    'Baiduspider': ['Baidu', 'search', null],
    'PetalBot': ['Huawei', 'search', 'https://webmaster.petalsearch.com/site/petalbot'],
    'AhrefsBot': ['Ahrefs', 'seo', 'https://ahrefs.com/robot'],
    'SemrushBot': ['Semrush', 'seo', 'https://www.semrush.com/bot/'],
    'MJ12bot': ['Majestic', 'seo', 'https://mj12bot.com/'],
    'DotBot': ['Moz', 'seo', 'https://moz.com/help/moz-procedures/crawlers/dotbot'],
    'DataForSeoBot': ['DataForSEO', 'seo', 'https://dataforseo.com/dataforseo-bot'],
    'X preview': ['X', 'preview', 'https://developer.x.com/en/docs/x-for-websites/cards/guides/getting-started'],
    'Slack preview': ['Slack', 'preview', 'https://api.slack.com/robots'],
});

/** Who runs a crawler and what for: its row, or what its kind says with the maker unknown. */
function operatorOf(agent, who) {
    const row = Object.prototype.hasOwnProperty.call(OPERATORS, agent) ? OPERATORS[agent] : null;
    const purpose = row ? row[1] : (PURPOSE_OF_WHO[who] || 'unknown');
    return { operator: row ? row[0] : 'Unknown', purpose, purposeLabel: PURPOSE[purpose], source: row ? row[2] : null };
}

/** Whether its address was its maker's: Report checks published address lists and reverse DNS where a maker has them. */
function proofOf(b) {
    const yes = Number(b.verified_yes) || 0, no = Number(b.verified_no) || 0, all = Number(b.requests) || 0;
    if (!yes && !no) return 'Name only: not checked';
    if (!no) return yes >= all ? 'Proven' : `Proven for ${pct(yes / all)}, the rest not checked`;
    return `${pct(no / all)} only claim the name`;
}
const pct = (x) => `${Math.round(x * 1000) / 10}%`;
const errorShare = (b) => { const n = Number(b.requests) || 0; return n ? ((Number(b.missing) || 0) + (Number(b.refused) || 0) + (Number(b.errors) || 0)) / n : 0; };

/** Bytes in the units hosts bill by (1 GB = 10⁹ bytes). */
function bytesText(v) {
    let n = Number(v) || 0;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1000 && i < units.length - 1) { n /= 1000; i += 1; }
    return `${i ? n.toFixed(n < 10 ? 2 : 1) : Math.round(n)} ${units[i]}`;
}

const SORTS = ['bytes', 'requests'];
// Report's /traffic lists at most 100 agents (OpenVibe.Report server/traffic/query.js summary, LIMIT 100). Which 100, and
// whether that was every one, are Report's to say, from the one statement that read the rows:
//   ?sort=bytes|requests   the order Report ranks by before its limit (OpenVibe.Report#536; a Report before it ranks by
//                          requests and ignores the word)
//   bots_sort              the order the rows were ranked by before the limit, as Report did it
//   bots_count             how many agents the window holds, counted by that same statement (COUNT(*) OVER ()), so one
//                          database snapshot gives both the rows and whether they are all of them
// An answer without them is a Report before #536: ranked by requests, and a list at the limit may be cut (nothing in one answer
// can prove 100 rows whole, and a second read is another snapshot: see the review of #1732). A cut list ranked by bytes
// is the 100 that took the most bandwidth, so Most bandwidth shows its leader; a cut list ranked by anything else has no
// bandwidth ranking here, and the page says so.
const REPORT_BOTS = 100;
/** How Report ranked an answer's list and whether it may miss agents: { ranked: 'bytes'|'requests'|null, cut }. */
function listOf(summary) {
    const rows = (summary && Array.isArray(summary.bots)) ? summary.bots : [];
    const sortBy = summary ? summary.bots_sort : undefined;
    const ranked = sortBy === undefined ? 'requests' : SORTS.includes(sortBy) ? sortBy : null;
    const n = summary ? summary.bots_count : undefined;
    const count = Number.isSafeInteger(n) && n >= 0 ? n : null;
    // Report's own count decides; without one, a list short of the limit is every agent its statement found.
    const cut = count !== null ? count !== rows.length : rows.length >= REPORT_BOTS;
    return { ranked, cut };
}
const DAYS = ['7', '1', '30'];
const crawlerHref = (agent) => `/admin/crawlers/${encodeURIComponent(agent)}`;

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// An answer that is not Report's traffic (a maintenance page sent as 200, another route's JSON) is not zero: it is no answer.
const isSummary = (v) => isObject(v) && isObject(v.totals) && Array.isArray(v.bots);
// One crawler's answer names the crawler asked for: Report's /traffic/bots/:agent answers { agent: <that name>, totals … }.
const isBotOf = (v, agent) => isObject(v) && v.agent === agent && isObject(v.totals);
const notAnswer = () => Object.assign(new Error('OpenVibe.Report answered something other than its traffic'), { code: 'crawlers.bad_answer', status: 0 });
// "Not seen" is Report's own answer only (traffic.not_found); a 404 from an older Report without the route, or from a proxy, is no answer.
const NOT_SEEN = 'traffic.not_found';
// "." and ".." are path steps, not names: sent on, the URL resolves them and Report answers another route (".." is /traffic itself).
const isDotName = (agent) => agent === '.' || agent === '..';

/** Report's traffic answers for the overview, each window asked once, ranked by the page's sort: { v, list } or { error }
 *  (a failed window is said on the page). Whether a list is whole comes with its rows, never from a second read. */
async function overview(traffic, days, sort) {
    const windows = [...new Set([1, 7, days])];
    const got = await Promise.all(windows.map(async (d) => {
        let v;
        try { v = await traffic({ days: d, sort }); } catch (error) { return { error }; }
        if (!isSummary(v)) return { error: notAnswer() };
        return { v, list: listOf(v) };
    }));
    return Object.fromEntries(windows.map((d, i) => [d, got[i]]));
}

/** One crawler's 30 days: { v }, { error, notSeen: true } when Report says it counted none, or { error } when it did not answer. */
async function crawlerAnswer(report, agent) {
    if (!agent || isDotName(agent)) return { error: { code: NOT_SEEN, status: 404 }, notSeen: true };
    return report.traffic.bot(agent, { days: 30 }).then(
        (v) => (isBotOf(v, agent) ? { v } : { error: notAnswer() }),
        (error) => ({ error, notSeen: Boolean(error && error.status === 404 && error.code === NOT_SEEN) }));
}

// What the bandwidth card adds up: every crawler, or the 100 Report listed (by bandwidth, or by requests).
const sentLabel = (list) => (!list || list.cut ? `Sent to the ${REPORT_BOTS} ${list && list.ranked === 'bytes' ? 'that took the most' : 'busiest'}` : 'Sent to crawlers');

function cards(label, answer) {
    if (!answer || answer.error) return kit.notice({ kind: 'warn', text: `OpenVibe.Report did not answer for ${label.toLowerCase()}: those numbers are missing, not zero.` });
    const t = answer.v.totals || {};
    const bots = (answer.v.bots || []).filter((b) => b.who !== 'own');
    const sent = bots.reduce((a, b) => a + (Number(b.bytes) || 0), 0);
    return `<h2 class="cw-h">${kit.esc(label)}</h2>` + kit.stats([
        [Number(t.bots) || 0, 'Crawler requests'], [bytesText(sent), sentLabel(answer.list)],
        [Number(t.people) || 0, 'People requests'], [Number(t.own) || 0, 'OpenVibe services'],
    ], { label: `${label} in numbers` });
}

/** The table's rows in the page's order. A cut list is only put in an order Report ranked it by before its limit (one
 *  Report ranked by requests has no bandwidth order: renderOverview shows none of its rows under Most bandwidth). */
function crawlerRows(summary, sort, list = listOf(summary)) {
    const rows = (summary.bots || []).filter((b) => b.who !== 'own').map((b) => {
        const op = operatorOf(b.agent, b.who);
        return {
            name: { text: b.agent, href: crawlerHref(b.agent) }, operator: op.operator, purpose: op.purposeLabel,
            bytes: bytesText(b.bytes), requests: Number(b.requests) || 0, errors: pct(errorShare(b)), proof: proofOf(b),
            sites: Number(b.sites) || 0, last: b.last_at ? kit.when(b.last_at) : '', _bytes: Number(b.bytes) || 0, _agent: String(b.agent),
        };
    });
    const byBytes = sort === 'bytes' && (!list.cut || list.ranked === 'bytes');
    const key = byBytes ? '_bytes' : 'requests';
    return rows.sort((a, b) => b[key] - a[key] || a._agent.localeCompare(b._agent));
}

function page({ config, title, body }) {
    return shell.page({
        name: 'network', service: 'network', title, siteName: 'OpenVibe.Network', robots: 'noindex, nofollow',
        description: 'Which crawlers read OpenVibe, how much they take and who runs them.',
        canonical: `${String(config.baseUrl || 'https://openvibe.network').replace(/\/+$/, '')}/admin/crawlers`,
        head: `<link rel="stylesheet" href="/shared/kit.css">
<script src="/shared/kit-web.js" defer></script>
<style>
.cw{max-width:1100px;margin:0 auto;padding:16px}
.cw-h{font-size:1rem;margin:18px 0 6px;color:var(--ovk-text)}
.cw-note{color:var(--ovk-muted);font-size:.9rem;line-height:1.45;overflow-wrap:anywhere}
.cw .ovk-table th,.cw .ovk-table td{overflow-wrap:anywhere}
@media (pointer:coarse){.cw .ovk-tabs a,.cw .ovk-table a{min-height:44px;display:inline-flex;align-items:center}}
@media (max-width:599px){.cw .ovk-stats{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));overflow:visible;gap:8px;padding:0}.cw .ovk-tabs{flex-wrap:wrap;margin:0;padding:6px 0}}
</style>`,
        body: `<main class="cw">${body}</main>`,
        navLinks: [{ label: 'Admin', href: '/admin' }],
        navbar: { service: 'network' },
        footer: { service: 'network', variant: 'compact' },
    });
}

function renderOverview({ answers, days, sort, config }) {
    const main = answers[days];
    const ok = Boolean(main && !main.error);
    const list = ok ? main.list : null;
    const cut = ok && list.cut;
    // A cut list in another order than the one asked (a Report before #536 ranks by requests only): the leader may be one Report
    // left out, so no row is shown as that ranking.
    const noRanking = cut && list.ranked !== sort;
    const qs = (s, d) => `/admin/crawlers?sort=${s}&days=${d}`;
    const other = sort === 'bytes' ? 'requests' : 'bytes';
    const table = !ok ? kit.notice({ kind: 'warn', text: 'OpenVibe.Report did not answer: the crawler table is missing. Reload in a minute.' })
        : noRanking ? `<p class="cw-note"><a href="${kit.esc(qs(other, days))}">See the ${REPORT_BOTS} Report listed, by ${other === 'bytes' ? 'bandwidth' : 'requests'}</a>, with what each was sent.</p>`
            : kit.table({
                label: 'Crawlers',
                columns: [
                    { key: 'name', label: 'Crawler', primary: true }, { key: 'operator', label: 'Run by' }, { key: 'purpose', label: 'For' },
                    { key: 'bytes', label: 'Sent' }, { key: 'requests', label: 'Requests', num: true, fmt: 'int' }, { key: 'errors', label: 'Errors' },
                    { key: 'proof', label: 'Address' }, { key: 'sites', label: 'Sites', num: true, hide: 'sm' }, { key: 'last', label: 'Last seen', hide: 'sm' },
                ],
                rows: crawlerRows(main.v, sort, list),
                empty: { title: 'No crawler yet', text: 'Report counted no crawler in this window.', icon: 'inbox' },
            });
    const sortName = sort === 'bytes' ? 'bandwidth' : 'requests';
    // Report breaks a tie at its limit by name (ORDER BY SUM(bytes) DESC, agent, who), so a crawler it left out can have
    // taken exactly what the least of its 100 took: never fewer bytes than every listed one, only no more than the least.
    const listedBytes = ok ? (main.v.bots || []).map((b) => Number(b.bytes) || 0) : [];
    const least = listedBytes.length ? ` (${bytesText(Math.min(...listedBytes))})` : '';
    const heading = !cut ? 'Every crawler'
        : noRanking ? `Most ${sortName}: not known for this window`
            : sort === 'bytes' ? `The ${REPORT_BOTS} that took the most bandwidth` : `The ${REPORT_BOTS} busiest by requests`;
    const cutText = noRanking
        ? `OpenVibe.Report listed ${REPORT_BOTS} crawlers and services of this window, and not by ${sortName}. One outside them can have more ${sortName} than any of them, so this page cannot say which had the most, and shows no ${sortName} ranking.`
        : sort === 'bytes'
            ? `OpenVibe.Report lists the ${REPORT_BOTS} crawlers and services that took the most bandwidth in this window: no crawler outside them took more than the least of them${least}, and one can have taken as much. The table is of those ${REPORT_BOTS}, not of every crawler.`
            : `OpenVibe.Report lists only the ${REPORT_BOTS} crawlers and services with the most requests in this window. A crawler outside them can take more bandwidth than any of them: this table is of those ${REPORT_BOTS}, in request order, not of every crawler.`;
    const body = `${kit.head({ title: 'Crawlers', sub: 'Who reads our sites, how much they take, and who runs them. Crawlers are welcome: nothing here blocks one.', back: { href: '/admin', label: 'Admin' } })}
${cards('Today', answers[1])}
${cards('7 days', answers[7])}
<h2 class="cw-h">${kit.esc(heading)}</h2>
${kit.tabs({ items: SORTS.map((s) => ({ key: s, label: s === 'bytes' ? 'Most bandwidth' : 'Most requests', href: qs(s, days) })), active: sort, label: 'Sort by' })}
${kit.tabs({ items: DAYS.map((d) => ({ key: d, label: d === '1' ? 'Today' : `${d} days`, href: qs(sort, d) })), active: String(days), label: 'Window' })}
${cut ? kit.notice({ kind: 'warn', text: cutText }) : ''}
${table}
<p class="cw-note">Counted by OpenVibe.Report from every site's server log. No visitor's address is kept. "Address" says whether the address was its maker's (published address lists, reverse DNS) or the request only used the name.</p>`;
    return page({ config, title: 'Crawlers', body });
}

function renderCrawler({ agent, answer, config }) {
    const back = { href: '/admin/crawlers', label: 'Crawlers' };
    if (answer.error) {
        const none = answer.notSeen === true;
        return page({ config, title: agent, body: kit.head({ title: agent, back }) + (none
            ? kit.empty({ title: 'Not seen in 30 days', text: `Report counted no request from ${agent} in the last 30 days.`, icon: 'inbox' })
            : kit.notice({ kind: 'warn', text: 'OpenVibe.Report did not answer: this crawler\'s numbers are missing. Reload in a minute.' })) });
    }
    const v = answer.v;
    const t = v.totals || {};
    const op = operatorOf(agent, v.who);
    const what = [`Run by ${op.operator}. For: ${op.purposeLabel}.`, WHO[v.who] ? `${WHO[v.who]}: ${WHO_LINE[v.who]}.` : ''].filter(Boolean).join(' ');
    const source = op.source ? ` <a href="${kit.esc(op.source)}" rel="noopener">What its maker says</a>` : ' Its maker has no page about it that we found.';
    const sites = kit.table({ label: 'Sites it reads', columns: [{ key: 'host', label: 'Site', primary: true }, { key: 'bytes', label: 'Sent' }, { key: 'requests', label: 'Requests', num: true, fmt: 'int' }],
        rows: (v.sites || []).slice(0, 20).map((s) => ({ host: s.host, bytes: bytesText(s.bytes), requests: Number(s.requests) || 0 })) });
    const reads = kit.table({ label: 'What it reads most', columns: [{ key: 'path', label: 'Page or file', primary: true }, { key: 'kind', label: 'Kind' }, { key: 'requests', label: 'Requests', num: true, fmt: 'int' }],
        rows: (v.reads || []).slice(0, 20).map((r) => ({ path: r.path || '(all)', kind: r.kind, requests: Number(r.requests) || 0 })) });
    const body = `${kit.head({ title: agent, sub: `${op.purposeLabel} · ${op.operator}`, back })}
<p class="cw-note">${kit.esc(what)}${source}</p>
${kit.stats([[Number(t.requests) || 0, 'Requests, 30 days'], [bytesText(t.bytes), 'Sent'], [Number(t.sites) || 0, 'Sites'], [pct(errorShare(t)), 'Errors'], [proofOf(t), 'Address'], [t.last_at ? kit.when(t.last_at) : '', 'Last seen']], { label: 'In numbers' })}
${kit.chart({ type: 'bar', title: 'Requests a day', series: [{ name: 'Requests', points: (v.daily || []).map((d) => [d.day, Number(d.requests) || 0]) }], x: { time: true }, y: { fmt: 'compact' } })}
<h2 class="cw-h">Sites it reads</h2>${sites}
<h2 class="cw-h">What it reads most</h2>${reads}`;
    return page({ config, title: agent, body });
}

function createCrawlersRouter({ requireAuth, config = {}, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
    const router = express.Router();
    const baseUrl = String((config.feed && config.feed.reportUrl) || 'https://openvibe.report').replace(/\/+$/, '');
    const client = createClient({ fetch: fetchImpl, timeoutMs, retries: 1, autoDiscover: false });
    const report = createReportClient(client, { baseUrl });
    // /traffic with the order to rank by before Report's limit. openvibe-sdk/report's traffic.network() sends days only.
    const traffic = ({ days, sort }) => client.json({ baseUrl, path: '/api/v1/traffic', query: { days, sort }, service: 'report' });
    // Both halves: the token presented (what it was signed with) and the account as it stands now. A demotion changes the
    // stored role without revoking the token, so the claims alone would keep a demoted admin in until the token ends.
    const staff = (req) => Boolean(req.user && req.tokenClaims && contracts.staff.can(req.tokenClaims, VIEW) && contracts.staff.can(staffClaims(req.user), VIEW));
    const guard = [requireAuth, (req, res, next) => (staff(req) ? next() : res.status(403).type('html').set('Cache-Control', 'no-store')
        .send(page({ config, title: 'Staff only', body: '<h1>Staff only</h1><p>Only OpenVibe staff who read the site\'s numbers see the crawlers.</p>' })))];

    router.get('/', guard, async (req, res, next) => {
        try {
            const sort = kit.tabOf(req.query, SORTS, 'sort');
            const days = Number(kit.tabOf(req.query, DAYS, 'days'));
            const answers = await overview(traffic, days, sort);
            res.set('Cache-Control', 'no-store').type('html').send(renderOverview({ answers, days, sort, config }));
        } catch (err) { next(err); }
    });

    router.get('/:agent', guard, async (req, res, next) => {
        try {
            const agent = String(req.params.agent || '').trim().slice(0, 80);
            const answer = await crawlerAnswer(report, agent);
            const status = answer.error ? (answer.notSeen ? 404 : 502) : 200;
            res.status(status).set('Cache-Control', 'no-store').type('html').send(renderCrawler({ agent, answer, config }));
        } catch (err) { next(err); }
    });

    return router;
}

module.exports = { createCrawlersRouter, OPERATORS, PURPOSE, operatorOf, proofOf, bytesText, crawlerRows, listOf };
