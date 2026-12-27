'use strict';
const assert = require('node:assert/strict');
const { createExamples, parse } = require('../server/ai-work-examples');
async function main() {
    const moment = { kind: 'clip', ai: true, href: '/v/public', title: 'A public moment', created_at: '2026-12-26T12:00:00Z', thumbnail_url: 'https://openvibe.media/public.jpg', prompt: 'secret' };
    assert.deepEqual(parse('live', { items: [moment, { ...moment, kind: 'paste' }, { ...moment, ai: false }, { ...moment, href: 'https://other.example/private' }] }), [
        { title: 'A public moment', url: 'https://openvibe.live/v/public', published_at: '2026-12-26T12:00:00.000Z', image: 'https://openvibe.media/public.jpg' },
    ]);
    // producer-clip-destinations: Live's feed links a clip to its OpenVibe.Video page; a missing address is never a link.
    for (const href of ['https://openvibe.video/c/7', 'https://openvibe.video/watch?v=dQw4w9WgXcQ']) {
        assert.deepEqual(parse('live', { items: [{ ...moment, href }] }).map((x) => x.url), [href]);
    }
    for (const href of [undefined, null, '', '   ']) assert.deepEqual(parse('live', { items: [{ ...moment, href }] }), [], `href ${JSON.stringify(href)}`);
    for (const href of ['https://openvibe.video/c/7?t=5', 'https://openvibe.video/watch?v=dQw4w9WgXcQ&list=x', 'https://openvibe.video/watch?v=short',
        'https://openvibe.video/v/12', 'http://openvibe.video/c/7', 'https://evil.openvibe.video/c/7', 'https://u@openvibe.video/c/7']) {
        assert.deepEqual(parse('live', { items: [{ ...moment, href }] }), [], href);
    }
    assert.deepEqual(parse('live', { items: [{ ...moment, ai: false, href: 'https://openvibe.video/c/7' }] }), []);
    assert.equal(parse('rundown', { topics: [{ slug: 'today', title: 'Today' }] })[0].url, 'https://openvibe.live/rundown/t/today');
    assert.equal(parse('food', '<h2><a href="/recipes/library/dinner">Dinner &amp; friends</a></h2>')[0].title, 'Dinner & friends');
    assert.equal(parse('blog', 'Latest: <a href="/desks/dev/a-week">A week</a> (<time datetime="2026-12-26">')[0].url, 'https://openvibe.blog/desks/dev/a-week');
    assert.deepEqual(parse('blog', 'Latest: <a href="/desks/satire/a-week">A week</a> (<time datetime="2026-12-26">'), []);
    assert.equal(parse('trade', '<section id="market-brief"><a href="/market/2026-12-26">Permalink</a></section>')[0].title, 'Market brief · 2026-12-26');
    assert.deepEqual(parse('trade', '<a href="/market/2026-12-27">Today’s brief will be here</a>'), [], 'a scheduled page is not a published result');
    let now = 0, fail = false, reads = 0;
    const examples = createExamples({ now: () => now, fetchImpl: async (url, options) => {
        reads++; assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'error');
        assert.deepEqual(Object.keys(options.headers), ['Accept']);
        if (fail) throw new Error('unavailable');
        return new Response(url.includes('/api/content/') ? JSON.stringify({ items: [moment] }) : url.includes('/api/rundown/') ? '{"topics":[]}' : '');
    } });
    const [a, b] = await Promise.all([examples(), examples()]); assert.deepEqual(a, b); assert.equal(reads, 5);
    assert.equal(a.live.length, 1); now = 61000; fail = true;
    assert.deepEqual((await examples()).live, [], 'failed publication reads must not retain a now-private example');
    console.log('ai-work-examples-public-lists: anonymous lists, explicit projections, same-site links, failure removes examples');
}
main().catch((e) => { console.error(e); process.exitCode = 1; });
