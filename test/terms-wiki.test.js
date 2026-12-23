'use strict';
// OpenVibe Terms: OpenVibe.Wiki article titles and redirects as registry terms (plan card 38 SEARCH-03). A synthetic
// Wiki catalogue with case-distinct paths, a literal /index page, a genuine alias (the same page twice and its
// redirects) and titles that collide with curated terms: each path keeps its exact canonical URL, curated, site and
// approved terms keep their labels and aliases, harvested docs never take a Wiki title, and person/name, private,
// off-host and one-word entries stay out.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const S = require('../server/terms/seeds');
const T = require('../server/terms');

const W = 'https://openvibe.wiki';
const catalogue = { pages: [
    { title: 'Tailscale Funnel', url: `${W}/w/net/Tailscale-Funnel`, redirects: ['Funnel by Tailscale', 'tailscale   funnel'] },
    { title: 'Funnel setup notes', url: `${W}/w/net/tailscale-funnel` },
    { title: 'Guides home page', url: `${W}/w/guides/index` },
    { title: 'Guides overview', url: `${W}/w/guides/index-page` },
    // The same page again (with a fragment) is a genuine alias, not a second term.
    { title: 'Funnel the Tailscale way', url: `${W}/w/net/Tailscale-Funnel#setup`, redirects: ['Funnel by Tailscale'] },
    // A title another article already claimed is left out.
    { title: 'Funnel by Tailscale', url: `${W}/w/other/funnel` },
    // Curated collisions: the article's own title, and a redirect that names a curated alias.
    { title: 'OpenVibe Connect', url: `${W}/w/net/connect` },
    { title: 'Installing OpenVibe Link', url: `${W}/w/net/install-link`, redirects: ['Mac and Linux installer', 'Link setup guide'] },
    // An approved Wiki answer already names this concept.
    { title: 'Cloudflare Tunnel', url: `${W}/w/net/cloudflare-tunnel-article` },
    // Name and person auto-linking stays off; private, unindexed, off-host, query and malformed entries stay out.
    { title: 'Ada Lovelace', url: `${W}/w/people/ada-lovelace`, kind: 'person' },
    { title: 'Grace Hopper', url: `${W}/w/people/grace-hopper`, type: 'name' },
    { title: 'Members only guide', url: `${W}/w/team/members`, visibility: 'members' },
    { title: 'Draft sync guide', url: `${W}/w/net/draft-sync`, indexable: false },
    { title: 'Elsewhere wiki page', url: 'https://evil.example/w/net/elsewhere' },
    { title: 'Plain http page', url: 'http://openvibe.wiki/w/net/plain' },
    { title: 'Query page guide', url: `${W}/w/net/q?x=1` },
    { title: 'Space index page', url: `${W}/s/net` },
    { title: 'Dotted path page', url: `${W}/w/net/..` },
    { title: 'Funnel', url: `${W}/w/net/one-word` },
    { title: '@someone profile', url: `${W}/w/net/handle` },
    { title: '<b>Bold</b> title', url: `${W}/w/net/markup` },
    null, 'junk', { url: `${W}/w/net/untitled` },
] };

