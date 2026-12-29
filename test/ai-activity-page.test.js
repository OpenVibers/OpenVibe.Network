'use strict';
// The page and feed use one daily snapshot; ranges and comparisons keep exact counts.
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { mount, render, dayOf, createDay } = require('../server/ai-activity-page');
const { parse: parseExamples } = require('../server/ai-work-examples');
const FROM = Date.parse('2026-12-25T21:00:00Z'), HOUR = 3600000;
const period = (n) => ({ total: n, work: [{ workflow: 'live.moments.pick', n }], facts: { average_ms: 2000, timed_runs: n, own_runs: n, lent_runs: 0, located_runs: n } });
const answer = () => ({ from: new Date(FROM).toISOString(), as_of: new Date(FROM + 24 * HOUR).toISOString(), hours: 24, ...period(240),
    by_hour: Array.from({ length: 24 }, (_, i) => ({ hour: new Date(FROM + i * HOUR).toISOString(), n: 10, work: period(10).work })),
    history: Array.from({ length: 720 }, (_, i) => ({ hour: new Date(FROM + (i - 696) * HOUR).toISOString(), n: 10, work: period(10).work })),
    comparisons: { previous_day: period(200), previous_week: period(120) },
    periods: { week: { ...period(1680), previous: period(1000) }, month: { ...period(7200), previous: period(6000) } },
});
const ok = (body) => ({ ok: true, json: async () => body });
const quiet = { warn() {} };
async function main() {
    const day = dayOf(answer());
    assert.equal(day.total, 240);
    const examples = { live: [{ title: 'A public moment', url: 'https://openvibe.live/v/moment', image: 'https://openvibe.media/moment.jpg', published_at: '2026-12-26T20:00:00Z' }] };
    const html = render(day, { examples });
    assert.match(html, /aiw-big">240/);
    assert.match(html, /\+40 \(\+20%\)/);
    assert.match(html, /\+120 \(\+100%\)/);
    assert.match(html, /Average running time: <b>2\.0 s/);
    assert.match(html, /A public moment/);
    assert.match(html, /src="https:\/\/openvibe.media\/moment.jpg"/);
    assert.match(html, /max-width:1280px/);
    // Each area has a colour of its own: no two parts of the chart look the same.
    const areaColors = [...html.matchAll(/class="aiw-card" style="--site-color:([^;"]+)/g)].map((m) => m[1]);
    assert.ok(areaColors.length && new Set(areaColors).size === areaColors.length, 'one colour per area: ' + areaColors.join(' | '));
    assert.match(html, /ov-metrics.js/);
    assert.equal((html.match(/<tr>/g) || []).length, 25);
    assert.equal((render(day, { range: '7d' }).match(/<tr>/g) || []).length, 8);
    assert.equal((render(day, { range: '30d' }).match(/<tr>/g) || []).length, 31);
    assert.match(render(day, { range: '7d' }), /1,680 finished/);
    assert.ok(!/preview|and a few|chat.global/.test(html));
    assert.ok(!render(day).includes('class="aiw-results"'), 'no empty result panels');
    assert.ok(!render(dayOf({ ...answer(), ...period(0) })).includes('counts can’t'), 'a recorded zero is available');
    for (const bad of [null, {}, { ...answer(), by_hour: [] }, { ...answer(), from: 'yesterday' }, { ...answer(), work: 'many' },
        { ...answer(), by_hour: answer().by_hour.map(({ hour, n }) => ({ hour, n })) },
        { ...answer(), by_hour: [...answer().by_hour].reverse() }]) assert.equal(dayOf(bad), null);
    let now = 0, reads = 0, next = () => ok(answer());
    const read = createDay({ aiUrl: 'http://ai.test/', now: () => now, log: quiet, fetchImpl: async (url) => { reads++; assert.equal(url, 'http://ai.test/api/v1/work-day'); return next(); } });
    assert.deepEqual((await Promise.all([read(), read(), read()])).map((d) => d.total), [240, 240, 240]);
    assert.equal(reads, 1);
    now = 360000; next = () => { throw new Error('away'); };
    assert.equal((await read()).total, 240);
    now = 25 * HOUR; assert.equal(await read(), null);
    let current = null, results = examples;
    const app = express();
    const cors = require('../server/public-cors');
    const guard = cors.originGuard((origin) => origin === 'https://openvibe.live', { log: quiet });
    app.use(cors.gate(cors.restrictedCors(guard.origin)));
    app.use(guard.denied);
    // Production mounts the agent layer before this page. HTML and Markdown must reach the same range-aware renderer.
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: { id: 'network', name: 'OpenVibe.Network', home: 'https://openvibe.network', forAgents: false },
        render: require('../server/agent-pages').createAgentPages().renderPublicPage,
    });
    mount(app, { day: async () => current, examples: async () => results, applyLook: (s) => s });
    const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const unavailable = await fetch(base + '/api/v1/ai/work'); assert.equal(unavailable.status, 503);
        current = day;
        const response = await fetch(base + '/api/v1/ai/work', { headers: { Origin: 'https://openvibe.live' } });
        assert.equal(response.headers.get('access-control-allow-origin'), 'https://openvibe.live');
        assert.deepEqual(await response.json(), { as_of: new Date(day.to).toISOString(), total: 240, kinds: [{ key: 'stream', label: 'Stream work', count: 240 }, { key: 'search', label: 'Pages read', count: 0 }, { key: 'writing', label: 'Writing and ideas', count: 0 }], previous_total: 200, last_week_total: 120, latest: { site: 'live', ...examples.live[0] } });
        // Compact card's three kinds come from this same released 24h period. No sample, estimate or second source.
        const work = [
            ['live.moments.pick', 1000], ['live.rundown.segment', 100], ['ai.embed', 600], ['ai.summarize', 50],
            ['trade.summarize_market_context', 50], ['blog.draft_post', 100], ['news.summarize_story', 70], ['food.suggest_recipes', 26],
        ].map(([workflow, n]) => ({ workflow, n }));
        current = dayOf({ ...answer(), total: 1996, work, by_hour: answer().by_hour.map((h, i) => ({ ...h, n: i === 23 ? 1996 : 0, work: i === 23 ? work : [] })) });
        const readWork = async () => (await fetch(base + '/api/v1/ai/work')).json();
        const grouped = await readWork();
        assert.equal(grouped.total, 1996);
        assert.deepEqual(grouped.kinds, [
            { key: 'stream', label: 'Stream work', count: 1100 }, { key: 'search', label: 'Pages read', count: 600 },
            { key: 'writing', label: 'Writing and ideas', count: 296 },
        ]);
        assert.equal(grouped.kinds.reduce((sum, k) => sum + k.count, 0), grouped.total);
        assert.equal(grouped.as_of, new Date(FROM + 24 * HOUR).toISOString(), 'the completed 24h boundary is unchanged');
        const complete = current;
        for (const [previous, expected] of [[null, null], [{ total: 0 }, 0], [{ total: 2500 }, 2500], [{ total: 1500 }, 1500], [{ total: -1 }, null], [{ total: '300' }, null]]) {
            current = { ...complete, previous };
            assert.equal((await readWork()).previous_total, expected, 'comparison remains a real total, never a made-up delta');
        }
        current = dayOf({ ...answer(), ...period(0), by_hour: answer().by_hour.map(h => ({ ...h, n: 0, work: [] })) });
        assert.equal((await readWork()).total, 0);
        assert.deepEqual((await readWork()).kinds.map(k => k.count), [0, 0, 0], 'actual zero is three known zeroes');
        for (const values of [undefined, { ...complete.values, search: null }, { ...complete.values, search: -1 }, { ...complete.values, search: 601 }]) {
            current = { ...complete, values };
            assert.equal((await readWork()).kinds, null, 'unconfirmed or inconsistent breakdown is not zero');
        }
        current = { ...complete, total: -1 };
        const badTotal = await fetch(base + '/api/v1/ai/work');
        assert.equal(badTotal.status, 503); assert.equal(badTotal.headers.get('cache-control'), 'no-store');
        current = complete;
        // The latest link still comes from the anonymous public list parser. Unpublished/non-AI, invalid addresses,
        // unknown dates and private fields do not become the newest result or a link.
        const moment = { kind: 'clip', ai: true, title: 'A current public clip', href: 'https://openvibe.video/c/7', created_at: '2026-12-26T20:55:00Z', prompt: 'private-fixture' };
        results = { live: parseExamples('live', { items: [moment, { ...moment, title: 'Not an AI result', ai: false }, { ...moment, title: 'Foreign private result', href: 'https://fixture.invalid/private' }] }) };
        const shown = await readWork();
        assert.deepEqual(shown.latest, { site: 'live', title: 'A current public clip', url: 'https://openvibe.video/c/7', published_at: '2026-12-26T20:55:00.000Z' });
        assert.doesNotMatch(JSON.stringify(shown), /private-fixture|Foreign private result|Not an AI result/);
        results = { live: parseExamples('live', { items: [{ ...moment, href: 'https://fixture.invalid/private' }, { ...moment, created_at: 'unknown' }] }) };
        assert.equal((await readWork()).latest, null);
        current = day;
        // latest-needs-date: an undated Food dish stays in its card but is never the feed's latest result.
        const dish = { title: 'An undated dish', url: 'https://openvibe.food/recipes/library/dish', published_at: null };
        results = { food: [dish] };
        assert.equal((await (await fetch(base + '/api/v1/ai/work')).json()).latest, null);
        assert.match(await (await fetch(base + '/ai')).text(), /An undated dish/);
        results = { food: [dish], live: examples.live };
        assert.deepEqual((await (await fetch(base + '/api/v1/ai/work')).json()).latest, { site: 'live', ...examples.live[0] });
        results = {};
        assert.equal((await (await fetch(base + '/api/v1/ai/work')).json()).latest, null);
        results = examples;
        const page = await fetch(base + '/ai?range=30d');
        const pageHtml = await page.text(); assert.match(pageHtml, /7,200 finished/); assert.match(pageHtml, /A public moment/);
        const twin = await fetch(base + '/ai.md?range=7d');
        assert.equal(twin.status, 200);
        assert.match(twin.headers.get('content-type'), /text\/markdown/);
        const markdown = await twin.text(); assert.match(markdown, /1,680 finished/); assert.match(markdown, /A public moment/);
    } finally { server.closeAllConnections(); server.close(); }
    console.log('ai-activity-page: exact shared daily snapshot, comparisons, three ranges, public results and unavailable states');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
