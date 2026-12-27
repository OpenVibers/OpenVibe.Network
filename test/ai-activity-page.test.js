'use strict';
// GET /ai, what AI did for OpenVibe in the last day (12-26, the owner on the page that was always empty: "Seems like this
// feature doesn't really work"): real counts from OpenVibe.AI in plain words, never a zero for a number it does not have.
const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { mount, render, dayOf, createDay, AREAS } = require('../server/ai-activity-page');

const FROM = Date.parse('2026-12-25T21:00:00Z'), HOUR = 3_600_000;
const answer = (work, hourly = (i) => (i === 3 ? 202 : 10)) => ({
    from: new Date(FROM).toISOString(), as_of: new Date(FROM + 24 * HOUR).toISOString(), hours: 24, total: 0,
    work: Object.entries(work).map(([workflow, n]) => ({ workflow, n })),
    by_hour: Array.from({ length: 24 }, (_, i) => ({ hour: new Date(FROM + i * HOUR).toISOString(), n: hourly(i) })),
});
const WORK = { 'live.stream.describe_frame': 1624, 'live.moments.pick': 60, 'live.moments.rank': null, 'ai.embed': 984, 'food.suggest_recipes': null, 'something.new': 900 };
const ok = (body) => ({ ok: true, json: async () => body });
const quiet = { warn() {} };

async function main() {
    // The counts in words, the busiest site first; a workflow the page has no words for is in no number.
    const day = dayOf(answer(WORK));
    assert.equal(day.total, 1624 + 60 + 984);
    assert.deepEqual(day.areas.map((a) => [a.name, a.total]), [['Watching the streams', 1684], ['Learning what pages mean', 984], ['Thinking up dinner', 0]]);
    const html = render(day);
    assert.match(html, /<span class="aiw-big">2,668<\/span>/);
    assert.match(html, /<b>1,624<\/b> <span>looks at the picture<\/span>/);
    assert.match(html, /and a few rounds of ranking them/, 'one to four of a thing is "a few", never a number');
    assert.match(html, /<li class="aiw-few">a few rounds of recipe ideas<\/li>/);
    assert.ok(!html.includes('something.new') && !html.includes('>900<'), 'nothing without words is shown');
    assert.equal((html.match(/<i style="--h:/g) || []).length, 24, 'a bar for each hour');
    assert.match(html, /busiest hour: 202/);
    assert.match(html, /name="robots" content="index, follow"/);
    assert.ok(!/No public counts|not loaded yet/.test(html));

    // openvibe.ai is somebody else's site: every address on the page is one of ours, or a path of this one.
    const hosts = [...html.slice(html.indexOf('<main'), html.indexOf('</main>')).matchAll(/(?:href|src)="https?:\/\/([^/"]+)/g)].map((m) => m[1]);
    const ours = new Set(require('../server/frame/sites').SITES.map((s) => s.host));
    assert.deepEqual(hosts.filter((h) => !ours.has(h)), []);

    // Every card leads to a site over https and has words for each of its workflows.
    for (const a of AREAS) assert.ok(/^https:\/\//.test(a.href) && Object.values(a.work).every((w) => w.length > 3), a.name);
    // Words from an answer are never markup.
    assert.ok(!render(dayOf(answer({ '<script>x</script>': 50, 'ai.embed': 9 }))).includes('<script>x'));

    // What is no answer: a wrong shape, a day of other than 24 hours, an unreadable time.
    for (const bad of [null, {}, { ...answer(WORK), by_hour: [] }, { ...answer(WORK), from: 'yesterday' }, { ...answer(WORK), work: 'many' }]) assert.equal(dayOf(bad), null);

    // One read for many visitors, again after five minutes behind them, and the last good answer while AI is away.
    let now = 0, reads = 0, next = () => ok(answer(WORK));
    const day2 = createDay({ aiUrl: 'http://ai.test/', now: () => now, log: quiet, fetchImpl: async (url) => { reads++; assert.equal(url, 'http://ai.test/api/v1/work-day'); return next(); } });
    assert.deepEqual((await Promise.all([day2(), day2(), day2()])).map((d) => d.total), [2668, 2668, 2668]);
    assert.equal(reads, 1);
    now = 6 * 60_000; next = () => { throw new Error('away'); };
    assert.equal((await day2()).total, 2668);
    assert.equal(reads, 2);
    now = 25 * HOUR;
    assert.equal(await day2(), null, 'a day old is not "the last 24 hours" any more');

    // The page over HTTP: with counts, and without them (said so, not kept by any cache, and no zero).
    let up = false;
    const app = express();
    mount(app, { log: quiet, applyLook: (h) => h.replace('<!--ov:look-boot-->', '<!--theme test-->'), fetchImpl: async () => (up ? ok(answer(WORK)) : { ok: false }) });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const get = async () => { const r = await fetch(`http://127.0.0.1:${server.address().port}/ai`); return { r, text: await r.text() }; };
        let { r, text } = await get();
        assert.equal(r.status, 200);
        assert.equal(r.headers.get('cache-control'), 'no-store');
        assert.match(text, /The counts can’t be read right now/);
        assert.ok(!/aiw-big">|<b>0<\/b>/.test(text), 'no zero for an unknown number');
        assert.match(text, /<!--theme test-->/);
        up = true;
        ({ r, text } = await get());
        assert.equal(r.headers.get('cache-control'), 'public, max-age=60');
        assert.match(text, /2,668/);
    } finally {
        server.closeAllConnections();
        server.close();
    }
    console.log('ai-activity-page: what AI did, in words and real counts; unknown is said, never zero');
}

main().catch((e) => { console.error(e); process.exit(1); });