// 1. The seed itself.
const terms = S.wikiTerms(catalogue);
const byUrl = new Map(terms.map((t) => [t.url, t]));
const upper = byUrl.get(`${W}/w/net/Tailscale-Funnel`);
const lower = byUrl.get(`${W}/w/net/tailscale-funnel`);
assert.ok(upper && lower, 'case-distinct paths are two articles');
assert.notStrictEqual(upper.id, lower.id, 'case-distinct paths get distinct ids');
assert.strictEqual(upper.label, 'Tailscale Funnel');
assert.strictEqual(lower.label, 'Funnel setup notes');
assert.deepStrictEqual(upper.aliases, ['Funnel by Tailscale', 'Funnel the Tailscale way'], 'redirects and the same page\'s other title are aliases, each once');
assert.ok(byUrl.get(`${W}/w/guides/index`), 'a literal /index page keeps its own path');
assert.ok(!byUrl.has(`${W}/w/guides`) && !byUrl.has(`${W}/w/guides/`), '/index is never folded into its parent');
assert.notStrictEqual(byUrl.get(`${W}/w/guides/index`).id, byUrl.get(`${W}/w/guides/index-page`).id);
assert.ok(!byUrl.has(`${W}/w/other/funnel`), 'a title another article claimed is left out');
for (const t of terms) {
    assert.strictEqual(t.site, 'wiki');
    assert.strictEqual(t.kind, 'concept');
    assert.ok(t.url.startsWith(`${W}/w/`) && !/[#?]/.test(t.url), `${t.url} is a clean canonical Wiki article URL`);
    assert.ok(/^wiki:[a-z0-9-]+-[0-9a-f]{10}$/.test(t.id), `${t.id} is a bounded id`);
    assert.ok(!t.bareStart);
}
for (const gone of ['ada-lovelace', 'grace-hopper', 'members', 'draft-sync', 'elsewhere', 'plain', '/q', '/s/net', 'one-word', 'handle', 'markup', 'untitled']) {
    assert.ok(!terms.some((t) => t.url.includes(gone)), `${gone} stays out`);
}
assert.strictEqual(terms.length, 7);
assert.deepStrictEqual(S.wikiTerms(null), []);
assert.deepStrictEqual(S.wikiTerms([{ title: 'Other host page', url: 'https://openvibe.wiki/w/a/b' }], { host: 'wiki.openvibe.test' }), []);

(async () => {
    // 2. In the registry: curated, site and approved Wiki answers win; Wiki articles beat harvested docs.
    const db = { prepare: () => ({
        all: async () => [{ name: 'Cloudflare Tunnel', url: `${W}/glossary/cloudflare-tunnel`, summary: 'Approved' }],
        run: async () => ({ changes: 0 }),
    }) };
    const docs = [{ id: 'docs:live:funnel', label: 'Guides overview', aliases: [], url: 'https://openvibe.live/docs/funnel', summary: 'Docs', site: 'live', kind: 'page' },
        { id: 'docs:live:other', label: 'Streaming from a phone', aliases: [], url: 'https://openvibe.live/docs/phone', summary: 'Docs', site: 'live', kind: 'page' }];
    const sites = [{ id: 'live', name: 'Live', host: 'openvibe.live', status: 'open' }];
    const catalog = { peek: () => ({ catalog: { tools: [] } }) };
    const reg = T.createTerms({ db, sites, catalog, products: [], docs, wiki: { terms: () => S.wikiTerms(catalogue) }, log: { warn() {} } });
    const without = T.createTerms({ db, sites, catalog, products: [], docs, log: { warn() {} } });
    await reg.refresh();
    await without.refresh();
    const g = reg.get();
    const find = (url) => g.terms.find((t) => t.url === url);
    assert.ok(find(`${W}/w/net/Tailscale-Funnel`) && find(`${W}/w/net/tailscale-funnel`) && find(`${W}/w/guides/index`), 'Wiki articles join the registry');
    assert.ok(!find(`${W}/w/net/connect`), 'a Wiki title equal to a curated label is left out');
    assert.ok(g.terms.some((t) => t.id === 'connect' && t.url === 'https://connect.openvibe.link/'), 'curated Connect keeps its link');
    const install = find(`${W}/w/net/install-link`);
    assert.deepStrictEqual(install.aliases, ['Link setup guide'], 'a redirect naming a curated alias is dropped');
    assert.ok(g.terms.find((t) => t.id === 'link-download').aliases.includes('Mac and Linux installer'), 'the curated alias stays on the curated term');
    assert.ok(!find(`${W}/w/net/cloudflare-tunnel-article`), 'an approved Wiki answer keeps its label');
    assert.ok(find(`${W}/glossary/cloudflare-tunnel`), 'the approved answer stays');
    assert.ok(!find('https://openvibe.live/docs/funnel'), 'harvested docs never take a Wiki title');
    assert.ok(find('https://openvibe.live/docs/phone'), 'other docs still join');
    assert.ok(g.terms.findIndex((t) => t.site === 'wiki' && t.id.startsWith('wiki:')) < g.terms.findIndex((t) => t.id.startsWith('docs:')), 'Wiki articles come before docs, so a cut drops docs first');
    // A site's host alias may differ from its own label only in case; across terms no name is served twice.
    const labels = g.terms.flatMap((t) => [...new Set([t.label, ...t.aliases].map((s) => s.toLowerCase()))]);
    assert.strictEqual(new Set(labels).size, labels.length, 'no label or alias is served by two terms');
    assert.ok(!g.terms.some((t) => /lovelace|hopper/i.test(t.label)), 'no person or name term');
    assert.notStrictEqual(g.version, without.get().version);
    assert.ok(!without.get().terms.some((t) => t.id.startsWith('wiki:')), 'with no Wiki source there are no Wiki terms');

    // 3. Nothing hands Wiki articles to the production registry yet.
    const indexSrc = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    const call = /^.*require\('\.\/terms'\)\.createTerms\(.*$/m.exec(indexSrc);
    assert.ok(call && !/\bwiki\b/.test(call[0]), 'production createTerms gets no Wiki source');

    console.log('terms wiki: Wiki titles and redirects join the registry at exact paths, curated terms win, no person links');
})().catch((e) => { console.error(e); process.exit(1); });
