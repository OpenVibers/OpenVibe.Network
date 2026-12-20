'use strict';
// OpenVibe Terms seeding (plan-link-graph-1218 piece 2): product domains from OpenVibe.Contracts and each open
// site's published documentation pages from its /llms.txt docs list join the registry, with bounded fetched input,
// safe same-host links, last-good retention on failure and label dedupe against the registry.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../server/terms/seeds');
const T = require('../server/terms');

const db = { prepare() { return { run: async () => ({ changes: 0 }), all: async () => [] }; } };
const catalog = { peek: () => ({ catalog: { tools: [] } }) };
const sites = [
    { id: 'live', name: 'Live', host: 'openvibe.live', tagline: 'Go live', status: 'open' },
    { id: 'services', name: 'Services', host: 'openvibe.services', status: 'open' },
    { id: 'down', name: 'Down', host: 'down.openvibe.test', status: 'open' },
    { id: 'soon', name: 'Soon', host: 'soon.openvibe.test', status: 'soon' },
];

const liveLlms = [
    '# OpenVibe.Live',
    '- [How to go live in your browser](https://openvibe.live/docs/go-live-in-your-browser.md): open live, press Go Live.',
    '## API and docs',
    '- [Browser publishing for other sites](https://openvibe.live/docs/whip.md#publishing-from-a-browser): any web page can publish',
    '- [whip](https://openvibe.live/docs/whip.md): duplicate path is skipped',
    '- [broadcasting](https://openvibe.live/docs/broadcasting.md): slug label skipped',
    '- [External docs](https://github.com/OpenVibers/OpenVibe.Live/blob/main/docs/whip.md): other host',
    '- [Other site](https://evil.example/docs/x.md): other host',
    '- [Spec](https://openvibe.live/docs/api.json): not a page twin',
    '- [Bad path](https://openvibe.live/docs/../secret.md): traversal skipped',
    '- [Script](https://openvibe.live/docs/a<b).md): rejected path',
    '- [The API](https://openvibe.live/docs/api-guide.md): generic title skipped',
    '- [Events](https://openvibe.live/docs/events.md): single generic word skipped',
].join('\n');

const servicesV1 = [
    '- [OpenVibe.Services developer guide](https://openvibe.services/docs.md): generated from the pinned contracts',
    '- [Robot profiles](https://openvibe.services/docs/events.md)',
].join('\n');
const servicesV2 = '- [OpenVibe.Services capability catalog](https://openvibe.services/docs.md): the capability catalog\n';

