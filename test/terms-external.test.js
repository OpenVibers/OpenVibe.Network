'use strict';
// External concepts in the link registry (plan-link-graph-1218 piece 2): documented standards and formats get a sourced https URL.
const assert = require('assert');
const T = require('../server/terms');
const db = { prepare() { return { run: async () => ({ changes: 0 }), all: async () => [] }; } };
const terms = T.createTerms({ db, sites: [], catalog: { peek: () => ({ catalog: { tools: [] } }) }, log: { warn() {} } });
(async () => {
    await terms.refresh();
    const byId = new Map(terms.get().terms.map((t) => [t.id, t]));
    const expected = {
        oauth2: 'https://www.rfc-editor.org/rfc/rfc6749',
        webauthn: 'https://www.w3.org/TR/webauthn-2/',
        webrtc: 'https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API',
        hls: 'https://www.rfc-editor.org/rfc/rfc8216',
        'json-ld': 'https://www.w3.org/TR/json-ld11/',
        'llms-txt': 'https://llmstxt.org/',
        activitypub: 'https://www.w3.org/TR/activitypub/',
        rss: 'https://www.rssboard.org/rss-specification',
        webp: 'https://developers.google.com/speed/webp',
        avif: 'https://aomediacodec.github.io/av1-avif/',
        'json-schema': 'https://json-schema.org/',
    };
    for (const [id, url] of Object.entries(expected)) {
        const t = byId.get(id);
        assert.ok(t, `external term ${id} is in the registry`);
        assert.strictEqual(t.url, url);
        assert.strictEqual(t.site, 'external');
        assert.strictEqual(t.kind, 'concept');
        assert.ok(t.label && t.summary && /^https:\/\//.test(t.url));
    }
    assert.deepStrictEqual(byId.get('oauth2').aliases, ['OAuth']);
    terms.CURATED.push({ id: 'external-openvibe', label: 'OpenVibe Docs', aliases: [], url: 'https://openvibe.network/docs', summary: 'not external', site: 'external', kind: 'concept' });
    try {
        await terms.refresh();
        assert.ok(!terms.get().terms.some((t) => t.id === 'external-openvibe'), 'external concepts never point at OpenVibe property');
    } finally { terms.CURATED.pop(); await terms.refresh(); }
    assert.ok(terms.get().terms.every((t) => /^https:\/\//.test(t.url)));
    console.log('terms external: 11 curated external concepts passed');
})().catch((e) => { console.error(e); process.exit(1); });
