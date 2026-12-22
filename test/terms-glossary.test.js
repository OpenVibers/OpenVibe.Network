'use strict';
// /glossary (plan-link-graph-1218 piece 7 slice): the term registry as an indexable page — grouped by kind,
// every term anchored and linking to its OpenVibe page, DefinedTermSet JSON-LD mirroring the list, and
// registry text (operator- and request-derived) never reaching the page as markup.
const assert = require('assert');
const { render, groupsOf, definedTerm } = require('../server/terms/glossary');

const terms = [
    { id: 'tool:yt', label: 'YouTube Downloader', aliases: [], url: 'https://yt.openvibe.tools/', summary: 'Save a video', site: 'tools', kind: 'tool' },
    { id: 'site:live', label: 'OpenVibe.Live', aliases: ['OpenVibe Live', 'openvibe.live'], url: 'https://openvibe.live/', summary: 'Go live from your browser', site: 'live', kind: 'site' },
    { id: 'connect', label: 'OpenVibe Connect', aliases: ['Connect'], url: 'https://connect.openvibe.link/', summary: 'Share one port', site: 'connect', kind: 'feature' },
    { id: 'concept:whipc', label: 'WHIP', aliases: [], url: 'https://openvibe.wiki/whip', summary: 'WebRTC ingest', site: 'wiki', kind: 'concept', sameAs: 'https://www.wikidata.org/wiki/Q1' },
    { id: 'bad:nohttps', label: 'Not HTTPS', aliases: [], url: 'http://example.com/', summary: 'must be excluded', site: 'x', kind: 'page' },
    { id: 'evil:1', label: '</script><script>alert(1)</script>', aliases: ['<b>bold</b>'], url: 'https://openvibe.live/evil', summary: 'x <img src=x onerror=alert(2)>', site: 'live', kind: 'page' },
];

const groups = groupsOf(terms);
assert.deepStrictEqual(groups.map((g) => g.kind), ['site', 'feature', 'page', 'tool', 'concept'], 'groups in fixed kind order, empty kinds dropped');
assert.ok(!groups.some((g) => g.terms.some((t) => t.id === 'bad:nohttps')), 'non-https terms are excluded');
assert.deepStrictEqual(definedTerm(terms[3]), { '@type': 'DefinedTerm', name: 'WHIP', url: 'https://openvibe.wiki/whip', description: 'WebRTC ingest', sameAs: 'https://www.wikidata.org/wiki/Q1', inDefinedTermSet: 'https://openvibe.network/glossary' });

const html = render({ terms });
assert.ok(html.includes('<title>OpenVibe glossary: 5 terms'), 'title carries the usable count');
assert.ok(html.includes('href="https://openvibe.network/glossary"'), 'canonical');
assert.ok(html.includes('id="site:live"') && html.includes('href="https://openvibe.live/"'), 'term anchored and linking');
assert.ok(html.includes('also: OpenVibe Live, openvibe.live'), 'aliases shown');
assert.ok(!html.includes('</script><script>alert(1)'), 'hostile label never reaches the page as markup');
assert.ok(!html.includes('<img src=x onerror'), 'hostile summary escaped in the card');
const m = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
assert.ok(m, 'JSON-LD block present');
const ld = JSON.parse(m[1]);
assert.strictEqual(ld['@type'], 'DefinedTermSet');
assert.strictEqual(ld.hasDefinedTerm.length, 5);
assert.ok(ld.hasDefinedTerm.some((t) => t.name === 'WHIP' && t.sameAs), 'DefinedTerms mirror the list');
assert.ok(!m[1].includes('</script>') && m[1].includes('\\u003c/script>'), 'JSON-LD escapes < so it cannot break out of its script tag');
assert.ok(html.indexOf('id="kind-site"') > -1 && html.indexOf('id="kind-site"') < html.indexOf('id="kind-tool"'), 'sections in kind order');

const empty = render({ terms: [] });
assert.ok(empty.includes('OpenVibe glossary: 0 terms') && JSON.parse(empty.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]).hasDefinedTerm.length === 0, 'empty registry renders an empty set');
console.log('terms-glossary: grouped indexable glossary with DefinedTermSet JSON-LD and escaped registry text: passed');