(async () => {
    // Product manifests: name, host, tagline; moved, operational, unsafe and duplicate-site products stay out.
    const products = [
        { tld: 'pics', domain: 'openvibe.pics', name: 'OpenVibe.Pics', tagline: 'Share pictures', relationships: { service: 'media-hub' } },
        { tld: 'download', domain: 'openvibe.download', name: 'OpenVibe.Download', description: 'Upload anything. Share it anywhere. More.' },
        { tld: 'video', domain: 'openvibe.video', name: 'OpenVibe.Video', tagline: 'Already an open site' },
        { tld: 'admin', domain: 'admin.openvibe.network', name: 'Admin', tagline: 'Operational host' },
        { tld: 'ai', domain: 'ai.openvibe.services', name: 'AI', kind: 'moved', tagline: 'Moved' },
        { tld: 'bad', domain: 'bad host.com', name: 'Bad', tagline: 'Unsafe host' },
        { tld: 'xss', domain: 'openvibe.xss', name: '<img onerror=1>', tagline: 'Unsafe label' },
        { tld: 'conc', domain: 'openvibe.conc', name: 'OpenVibe.Conc', tagline: 'a'.repeat(300) },
    ];
    const pt = S.productTerms(products, [{ host: 'openvibe.video', status: 'open' }]);
    const pById = new Map(pt.map((t) => [t.id, t]));
    assert.deepStrictEqual([...pById.keys()].sort(), ['product:conc', 'product:download', 'product:pics']);
    assert.strictEqual(pById.get('product:pics').label, 'OpenVibe.Pics');
    assert.deepStrictEqual(pById.get('product:pics').aliases, ['OpenVibe Pics', 'openvibe.pics']);
    assert.strictEqual(pById.get('product:pics').url, 'https://openvibe.pics/');
    assert.strictEqual(pById.get('product:pics').site, 'media-hub');
    assert.strictEqual(pById.get('product:pics').kind, 'site');
    assert.strictEqual(pById.get('product:download').summary, 'Upload anything.');
    assert.ok(pById.get('product:conc').summary.length <= 160);
    assert.ok(pt.every((t) => /^https:\/\//.test(t.url)));

    // Docs: same-host .md twins under /docs, /documentation or /developers; titled first entry wins; slug labels skipped.
    const liveTerms = S.parseDocLinks(liveLlms, { id: 'live', host: 'openvibe.live' });
    assert.deepStrictEqual(liveTerms.map((t) => t.id), ['docs:live:docs-go-live-in-your-browser', 'docs:live:docs-whip']);
    assert.deepStrictEqual(liveTerms[1], {
        id: 'docs:live:docs-whip',
        label: 'Browser publishing for other sites',
        aliases: [],
        url: 'https://openvibe.live/docs/whip#publishing-from-a-browser',
        summary: 'any web page can publish',
        site: 'live',
        kind: 'page',
    });

    // One guarded request per open site, bounded concurrency, failures keep the last good list, huge answers fail.
    const fetched = [];
    let active = 0;
    let peak = 0;
    let liveMode = 'ok';
    let servicesMode = 'v1';
    let warnings = 0;
    const docs = S.createDocsSource({
        sites: () => sites,
        fetchImpl: async (url) => {
            fetched.push(url);
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 5));
            active -= 1;
            if (url === 'https://openvibe.live/llms.txt') {
                if (liveMode === 'fail') throw new Error('down');
                return { status: 200, text: async () => liveLlms };
            }
            if (url === 'https://openvibe.services/llms.txt') return { status: 200, text: async () => (servicesMode === 'v1' ? servicesV1 : servicesV2) };
            throw new Error('status 503');
        },
        log: { warn() { warnings += 1; } },
        now: () => 1000,
    });
    const first = await docs.refresh();
    assert.strictEqual(fetched.length, 3, 'one request for each open site, none for a site that is not open');
    assert.ok(fetched.includes('https://openvibe.live/llms.txt') && !fetched.some((u) => u.includes('soon')));
    assert.ok(peak <= S.DOCS_AT_ONCE, 'fetches stay within the concurrency bound');
    assert.strictEqual(first.length, 4);
    assert.deepStrictEqual(first.slice(0, 2).map((t) => t.id), ['docs:live:docs-go-live-in-your-browser', 'docs:live:docs-whip']);
    assert.strictEqual(first[2].id, 'docs:services:docs');
    assert.strictEqual(first[2].label, 'OpenVibe.Services developer guide');
    assert.strictEqual(first[3].id, 'docs:services:docs-events');
    assert.strictEqual(first[3].summary, 'Documentation on openvibe.services');
    assert.strictEqual(warnings, 1, 'a failed refresh logs one bounded summary, not per-site spam');

    liveMode = 'fail';
    servicesMode = 'v2';
    const second = await docs.refresh();
    assert.strictEqual(fetched.length, 6);
    assert.deepStrictEqual(second.map((t) => t.id), ['docs:live:docs-go-live-in-your-browser', 'docs:live:docs-whip', 'docs:services:docs']);
    assert.strictEqual(second[2].label, 'OpenVibe.Services capability catalog', 'a site that answers updates its terms');
    assert.strictEqual(second[0].label, 'How to go live in your browser', 'a site that fails keeps its last good terms');
    assert.strictEqual(warnings, 1, 'the warning is rate limited to once per refresh window');

    const allDown = S.createDocsSource({
        sites: () => sites,
        fetchImpl: async () => { throw new Error('down'); },
        log: { warn() {} },
    });
    assert.deepStrictEqual(await allDown.refresh(), [], 'a first refresh with every site down returns no terms');
    const tiny = S.createDocsSource({
        sites: () => [{ id: 'live', host: 'openvibe.live', status: 'open' }],
        fetchImpl: async () => ({ status: 200, text: async () => liveLlms }),
        maxBytes: 10,
        log: { warn() {} },
    });
    assert.deepStrictEqual(await tiny.refresh(), [], 'an over-size answer is refused, not parsed');
    await assert.rejects(() => S.guardedGet('http://openvibe.live/llms.txt'), /https/);

    // Registry integration: products join automatically, docs join after a refresh, label collisions are skipped.
    const docsSource = S.createDocsSource({
        sites: () => sites.slice(0, 1),
        fetchImpl: async () => ({
            status: 200,
            text: async () => `${liveLlms}\n- [Connect](https://openvibe.live/docs/connect.md): already a registry term\n- [OpenVibe.Live API guide](https://openvibe.live/docs/guide.md): the first calls\n`,
        }),
        log: { warn() {} },
    });
    const terms = T.createTerms({ db, sites: () => sites.slice(0, 1), catalog, products, docs: docsSource, log: { warn() {} } });
    await terms.refresh();
    let g = terms.get();
    assert.ok(g.terms.some((t) => t.id === 'product:pics' && t.url === 'https://openvibe.pics/'), 'product catalog terms are seeded');
    assert.ok(!g.terms.some((t) => t.id.startsWith('docs:')), 'no docs terms before the docs source has a snapshot');
    const before = g.version;
    await docsSource.refresh();
    await terms.refresh();
    g = terms.get();
    assert.ok(g.terms.some((t) => t.id === 'docs:live:docs-whip' && t.kind === 'page'));
    assert.ok(g.terms.some((t) => t.id === 'docs:live:docs-guide' && t.label === 'OpenVibe.Live API guide'));
    assert.ok(!g.terms.some((t) => t.id === 'docs:live:docs-connect'), 'a docs label already taken by a registry term is skipped');
    assert.notStrictEqual(g.version, before, 'the registry version changes when docs terms join');

    // The default product source reads OpenVibe.Contracts' product manifests: the real extra product domains join.
    const defaultTerms = T.createTerms({ db, sites: () => [{ id: 'media-hub', name: 'Video', host: 'openvibe.video', status: 'open' }], catalog, log: { warn() {} } });
    await defaultTerms.refresh();
    const def = new Map(defaultTerms.get().terms.map((t) => [t.id, t]));
    for (const [id, url] of [['product:pics', 'https://openvibe.pics/'], ['product:download', 'https://openvibe.download/'], ['product:homes', 'https://openvibe.homes/'], ['product:website', 'https://openvibe.website/']]) {
        assert.ok(def.get(id), `default Contract product term ${id} exists`);
        assert.strictEqual(def.get(id).url, url);
        assert.ok(def.get(id).label && /^https:\/\//.test(def.get(id).url));
    }
    assert.ok(!def.has('product:video') && !def.has('product:admin'), 'a site already listed and an operational host are not product terms');

    // Wiring: server/index.js creates the docs source for the terms registry and refreshes it hourly.
    const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(indexSrc, /createDocsSource\(/);
    assert.match(indexSrc, /app\.locals\.termDocs = termDocs/);
    assert.match(indexSrc, /DOCS_REFRESH_MS/);

    console.log('terms seeds: product catalog and docs-page terms join the registry, bounded and deduped');
})().catch((e) => { console.error(e); process.exit(1); });
