'use strict';
// Plan 197: GET /api/v1/terms stays inside what the sites that read it accept, so a larger registry is never refused
// whole. openvibe-shared's ov-terms-linker refuses a reply over 2 MiB or 10,000 terms; OpenVibe.Live's glossary drops a
// URL over 500 characters. Curated terms are kept first, answered concepts are capped, done() refuses a long address.
// Ordinary in-memory stand-ins only: no network, no database.
const assert = require('assert');
const http = require('http');
const express = require('express');
const T = require('../server/terms');

const SHARED_MAX_BYTES = 2 * 1024 * 1024;
const SHARED_MAX_TERMS = 10_000;

// A stand-in for term_requests that honours the LIMIT the answered query passes.
function fakeDb(rows) {
    const calls = [];
    return { calls, prepare(sql) {
        return {
            all: async (...a) => {
                calls.push({ sql, args: a });
                if (!/status = 'done'/.test(sql)) return [];
                const limit = /LIMIT \?/.test(sql) ? a[0] : Infinity;
                return rows.filter((r) => r.status === 'done' && r.url).sort((x, y) => y.count - x.count).slice(0, limit)
                    .sort((x, y) => (x.name < y.name ? -1 : 1));
            },
            run: async (...a) => { calls.push({ sql, args: a }); return { changes: 1 }; },
        };
    } };
}

const tools = (n, extra = '') => ({ peek: () => ({ catalog: { tools: Array.from({ length: n }, (_, i) => ({
    id: `t${i}`, name: `Tool number ${i}`, tagline: extra, hosts: { canonical: `t${i}.openvibe.tools` } })) } }) });

