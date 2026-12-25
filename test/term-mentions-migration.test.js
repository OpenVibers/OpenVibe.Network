'use strict';
// The term mentions tables (migrations/0141_term_mentions.sql, 0142_term_mentions_publication.sql) reach a database
// that production already migrated, and backlinks follow their page's publication.
//
// Review of b308922a: the file was numbered 0111, below 0127-0129 already on main, and the openvibe-sdk/db runner
// refuses a pending file numbered below an applied one, so the issuer would not boot after deploy. This test migrates
// a database with the ledger production had before this change (every migration below 0141, main's last being 0140;
// main took 0137-0140 while this was open, so the files moved from 0137/0138 to 0139/0140, then to 0141/0142),
// then runs the real directory plus a later migration: the term mentions migrations apply on top, once, and a later
// valid migration does not break the test (review of 3803c0fc: it required this change to sort last forever).
//
// Review of 3803c0fc, point 2: after a publisher hides or deletes a page (POST /api/v1/terms/discover withdrawal),
// its stored title and URL were still served as a backlink, and a late report republished them. Now the withdrawal
// removes the page's backlinks, a late report for the withdrawn publication is refused, the read leaves out any
// withdrawn page, and a batch is one transaction (a failure part way publishes nothing and is refunded whole).
//   node test/term-mentions-migration.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const T = require('../server/terms');
const { createDiscovery } = require('../server/terms/discovery');

