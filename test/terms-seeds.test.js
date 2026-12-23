'use strict';
// OpenVibe Terms seeding (plan-link-graph-1218 piece 2): product domains from OpenVibe.Contracts and each open
// site's published documentation pages from its /llms.txt docs list join the registry, with bounded fetched input,
// safe same-host links, last-good retention on failure and label dedupe against the registry.
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const S = require('../server/terms/seeds');
const T = require('../server/terms');

const requestRows = new Map();
const db = { prepare(sql) {
    const q = sql.trim();
    return {
        run: async (...a) => {
            if (/^INSERT INTO term_requests/.test(q)) {
                const [k, name] = a;
                if (!requestRows.has(k)) requestRows.set(k, { name, count: 1, status: 'open' });
                return { changes: 1 };
            }
            if (/^UPDATE term_requests SET status = 'done'/.test(q)) {
                const [url, summary, k] = a;
                const r = requestRows.get(k);
                if (!r) return { changes: 0 };
                Object.assign(r, { status: 'done', url, summary });
                return { changes: 1 };
            }
            return { changes: 0 };
        },
        all: async () => /status = 'done'/.test(q) ? [...requestRows.values()].filter((r) => r.status === 'done') : [],
    };
} };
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
const docId = (site, path) => {
    const slug = path.replace(/^\/+/, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'index';
    const hash = crypto.createHash('sha256').update(path).digest('hex').slice(0, 10);
    return `docs:${site}:${slug}-${hash}`;
};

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
    assert.deepStrictEqual(liveTerms.map((t) => t.id), [docId('live', '/docs/go-live-in-your-browser'), docId('live', '/docs/whip')]);
    assert.deepStrictEqual(liveTerms[1], {
        id: docId('live', '/docs/whip'),
        label: 'Browser publishing for other sites',
        aliases: [],
        url: 'https://openvibe.live/docs/whip#publishing-from-a-browser',
        summary: 'any web page can publish',
        site: 'live',
        kind: 'page',
    });

    // Distinct paths stay distinct IDs: nested vs hyphenated, long shared prefixes, case-distinct paths and a
    // literal /index page. Only the same path (ignoring #fragment) is a genuine alias and deduped.
    const distinctLlms = [
        '- [Nested page](https://openvibe.live/docs/a/b.md): nested',
        '- [Hyphenated page](https://openvibe.live/docs/a-b.md): hyphenated',
        `- [Long prefix one](https://openvibe.live/docs/${'x'.repeat(90)}-one.md): long one`,
        `- [Long prefix two](https://openvibe.live/docs/${'x'.repeat(90)}-two.md): long two`,
        '- [Upper case page](https://openvibe.live/docs/Guide.md): upper',
        '- [Lower case page](https://openvibe.live/docs/guide.md): lower',
        '- [Literal index page](https://openvibe.live/docs/index.md): literal index',
        '- [Docs root page](https://openvibe.live/docs.md): docs root',
        '- [Fragment first](https://openvibe.live/docs/alias.md#one): first fragment',
        '- [Fragment second](https://openvibe.live/docs/alias.md#two): same page alias',
    ].join('\n');
    const distinctTerms = S.parseDocLinks(distinctLlms, { id: 'live', host: 'openvibe.live' });
    assert.strictEqual(distinctTerms.length, 9, 'nine distinct pages parsed (the same-path fragment alias deduped)');
    const ids = distinctTerms.map((t) => t.id);
    assert.strictEqual(new Set(ids).size, 9, 'all distinct paths keep distinct ids');
    assert.strictEqual(distinctTerms.find((t) => t.label === 'Nested page').id, docId('live', '/docs/a/b'));
    assert.strictEqual(distinctTerms.find((t) => t.label === 'Hyphenated page').id, docId('live', '/docs/a-b'));
    assert.notStrictEqual(distinctTerms.find((t) => t.label === 'Nested page').id, distinctTerms.find((t) => t.label === 'Hyphenated page').id);
    const longIds = distinctTerms.filter((t) => /^Long prefix/.test(t.label)).map((t) => t.id);
    assert.strictEqual(longIds.length, 2);
    assert.notStrictEqual(longIds[0], longIds[1], 'long shared prefixes keep both pages');
    const upper = distinctTerms.find((t) => t.label === 'Upper case page');
    const lower = distinctTerms.find((t) => t.label === 'Lower case page');
    assert.ok(upper && lower, 'both case-distinct docs paths are kept');
    assert.strictEqual(upper.id, docId('live', '/docs/Guide'));
    assert.strictEqual(lower.id, docId('live', '/docs/guide'));
    assert.notStrictEqual(upper.id, lower.id, 'case-distinct paths keep distinct ids');
    assert.strictEqual(upper.url, 'https://openvibe.live/docs/Guide');
    assert.strictEqual(lower.url, 'https://openvibe.live/docs/guide');
    const literalIndex = distinctTerms.find((t) => t.label === 'Literal index page');
    const docsRoot = distinctTerms.find((t) => t.label === 'Docs root page');
    assert.ok(literalIndex && docsRoot, 'a literal /index page and /docs root both stay');
    assert.strictEqual(literalIndex.id, docId('live', '/docs/index'));
    assert.strictEqual(docsRoot.id, docId('live', '/docs'));
    assert.notStrictEqual(literalIndex.id, docsRoot.id, 'literal /index page does not collapse into its parent');
    assert.strictEqual(literalIndex.url, 'https://openvibe.live/docs/index');
    assert.strictEqual(docsRoot.url, 'https://openvibe.live/docs');
    assert.strictEqual(distinctTerms.find((t) => t.label === 'Fragment first').url, 'https://openvibe.live/docs/alias#one');
    assert.ok(!distinctTerms.some((t) => t.label === 'Fragment second'), 'a same-path fragment alias does not create a second page');

    // Fenced code examples (backticks and tildes) are not real links; only Markdown list entries outside fences count.
    const fencedLlms = [
        '```markdown',
        '- [Backtick example](https://openvibe.live/docs/fence-backtick.md): example',
        '```',
        '~~~',
        '- [Tilde example](https://openvibe.live/docs/fence-tilde.md): example',
        '~~~',
        '````',
        '- [Long fence example](https://openvibe.live/docs/fence-long.md): example',
        '````',
        '- [Real page outside fences](https://openvibe.live/docs/real-outside.md): real',
        '~~~',
        '- [Unclosed tilde example](https://openvibe.live/docs/fence-unclosed.md): example',
    ].join('\n');
    const fencedTerms = S.parseDocLinks(fencedLlms, { id: 'live', host: 'openvibe.live' });
    assert.deepStrictEqual(fencedTerms.map((t) => t.label), ['Real page outside fences'], 'backtick and tilde fenced examples are skipped');
    const ticks = String.fromCharCode(96).repeat(3);
    const example = '- [Configuration example](https://openvibe.live/docs/setup-example.md)';
    const real = '- [Production settings](https://openvibe.live/docs/production-settings.md)';
    const visible = ['Production settings'];
    for (const marker of ['-', '*', '+', '1.', '1)', '12.']) {
        for (const spaces of [1, 2, 3, 4, 5]) {
            const authored = marker + ' '.repeat(spaces) + real.slice(2);
            assert.deepStrictEqual(S.parseDocLinks(authored, sites[0]).map(t => t.label), spaces <= 4 ? visible : [],
                'an authored list entry is a link; five spaces make an indented code example: ' + marker + ' / ' + spaces);
        }
    }
    assert.deepStrictEqual(S.parseDocLinks(['- Group', '', '  + ' + real.slice(2)].join('\n'), sites[0]).map(t => t.label),
        visible, 'a nested + item is a real link');
    assert.deepStrictEqual(S.parseDocLinks(['Ordinary paragraph', '2. ' + example.slice(2), '', real].join('\n'), sites[0]).map(t => t.label),
        visible, 'a non-1 ordered marker does not open a list over a paragraph');
    const fenceCases = [
        ['dash list', ['- ' + ticks + 'markdown', '  ' + example, '  ' + ticks, real]],
        ['star list', ['* ~~~markdown', '  ' + example, '  ~~~', real]],
        ['plus list', ['+ ~~~markdown', '  ' + example, '  ~~~', real]],
        ['ordered list', ['12. ~~~~markdown', '    ' + example, '    ~~~~~', real]],
        ['ordered parenthesis', ['1) ' + ticks + 'markdown', '   ' + example, '   ' + ticks, real]],
        ['fence on nested list continuation', ['- Part one', '  - Samples', '    ~~~markdown', '    ' + example, '    ~~~', '    ' + real]],
        ['tabs use list indentation', ['- Part one', '\t~~~markdown', '\t' + example, '\t~~~', real]],
        ['three-space indent and longer close', ['   ' + ticks + 'markdown', example, ' ' + ticks + '  ' + example, ticks + ' ', real]],
        ['a wrong/short/annotated close does not end a fence', ['- ~~~~markdown', '  ' + example, '  ' + ticks, '  ~~~', '  ~~~~not yet', '  ' + example, '  ~~~~~', real]],
        ['unclosed nested fence stops at the list item', ['- ~~~markdown', '  ' + example, '', real]],
        ['unclosed top-level fence hides the rest', [real, ticks + 'markdown', example, '~~~']],
        ['inline backtick example is not a fence', [ticks + 'example' + ticks, real]],
        ['a leading HTML comment is not a list of pages', ['<!-- editor notes', example, '-->', real]],
        ['a marker-only bullet ends its open fence before a sibling', ['-', '  ~~~markdown', '  ' + example, real]],
        ['a marker-only numbered item ends its open fence before a sibling', ['1.', '   ' + ticks, '   ' + example, real]],
        ['a padded empty item still recognizes a valid indented fence close', ['-   ', '   ' + ticks, '  ' + example, '    ' + ticks, real]],
        ['a nested empty bullet ends its unclosed fence before the next sibling', ['- Section', '', '  -', '    ' + ticks,
            '    ' + example, '  ' + real]],
        ['a nested empty numbered item ends its unclosed fence before the next sibling', ['- Section', '', '  1.', '     ~~~',
            '     ' + example, '  ' + real]],
        ['a list-item HTML comment is not an authored list', ['- <!-- editorial notes', '  ' + example, '  -->', real]],
        ['a nested numbered comment has the same boundary', ['- Section', '', '  1. <!-- editorial notes',
            '     ' + example, '     -->', '  ' + real]],
        ['an unclosed list-item HTML comment ends at its sibling', ['- <!-- editorial notes', '  ' + example, real]],
        ['an HTML pre block contains literal list examples', ['<pre>', example, '</pre>', '', real]],
        ['a nested HTML pre block ends before the next sibling', ['- <pre>', '  ' + example, real]],
        ['spaced dash break before an indented fence', ['- - -', '  ' + ticks, example, '  ' + ticks, real]],
        ['spaced star break before an indented fence', ['* * *', '   ~~~', example, '   ~~~', real]],
        ['underscore break before an indented fence', ['_ _ _', '  ~~~', example, '  ~~~', real]],
        ['single-dash Setext before an indented fence', ['Installation notes', '-', '  ' + ticks, example, '  ' + ticks, real]],
        ['thematic break in a list', ['- Container', '', '  - - -', '    ~~~', '  ' + example, '    ~~~', '  ' + real]],
        ['single-dash Setext in a list', ['- Container', '  -', '    ' + ticks, '  ' + example, '    ' + ticks, '  ' + real]],
        ['thematic break on an ordered marker line', ['1. - - -', '     ~~~', '   ' + example, '     ~~~', real]],
        ['ATX heading before a real marker-only item', ['# Setup', '-', '  ' + ticks, '  ' + example, real]],
        ...['2. continuation', '2) continuation', '1.', '1)', '*', '+'].map(marker => [
            'paragraph noninterrupting marker: ' + marker,
            ['Ordinary paragraph', marker, '  ' + ticks, example, '  ' + ticks, real],
        ]),
        ['genuine nested list after paragraph boundary', ['Ordinary paragraph', '', '2. Section', '   ' + ticks, '   ' + example, '   ' + ticks, real]],
        ['leading details block', ['<details>', example, '</details>', '', real]],
        ['div block in a listing', ['# Docs', '<div>', example, '</div>', '', real]],
        ['form block in a list ends at a blank', ['- Group', '', '  <form>', '  ' + example, '  </form>', '', '  ' + real]],
        ['nested table block ends on dedent', ['- <table>', '  ' + example, real]],
        ['standalone custom tag outside a paragraph', ['<fixture-info id="guide">', example, '</fixture-info>', '', real]],
        ['pre does not end at a blank', ['<pre>', example, '', example, '</pre>', real]],
    ];
    for (const [name, lines] of fenceCases) {
        assert.deepStrictEqual(S.parseDocLinks(lines.join('\n'), sites[0]).map(t => t.label), visible, name);
    }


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
    assert.deepStrictEqual(first.slice(0, 2).map((t) => t.id), [docId('live', '/docs/go-live-in-your-browser'), docId('live', '/docs/whip')]);
    assert.strictEqual(first[2].id, docId('services', '/docs'));
    assert.strictEqual(first[2].label, 'OpenVibe.Services developer guide');
    assert.strictEqual(first[3].id, docId('services', '/docs/events'));
    assert.strictEqual(first[3].summary, 'Documentation on openvibe.services');
    assert.strictEqual(warnings, 1, 'a failed refresh logs one bounded summary, not per-site spam');

    liveMode = 'fail';
    servicesMode = 'v2';
    const second = await docs.refresh();
    assert.strictEqual(fetched.length, 6);
    assert.deepStrictEqual(second.map((t) => t.id), [docId('live', '/docs/go-live-in-your-browser'), docId('live', '/docs/whip'), docId('services', '/docs')]);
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
    // This is the HTTPS reader with an inert response stub, never a connection.
    const { EventEmitter } = require('events');
    const mockRead = (type) => S.guardedGet('https://example.test/llms.txt', { request: (_url, _opts, deliver) => {
        const req = Object.assign(new EventEmitter(), { destroy() {}, end() {
            const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: { 'content-type': type }, destroy() {} });
            deliver(res);
            res.emit('data', Buffer.from(real));
            res.emit('end');
        } });
        return req;
    } });
    assert.strictEqual(await mockRead('text/markdown; charset=utf-8'), real);
    for (const type of ['application/json', 'application/problem+json; charset=utf-8', 'text/json']) {
        await assert.rejects(() => mockRead(type), /JSON response/, type + ' is not a Markdown listing');
    }

    // A 200 HTML or JSON maintenance response preserves the site's last good listing and the registry ETag; a valid empty
    // listing (or a plain-text outage page) keeps it until the empty answer has lasted DOCS_EMPTY_HOLD_MS, then
    // replaces it (changing the ETag), and the next valid listing recovers.
    let recoverMode = 'valid';
    let clock = 1_000_000;
    const recoverDocs = S.createDocsSource({
        sites: () => [{ id: 'live', name: 'Live', host: 'openvibe.live', status: 'open' }],
        fetchImpl: async () => {
            if (recoverMode === 'html-type') {
                return { status: 200, headers: { get: () => 'text/html; charset=utf-8' }, text: async () => '<!DOCTYPE html><html><body><h1>Maintenance</h1></body></html>' };
            }
            if (recoverMode === 'html-body') return { status: 200, text: async () => '<!doctype html><html><body>Down for maintenance</body></html>' };
            if (recoverMode === 'comment-fragment') {
                return new Response('<!---->\n<!-- hosting\nmaintenance -->\n<div role="status"><h1>Scheduled maintenance</h1></div>', {
                    headers: { 'content-type': 'text/plain; charset=utf-8' },
                });
            }
            if (recoverMode === 'same-line-comment-fragment') return new Response('<!-- hosting maintenance --> <main>Scheduled maintenance</main>');
            if (recoverMode === 'aside-fragment') {
                return new Response('<!-- provider\nmaintenance -->\n<aside role="status">Scheduled maintenance</aside>', {
                    headers: { 'content-type': 'text/plain; charset=utf-8' },
                });
            }
            if (recoverMode === 'same-line-aside-fragment') {
                return new Response('<!-- provider maintenance --> <aside role="status">Scheduled maintenance</aside>');
            }
            if (recoverMode === 'xhtml-type') return new Response('<p>Planned maintenance</p>', { headers: { 'content-type': 'application/xhtml+xml' } });
            if (recoverMode === 'table-fragment') return new Response('<!-- provider maintenance --> <table><tr><td>Back soon</td></tr></table>');
            if (recoverMode === 'form-fragment') return new Response('<!-- provider\nmaintenance -->\n<form><p>Back soon</p></form>');
            if (recoverMode === 'prefixed-table-fragment') return new Response('Maintenance now in progress\n<!-- provider --> <table><tr><td>Back soon</td></tr></table>', { headers: { 'content-type': 'text/plain' } });
            if (recoverMode === 'prefixed-form-fragment') return new Response('Maintenance now in progress\n<!-- provider --> <form><p>Back soon</p></form>', { headers: { 'content-type': 'text/plain' } });
            if (recoverMode === 'json-type') return new Response('{"status":"maintenance"}', { headers: { 'content-type': 'application/json' } });
            if (recoverMode === 'json-type-with-plain-body') return new Response('Maintenance now', { headers: { 'content-type': 'application/problem+json' } });
            if (recoverMode === 'json-body') return new Response('{\n  "status": "maintenance"\n}', { headers: { 'content-type': 'text/plain' } });
            if (recoverMode === 'raw-html-example') return new Response(['<details>', example, '</details>', '',
                '-     ' + example.slice(2), '', '+ ' + real.slice(2)].join('\n'));
            if (recoverMode === 'with-html-example') {
                return new Response('# OpenVibe.Live\n\n- ~~~html\n  <!doctype html>\n  <html><body>Example document</body></html>\n  ~~~\n' + real);
            }
            if (recoverMode === 'empty') return { status: 200, text: async () => '# OpenVibe.Live\n\nNo documentation pages listed.\n' };
            if (recoverMode === 'plain-unavailable') return new Response('Service unavailable\n', { headers: { 'content-type': 'text/plain' } });
            if (recoverMode === 'inline-custom-tag') return new Response('<ov-maintenance>Back soon</ov-maintenance>\n', { headers: { 'content-type': 'text/plain' } });
            if (recoverMode === 'blank') return new Response('');
            return { status: 200, text: async () => liveLlms };
        },
        log: { warn() {} },
        now: () => clock,
    });
    const validIds = [docId('live', '/docs/go-live-in-your-browser'), docId('live', '/docs/whip')];
    assert.deepStrictEqual((await recoverDocs.refresh()).map((t) => t.id), validIds);
    const recoverTerms = T.createTerms({
        db, sites: () => [{ id: 'live', name: 'Live', host: 'openvibe.live', status: 'open' }],
        catalog, products, docs: recoverDocs, log: { warn() {} },
    });
    await recoverTerms.refresh();
    const stableVersion = recoverTerms.get().version;
    assert.ok(recoverTerms.get().terms.some((t) => t.id === validIds[0]), 'docs terms are in the registry');
    for (const mode of ['html-type', 'html-body', 'comment-fragment', 'same-line-comment-fragment', 'aside-fragment',
        'same-line-aside-fragment', 'xhtml-type']) {
        recoverMode = mode;
        assert.deepStrictEqual((await recoverDocs.refresh()).map((t) => t.id), validIds, `${mode}: invalid HTML 200 keeps the last good listing`);
        await recoverTerms.refresh();
        assert.strictEqual(recoverTerms.get().version, stableVersion, `${mode}: invalid response keeps the registry ETag`);
    }
    const app = require('express')();
    app.use('/api/v1/terms', T.router({ terms: recoverTerms, requireAuth: (_req, _res, next) => next() }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
    try {
        const endpoint = 'http://127.0.0.1:' + server.address().port + '/api/v1/terms';
        const kept = await fetch(endpoint);
        assert.strictEqual(kept.status, 200);
        const etag = kept.headers.get('etag');
        assert.ok(etag);
        await kept.json();
        for (const mode of ['table-fragment', 'form-fragment', 'prefixed-table-fragment', 'prefixed-form-fragment', 'json-type',
            'json-type-with-plain-body', 'json-body']) {
            recoverMode = mode;
            await recoverDocs.refresh();
            await recoverTerms.refresh();
            const unchanged = await fetch(endpoint, { headers: { 'If-None-Match': etag } });
            assert.strictEqual(unchanged.status, 304, mode + ' keeps the mounted ETag');
        }
        recoverMode = 'raw-html-example';
        await recoverDocs.refresh();
        await recoverTerms.refresh();
        const changed = await fetch(endpoint, { headers: { 'If-None-Match': etag } });
        assert.strictEqual(changed.status, 200);
        const api = await changed.json();
        const OVTerms = require('openvibe-shared/ov-terms');
        const matcher = OVTerms.compile(api.terms, { version: api.version });
        const linked = OVTerms.linkText('Configuration example. Production settings.', { matcher }).filter((word) => word.term);
        assert.deepStrictEqual(linked.map((word) => word.term.label), visible, 'only authored links enter the mounted registry and Shared matcher');
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    recoverMode = 'with-html-example';
    assert.deepStrictEqual((await recoverDocs.refresh()).map((t) => t.label), visible, 'HTML inside Markdown code is not a maintenance response');
    await recoverTerms.refresh();
    assert.notStrictEqual(recoverTerms.get().version, stableVersion, 'a genuine new listing updates the ETag');
    assert.ok(recoverTerms.get().terms.some((t) => t.url === 'https://openvibe.live/docs/production-settings'));
    const exampleVersion = recoverTerms.get().version;
    // Zero pages from a site that had pages keeps its list, and the registry ETag, while the hold lasts.
    for (const mode of ['plain-unavailable', 'inline-custom-tag', 'empty']) {
        recoverMode = mode;
        clock += S.DOCS_REFRESH_MS;
        assert.deepStrictEqual((await recoverDocs.refresh()).map((t) => t.label), visible, mode + ': zero pages keep the last good list');
        await recoverTerms.refresh();
        assert.strictEqual(recoverTerms.get().version, exampleVersion, mode + ': zero pages keep the registry ETag');
    }
    // A listing with pages in between starts the hold again.
    recoverMode = 'with-html-example';
    clock += S.DOCS_REFRESH_MS;
    await recoverDocs.refresh();
    recoverMode = 'empty';
    clock += S.DOCS_REFRESH_MS;
    const heldFrom = clock;
    assert.strictEqual((await recoverDocs.refresh()).length, visible.length, 'a new empty answer starts a new hold');
    clock = heldFrom + S.DOCS_EMPTY_HOLD_MS - 1;
    assert.strictEqual((await recoverDocs.refresh()).length, visible.length, 'the hold lasts its full length');
    clock = heldFrom + S.DOCS_EMPTY_HOLD_MS;
    assert.deepStrictEqual(await recoverDocs.refresh(), [], 'a valid empty listing that lasts the hold is accepted');
    await recoverTerms.refresh();
    assert.notStrictEqual(recoverTerms.get().version, stableVersion, 'a valid empty listing changes the registry ETag');
    assert.ok(!recoverTerms.get().terms.some((t) => t.id.startsWith('docs:')), 'a valid empty listing removes the site docs terms');
    const emptyVersion = recoverTerms.get().version;
    recoverMode = 'blank';
    assert.deepStrictEqual(await recoverDocs.refresh(), [], 'a genuinely blank response is a valid empty listing');
    await recoverTerms.refresh();
    assert.strictEqual(recoverTerms.get().version, emptyVersion);
    recoverMode = 'valid';
    assert.deepStrictEqual((await recoverDocs.refresh()).map((t) => t.id), validIds, 'a later valid listing recovers');
    await recoverTerms.refresh();
    assert.strictEqual(recoverTerms.get().version, stableVersion, 'recovery restores the docs terms and ETag');
    assert.ok(recoverTerms.get().terms.some((t) => t.id === validIds[0]), 'recovered docs terms are back');

    // Registry integration: products join automatically, docs join after a refresh, label collisions are skipped.
    const docsSource = S.createDocsSource({
        sites: () => sites.slice(0, 1),
        fetchImpl: async () => ({
            status: 200,
            text: async () => `${liveLlms}\n- [OpenVibe Connect](https://openvibe.live/docs/connect.md): already a curated title\n- [Mac and Linux installer](https://openvibe.live/docs/installer.md): already a curated alias\n- [OpenVibe.Live API guide](https://openvibe.live/docs/guide.md): the first calls\n- [Tailscale Funnel](https://openvibe.live/docs/tailscale-funnel.md): approved Wiki page wins\n- [cloudflare   tunnel](https://openvibe.live/docs/cloudflare-tunnel.md): normalized Wiki title wins\n`,
        }),
        log: { warn() {} },
    });
    const terms = T.createTerms({ db, sites: () => sites.slice(0, 1), catalog, products, docs: docsSource, log: { warn() {} } });
    await terms.refresh();
    // Approved Wiki answers exist before harvested docs refresh; their normalized titles must not be overridden.
    await terms.request('Tailscale Funnel');
    assert.strictEqual((await terms.done('Tailscale Funnel', 'https://openvibe.wiki/glossary/tailscale-funnel', 'Wiki answer')).ok, true);
    await terms.request('cloudflare tunnel');
    assert.strictEqual((await terms.done('cloudflare tunnel', 'https://openvibe.wiki/glossary/cloudflare-tunnel', 'Wiki alias answer')).ok, true);
    let g = terms.get();
    assert.ok(g.terms.some((t) => t.id === 'product:pics' && t.url === 'https://openvibe.pics/'), 'product catalog terms are seeded');
    assert.ok(!g.terms.some((t) => t.id.startsWith('docs:')), 'no docs terms before the docs source has a snapshot');
    const before = g.version;
    await docsSource.refresh();
    await terms.refresh();
    g = terms.get();
    assert.ok(g.terms.some((t) => t.id === docId('live', '/docs/whip') && t.kind === 'page'));
    assert.ok(g.terms.some((t) => t.id === docId('live', '/docs/guide') && t.label === 'OpenVibe.Live API guide'));
    assert.ok(!g.terms.some((t) => t.url === 'https://openvibe.live/docs/connect'), 'a docs title matching a curated title is skipped');
    assert.ok(!g.terms.some((t) => t.url === 'https://openvibe.live/docs/installer'), 'a docs title matching a curated alias is skipped');
    assert.ok(g.terms.some((t) => t.label === 'OpenVibe Connect' && t.url === 'https://connect.openvibe.link/'), 'curated Connect stays');
    assert.ok(g.terms.some((t) => t.label === 'the Link installer' && t.aliases.includes('Mac and Linux installer')), 'curated installer alias stays');
    const tf = g.terms.find((t) => t.url === 'https://openvibe.wiki/glossary/tailscale-funnel');
    assert.ok(tf && tf.label === 'Tailscale Funnel' && tf.kind === 'concept', 'approved Wiki answer is preserved over harvested docs');
    assert.ok(!g.terms.some((t) => t.url === 'https://openvibe.live/docs/tailscale-funnel'), 'harvested Tailscale Funnel docs do not override the Wiki link');
    const cf = g.terms.find((t) => t.url === 'https://openvibe.wiki/glossary/cloudflare-tunnel');
    assert.ok(cf && cf.kind === 'concept', 'normalized title collision keeps the approved Wiki answer');
    assert.ok(!g.terms.some((t) => t.url === 'https://openvibe.live/docs/cloudflare-tunnel'), 'normalized harvested docs title does not override the Wiki link');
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
