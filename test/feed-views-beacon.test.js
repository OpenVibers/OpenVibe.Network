'use strict';
// POST /api/v1/feed/views (11-14; 12-16: a seen card is an `impression`, a public view and never a real one):
// feed card ids become `impression` views in Media's one view store; anything else is refused.
//   node test/feed-views-beacon.test.js
const assert = require('assert');
const { viewsOf, handler } = require('../server/feed/views-beacon');

const ev = viewsOf({ ids: ['f:live:vod:123', 'f:deals:deal:abc_1', 'f:live:vod:123', 'nope', 'f:Bad:x:1'], session: 'sess_ABCDEFGH' });
assert.deepStrictEqual(ev.map((e) => `${e.ref.service}:${e.ref.kind}:${e.ref.id}`), ['live:vod:123', 'deals:deal:abc_1'], 'well-formed card ids, once each');
assert.ok(ev.every((e) => e.how === 'impression' && e.seconds === 1 && e.session === 'sess_ABCDEFGH'));
// A run's card (an hour of deals or jobs, 11-15): counted under feed:group:<run>, where the feed reads its views.
const runs = viewsOf({ ids: ['g:deal:deals:2026-11-15T02', 'g:work:2026-11-14T23', 'g:deal:deals:2026-11-15T02', 'g:<b>'] });
assert.deepStrictEqual(runs.map((e) => e.ref), [{ service: 'feed', kind: 'group', id: 'deal:deals:2026-11-15T02', site: 'feed' }, { service: 'feed', kind: 'group', id: 'work:2026-11-14T23', site: 'feed' }], 'a run is counted once, and a bad id is no id');
// A picture or file card (12-16, Network #1435): recorded under Media's object ref, the ref the feed reads its counts
// from, so what the feed showed adds to the number it shows; the site stays the card's own.
const pics = viewsOf({ ids: ['f:pics:picture:pic_01M6SV8E153FM2T70WAF14TB4W', 'f:download:file:fil_01M6SV8E153FM2T70WAF14TB4W', 'f:live:clip:9', 'f:live:recording:10'] });
assert.deepStrictEqual(pics.map((e) => e.ref), [
    { service: 'media', kind: 'object', id: 'pic_01M6SV8E153FM2T70WAF14TB4W', site: 'pics' },
    { service: 'media', kind: 'object', id: 'fil_01M6SV8E153FM2T70WAF14TB4W', site: 'download' },
    { service: 'media', kind: 'clip', id: '9', site: 'live' },
    { service: 'media', kind: 'vod', id: '10', site: 'live' },
]);
const counts = require('../server/views/counts');
assert.deepStrictEqual(counts.refOf({ source_service: 'pics', source_type: 'picture', source_id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }), { service: 'media', kind: 'object', id: 'pic_01M6SV8E153FM2T70WAF14TB4W' }, 'and read from the same ref');
const api = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'feed', 'api.js'), 'utf8');
assert.match(api, /ref: \{ service: 'feed', kind: 'group', id: c\.id\.slice\(2\) \}/, 'the feed reads a run card\'s views where the beacon counts them');
assert.strictEqual(viewsOf({ ids: [] }), null);
assert.strictEqual(viewsOf('not json'), null);
assert.strictEqual(viewsOf(JSON.stringify({ ids: ['f:news:story:9'] })).length, 1, 'a beacon text/plain body is read');
assert.strictEqual(viewsOf({ ids: Array.from({ length: 50 }, (_, i) => `f:live:vod:${i}`) }).length, 20, 'at most 20 a beacon');

(async () => {
    const sent = [];
    const h = handler({ fetchImpl: async (url, init) => { sent.push([url, JSON.parse(init.body)]); return { ok: true }; } });
    const mk = () => ({ headers: {}, code: 0, body: null, set(o) { Object.assign(this.headers, o); return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
    const res = mk();
    await h({ body: { ids: ['f:live:clip:7'] } }, res);
    assert.strictEqual(res.code, 202);
    assert.strictEqual(res.headers['Access-Control-Allow-Origin'], '*');
    assert.ok(sent[0][0].endsWith('/api/v1/views') && sent[0][1].events[0].ref.id === '7');
    const bad = mk();
    await h({ body: { ids: ['x'] } }, bad);
    assert.strictEqual(bad.code, 400);
    console.log('feed-views-beacon: card ids become impression views in Media; bad input refused; a beacon body is read');
})().catch((e) => { console.error(e); process.exit(1); });