const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, warn() {}, error() {} };
const FIRST = '0141';           // the first migration of this change
const MAIN_LAST = '0140';       // main's last migration when this change was written: production's ledger before it

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    assert.strictEqual(new Set(files.map((f) => f.slice(0, 4))).size, files.length, 'every migration number is unique');
    assert.ok(files.includes('0141_term_mentions.sql') && files.includes('0142_term_mentions_publication.sql'));
    // The pre-change ledger is pinned by number, not by "everything but mine", so a later migration changes nothing here.
    const before = files.filter((f) => f.slice(0, 4) < FIRST);
    assert.strictEqual(before[before.length - 1].slice(0, 4), MAIN_LAST, 'the fixture is the ledger production had before this change');

    const dir = (list, extra = {}) => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-term-mentions-'));
        for (const f of list) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(d, f));
        for (const [f, sql] of Object.entries(extra)) fs.writeFileSync(path.join(d, f), sql);
        return d;
    };
    const t = await createTestDb({ migrations: dir(before), store: process.env.NETWORK_TEST_STORE || 'pglite', service: 'network', log: quiet });
    // Schema changes run as the owner (DATABASE_DIRECT_URL), as server/db/database.js does; PGlite has one role.
    const asOwner = async (fn) => {
        if (!t.directUrl) return fn(t.db);
        const owner = createDb({ url: t.directUrl, service: 'network-test-owner', max: 1, log: quiet });
        try { return await fn(owner); } finally { await owner.close(); }
    };
    const servers = [];
    try {
        assert.strictEqual((await t.db.prepare('SELECT id FROM ov_migrations ORDER BY id').all()).pop().id, MAIN_LAST);

        // A release that ran only 0141 (term_mentions without its publication key, as an earlier revision of this change) left a mention row without a publication key.
        const onlyFirst = await asOwner((db) => db.migrate({ dir: dir([...before, '0141_term_mentions.sql']), log: quiet }));
        assert.deepStrictEqual(onlyFirst.applied.map((m) => m.id), ['0141']);
        await t.db.prepare("INSERT INTO term_mentions (term_id, url, site, title) VALUES ('connect', 'https://openvibe.wiki/Old', 'wiki', 'Born before')").run();

        // The real directory plus a later migration: 0142 applies on top, and a later number is fine.
        const later = { '9999_later_example.sql': '-- phase: expand\nCREATE TABLE IF NOT EXISTS later_example (id integer);\n' };
        const all = dir(files, later);
        const first = await asOwner((db) => db.migrate({ dir: all, log: quiet }));
        assert.deepStrictEqual(first.applied.slice(0, 1).map((m) => [m.id, m.name, m.phase]), [['0142', 'term_mentions_publication', 'expand']]);
        assert.strictEqual(first.applied[first.applied.length - 1].id, '9999', 'a migration after this change applies after it');
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: all, log: quiet }))).applied, [], 'already applied');

        const sites = [
            { id: 'wiki', service: 'wiki', name: 'Wiki', host: 'openvibe.wiki', status: 'open' },
            { id: 'blog', service: 'blog', name: 'Blog', host: 'openvibe.blog', status: 'open' },
        ];
        // A stand-in database over the real one that can fail the n-th mention insert of a batch.
        let failInsertAt = 0, inserts = 0;
        const db = Object.assign(Object.create(t.db), {
            prepare(sql) {
                const st = t.db.prepare(sql);
                if (!/INSERT INTO term_mentions/.test(sql)) return st;
                return Object.assign(Object.create(st), { run: async (...a) => {
                    inserts++;
                    if (failInsertAt && inserts === failInsertAt) throw new Error('connection lost');
                    return st.run(...a);
                } });
            },
            tx: (fn, opts) => t.db.tx(fn, opts),
        });
        const terms = T.createTerms({ db, sites, log: quiet });
        await terms.refresh();
        const discovery = createDiscovery({ db: t.db, terms, sites, extract: async () => [] });
        const urls = async (id = 'connect') => (await terms.backlinks(id, 200)).map((l) => l.url);

        // Born before: the keyless row cannot be checked against a withdrawal, so it is not served until reported again.
        assert.deepStrictEqual(await urls(), [], 'a row without a publication key is not served');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Old', title: 'Old, again' }]), { ok: true, recorded: 1, withdrawn: 0 });
        assert.deepStrictEqual(await urls(), ['https://openvibe.wiki/Old'], 're-reporting the page sets its key');

        // Record, re-record (one row per term and page, canonical URL: tracking parameters and a trailing slash dropped).
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming', title: 'Streaming' }]), { ok: true, recorded: 1, withdrawn: 0 });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming/?utm_source=x', title: 'Streaming, again' }]), { ok: true, recorded: 1, withdrawn: 0 });
        let links = await terms.backlinks('connect');
        const streaming = links.find((l) => l.url === 'https://openvibe.wiki/Streaming');
        assert.deepStrictEqual([streaming.site, streaming.title], ['wiki', 'Streaming, again']);
        assert.ok(streaming.seen_at);
        assert.strictEqual(links.filter((l) => l.url.startsWith('https://openvibe.wiki/Streaming')).length, 1, 'one row per term and page');
        assert.deepStrictEqual(await terms.recordMentions([
            { term_id: 'connect', url: 'https://openvibe.closed/x' },
            { term_id: 'connect', url: 'https://example.com/x' },
            { term_id: 'connect', url: 'http://openvibe.blog/insecure' },
        ]), { ok: true, recorded: 0, withdrawn: 0 }, 'only pages of listed open OpenVibe sites');

        // A page discovery never saw is deleted by its publisher: its backlink goes, and a late report is refused.
        const hidden = 'https://openvibe.blog/post/hidden';
        await terms.recordMentions([{ term_id: 'connect', url: hidden, title: 'A post its author hid' }]);
        assert.ok((await urls()).includes(hidden));
        const w = await discovery.discover({ service: 'blog', url: hidden, deleted: true });
        assert.strictEqual(w.withdrawn, true);
        assert.ok(!(await urls()).includes(hidden), 'the withdrawn page is no longer a backlink');
        assert.strictEqual(await t.db.prepare('SELECT 1 AS x FROM term_mentions WHERE url = ?').get(hidden), undefined, 'its stored title and URL are deleted');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: `${hidden}?utm_campaign=late`, title: 'A post its author hid' }]),
            { ok: true, recorded: 0, withdrawn: 1 }, 'a late report for the withdrawn page is refused');
        assert.ok(!(await urls()).includes(hidden), 'the late report republished nothing');
        // The publisher's next public revision publishes the page again, and so its backlinks.
        await discovery.discover({ service: 'blog', url: hidden, revision: 'r2', title: 'Back', text: 'Nothing new', published: true, visibility: 'public' });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: hidden, title: 'Back' }]), { ok: true, recorded: 1, withdrawn: 0 });
        assert.ok((await urls()).includes(hidden));

        // A page discovery knows is unpublished at its revision: the same.
        const post = 'https://openvibe.blog/post/known';
        await discovery.discover({ service: 'blog', url: post, revision: '1', title: 'Known', text: 'Plain words', published: true, visibility: 'public' });
        await terms.recordMentions([{ term_id: 'connect', url: post, title: 'Known' }, { term_id: 'whip', url: post, title: 'Known' }]);
        assert.ok((await urls()).includes(post) && (await urls('whip')).includes(post));
        await discovery.discover({ service: 'blog', url: post, revision: '1', published: false });
        assert.ok(!(await urls()).includes(post) && !(await urls('whip')).includes(post), 'every term loses the unpublished page');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: post }]), { ok: true, recorded: 0, withdrawn: 1 });

        // A row that reached the store while its page was being withdrawn is still never served.
        const raced = 'https://openvibe.blog/post/raced';
        await discovery.discover({ service: 'blog', url: raced, deleted: true });
        const { key } = require('../server/terms/discovery').locatePage(raced, sites);
        await t.db.prepare("INSERT INTO term_mentions (term_id, url, publication_key, site, title) VALUES ('connect', ?, ?, 'blog', 'Raced')").run(raced, key);
        assert.ok(!(await urls()).includes(raced), 'the read leaves out a withdrawn page');

        // One batch, one transaction: a failure part way publishes nothing.
        inserts = 0; failInsertAt = 2;
        await assert.rejects(() => terms.recordMentions([
            { term_id: 'connect', url: 'https://openvibe.wiki/Batch-a' }, { term_id: 'connect', url: 'https://openvibe.wiki/Batch-b' },
        ]), /connection lost/);
        assert.ok(!(await urls()).some((u) => /Batch-/.test(u)), 'the rows before the failure were rolled back');
        failInsertAt = 0;

        // Over HTTP: the failed batch is refunded whole (nothing of it was kept), a withdrawn page is refused and
        // never served, the term read is not kept by a shared cache, and a failed read says so.
        const app = express();
        const requireAuth = (req, res, next) => { req.user = { subject_id: 'usr_staff', role: 'admin' }; next(); };
        app.use('/api/v1/terms', T.router({ terms, requireAuth, mentionsPerDay: 2 }));
        const server = http.createServer(app).listen(0);
        servers.push(server);
        const base = `http://127.0.0.1:${server.address().port}/api/v1/terms`;
        const report = (list) => fetch(`${base}/mentions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mentions: list }) });
        const pair = [{ term_id: 'connect', url: 'https://openvibe.wiki/Http-a' }, { term_id: 'connect', url: 'https://openvibe.wiki/Http-b' }];
        inserts = 0; failInsertAt = 2;
        assert.strictEqual((await report(pair)).status, 503);
        failInsertAt = 0;
        assert.ok(!(await urls()).some((u) => /Http-/.test(u)), 'a 503 left nothing public');
        let r = await report(pair);
        assert.strictEqual(r.status, 200, 'the failed batch did not use the quota');
        assert.deepStrictEqual(await r.json(), { ok: true, recorded: 2, withdrawn: 0 });
        assert.strictEqual((await report([{ term_id: 'connect', url: 'https://openvibe.wiki/Http-c' }])).status, 429);

        r = await fetch(`${base}/connect`);
        assert.strictEqual(r.headers.get('cache-control'), 'no-cache', 'a withdrawable title is not kept by a shared cache');
        const one = await r.json();
        assert.ok(one.backlinks.some((b) => b.url === 'https://openvibe.wiki/Http-a'));
        assert.ok(![post, raced].some((u) => one.backlinks.some((b) => b.url === u)), 'no withdrawn page is served');
        const broken = { ...terms, backlinks: async () => { throw new Error('down'); } };
        const app2 = express();
        app2.use('/api/v1/terms', T.router({ terms: broken, requireAuth }));
        const server2 = http.createServer(app2).listen(0);
        servers.push(server2);
        r = await fetch(`http://127.0.0.1:${server2.address().port}/api/v1/terms/connect`);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store');
        assert.deepStrictEqual((await r.json()).backlinks_unavailable, true, 'a failed read is not "no backlinks"');
        console.log('term-mentions-migration: ok');
    } finally {
        for (const s of servers) s.close();
        await t.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