async function served(terms) {
    const app = express();
    app.use('/api/v1/terms', T.router({ terms, requireAuth: (_q, _s, next) => next() }));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    try {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/terms`);
        const raw = Buffer.from(await res.arrayBuffer());
        return { raw, doc: JSON.parse(raw.toString('utf8')) };
    } finally { server.close(); }
}

(async () => {
    assert.ok(T.LIMITS.terms <= SHARED_MAX_TERMS / 2 && T.LIMITS.bytes <= SHARED_MAX_BYTES / 2, 'well inside the shared reader');
    assert.ok(T.LIMITS.url <= 500, 'inside Live\'s glossary URL limit');
    const curatedIds = T.CURATED.map((t) => t.id);

    // 1. More tools than the cap: the list stops at LIMITS.terms and the curated terms come first.
    {
        const terms = T.createTerms({ db: fakeDb([]), sites: [], catalog: tools(T.LIMITS.terms + 1500), products: [], log: { warn() {} } });
        await terms.refresh();
        const { raw, doc } = await served(terms);
        assert.strictEqual(doc.terms.length, T.LIMITS.terms, 'the count is capped');
        assert.strictEqual(doc.count, doc.terms.length, 'count matches the list the shared reader checks');
        assert.deepStrictEqual(doc.terms.slice(0, curatedIds.length).map((t) => t.id), curatedIds, 'curated terms first');
        assert.ok(raw.length <= T.LIMITS.bytes);
    }

    // 2. Long ordinary taglines: the byte budget cuts the tail before the count cap does, curated still kept.
    {
        const terms = T.createTerms({ db: fakeDb([]), sites: [], catalog: tools(T.LIMITS.terms, 'x'.repeat(400)), products: [], log: { warn() {} } });
        await terms.refresh();
        const { raw, doc } = await served(terms);
        assert.ok(raw.length <= T.LIMITS.bytes, `the reply is ${raw.length} bytes`);
        assert.ok(doc.terms.length < T.LIMITS.terms && doc.terms.length > 1000, 'cut by size, still a useful list');
        assert.ok(curatedIds.every((id) => doc.terms.some((t) => t.id === id)), 'every curated term kept');
        assert.strictEqual(doc.count, doc.terms.length);
    }

    // 3. Field bounds: a too-long id, label or URL leaves that term out; aliases and text are trimmed to size.
    {
        const long = (n) => 'a'.repeat(n);
        const docs = [
            { id: 'docs:ok', label: 'Good docs page', aliases: [...Array.from({ length: 40 }, (_, i) => `alias ${i}`), long(200), 7], url: 'https://openvibe.live/docs/ok', summary: long(1000), site: long(90), kind: 'page', sameAs: `https://openvibe.live/${long(600)}` },
            { id: 'docs:long-url', label: 'Long address', url: `https://openvibe.live/${long(600)}`, kind: 'page' },
            { id: 'docs:long-label', label: long(300), url: 'https://openvibe.live/docs/l', kind: 'page' },
            { id: `docs:${long(200)}`, label: 'Long id', url: 'https://openvibe.live/docs/i', kind: 'page' },
        ];
        const terms = T.createTerms({ db: fakeDb([]), sites: [], catalog: tools(0), products: [], docs, log: { warn() {} } });
        await terms.refresh();
        const g = terms.get();
        const ok = g.terms.find((t) => t.id === 'docs:ok');
        assert.ok(ok, 'an ordinary term with long extras is kept');
        assert.strictEqual(ok.aliases.length, T.LIMITS.aliases);
        assert.ok(ok.aliases.every((a) => typeof a === 'string' && a.length <= T.LIMITS.alias));
        assert.strictEqual(ok.summary.length, T.LIMITS.summary);
        assert.strictEqual(ok.site.length, T.LIMITS.site);
        assert.ok(!('sameAs' in ok), 'a too-long sameAs is left off');
        for (const id of ['docs:long-url', 'docs:long-label']) assert.ok(!g.terms.some((t) => t.id === id), `${id} left out`);
        assert.ok(g.terms.every((t) => t.id.length <= T.LIMITS.id && t.label.length <= T.LIMITS.label && t.url.length <= T.LIMITS.url));
    }

    // 4. Answered concepts are capped in the query (most asked kept) and come before harvested docs pages.
    {
        const rows = Array.from({ length: T.LIMITS.answered + 300 }, (_, i) => ({ name: `Concept ${String(i).padStart(5, '0')}`,
            url: `https://openvibe.wiki/c/${i}`, summary: 's', status: 'done', count: i }));
        const db = fakeDb(rows);
        const docs = [{ id: 'docs:late', label: 'A docs page', url: 'https://openvibe.live/docs/late', kind: 'page' }];
        const terms = T.createTerms({ db, sites: [], catalog: tools(0), products: [], docs, log: { warn() {} } });
        await terms.refresh();
        const q = db.calls.find((c) => /status = 'done'/.test(c.sql));
        assert.ok(/LIMIT \?/.test(q.sql) && q.args[0] === T.LIMITS.answered, 'the database read is capped');
        const g = terms.get();
        const concepts = g.terms.filter((t) => t.kind === 'concept' && t.site === 'wiki');
        assert.strictEqual(concepts.length, T.LIMITS.answered);
        assert.ok(!concepts.some((t) => t.label === 'Concept 00000'), 'the least asked answer is the one dropped');
        const ids = g.terms.map((t) => t.id);
        assert.ok(ids.indexOf('docs:late') > ids.indexOf(concepts[concepts.length - 1].id), 'approved answers before docs pages');
    }

    // 5. done() refuses an address longer than the sites keep, before writing anything.
    {
        const db = fakeDb([]);
        const terms = T.createTerms({ db, sites: [], catalog: tools(0), products: [], log: { warn() {} } });
        const out = await terms.done('Tailscale Funnel', `https://openvibe.wiki/${'a'.repeat(T.LIMITS.url)}`);
        assert.strictEqual(out.ok, false);
        assert.ok(!db.calls.some((c) => /^UPDATE/.test(c.sql.trim())), 'nothing written');
        assert.strictEqual((await terms.done('Tailscale Funnel', 'https://openvibe.wiki/glossary/tailscale-funnel')).ok, true, 'an ordinary address still answers');
    }

    console.log('terms bounds: the public registry stays inside every reader\'s limits, curated terms first');
})().catch((err) => { console.error(err); process.exit(1); });
