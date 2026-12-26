'use strict';
// The term mentions tables (migrations/0160_term_mentions.sql, 0161_term_mentions_publication.sql) reach a database
// that production already migrated, and backlinks follow their page's publication.
//
// Review of b308922a: the file was numbered 0111, below 0127-0129 already on main, and the openvibe-sdk/db runner
// refuses a pending file numbered below an applied one, so the issuer would not boot after deploy. This test migrates
// a database with the ledger production had before this change (every migration below 0160, main's last being 0159;
// main took 0137-0155 while this was open, so the files moved from 0137/0138 to 0139/0140, to 0141/0142, then
// (review of 97368052, point 3: main's 0141 and 0142 duplicated those ids at boot) to 0155/0157, then (review of
// ac129c4e: main's 0155_link_send_withdraw.sql duplicated 0155, and the runner refuses a duplicate id) to 0157/0160,
// then (review of 35801412: main's 0156_ai_activity_rollups.sql moved the pre-change ledger to 0156, and main's
// 0157_history_agents_forget.sql duplicated 0157) to 0160/0161; review of 5e307639: main's 0158 and 0159 joined
// the ledger below 0160, so its last is now 0159),
// then runs the real directory plus a later migration: the term mentions migrations apply on top, once, and a later
// valid migration does not break the test (review of 3803c0fc: it required this change to sort last forever).
//
// Review of 3803c0fc, point 2: after a publisher hides or deletes a page (POST /api/v1/terms/discover withdrawal),
// its stored title and URL were still served as a backlink, and a late report republished them. Now the withdrawal
// removes the page's backlinks, a late report for the withdrawn publication is refused, the read leaves out any
// withdrawn page, and a batch is one transaction (a failure part way publishes nothing and is refunded whole).
//
// Review of 97368052, point 2: a page withdrawn and republished with a redacted title got its old title back from a
// delayed report of the withdrawn revision, since the writer checked only the head's status. Now every report names its
// publication revision: one older than the public head, or than the stored row, is refused as stale, a newer public
// revision removes the backlinks of older ones, and the read never serves a row older than the head.
//
// Review of ced69356, point 3: on a page with no discovery head, discovery's first head deleted a backlink by term and
// URL only, so a reporter's revision 2 write that committed after discovery read the revision 1 row was deleted too.
// Now discovery locks the rows before comparing and deletes only the revision it compared, and a reporter whose row
// was deleted under it reads the new head again and writes the report anew instead of counting a missing row.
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
const FIRST = '0160';           // the first migration of this change
const MAIN_LAST = '0159';       // main's last migration below this change (0158/0159 landed while it was open): production's ledger before it

(async () => {
    const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
    assert.strictEqual(new Set(files.map((f) => f.slice(0, 4))).size, files.length, 'every migration number is unique');
    assert.ok(files.includes('0160_term_mentions.sql') && files.includes('0161_term_mentions_publication.sql'));
    // Main's own 0155 is part of the ledger before this change, not a sibling of it.
    assert.ok(files.includes('0155_link_send_withdraw.sql'), 'main\'s 0155 is in the directory');
    assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === '0155'), ['0155_link_send_withdraw.sql'], 'this change does not reuse main\'s 0155');
    assert.deepStrictEqual(files.filter((f) => f.slice(0, 4) === '0157'), ['0157_history_agents_forget.sql'], 'this change does not reuse main\'s 0157');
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

        // A release that ran only 0160 (term_mentions without its publication key, as an earlier revision of this change) left a mention row without a publication key.
        const onlyFirst = await asOwner((db) => db.migrate({ dir: dir([...before, '0160_term_mentions.sql']), log: quiet }));
        assert.deepStrictEqual(onlyFirst.applied.map((m) => m.id), ['0160']);
        await t.db.prepare("INSERT INTO term_mentions (term_id, url, site, title) VALUES ('connect', 'https://openvibe.wiki/Old', 'wiki', 'Born before')").run();

        // The real directory plus a later migration: 0161 applies on top, and a later number is fine.
        const later = { '9999_later_example.sql': '-- phase: expand\nCREATE TABLE IF NOT EXISTS later_example (id integer);\n' };
        const all = dir(files, later);
        const first = await asOwner((db) => db.migrate({ dir: all, log: quiet }));
        assert.deepStrictEqual(first.applied.slice(0, 1).map((m) => [m.id, m.name, m.phase]), [['0161', 'term_mentions_publication', 'expand']]);
        assert.strictEqual(first.applied[first.applied.length - 1].id, '9999', 'a migration after this change applies after it');
        assert.deepStrictEqual(first.held, []);
        assert.deepStrictEqual((await asOwner((db) => db.migrate({ dir: all, log: quiet }))).applied, [], 'already applied');

        const sites = [
            { id: 'wiki', service: 'wiki', name: 'Wiki', host: 'openvibe.wiki', status: 'open' },
            { id: 'blog', service: 'blog', name: 'Blog', host: 'openvibe.blog', status: 'open' },
        ];
        // A stand-in database over the real one that can fail the n-th mention insert of a batch, and can run a
        // concurrent writer's committed change just before the reporter locks an existing mention row.
        let failInsertAt = 0, inserts = 0, beforeRowLock = null;
        const db = Object.assign(Object.create(t.db), {
            prepare(sql) {
                const st = t.db.prepare(sql);
                if (/^SELECT revision FROM term_mentions/.test(sql)) {
                    return Object.assign(Object.create(st), { get: async (...a) => {
                        const hook = beforeRowLock; beforeRowLock = null;
                        if (hook) await hook();
                        return st.get(...a);
                    } });
                }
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
        // Discovery over a stand-in that runs a concurrent reporter's committed write right after discovery read a
        // page's mention rows and before it deletes the superseded ones (what PostgreSQL's delete then sees).
        let afterMentionRead = null;
        const discoveryDb = Object.assign(Object.create(t.db), {
            prepare(sql) {
                const st = t.db.prepare(sql);
                if (!/^SELECT term_id, url, revision FROM term_mentions/.test(sql)) return st;
                return Object.assign(Object.create(st), { all: async (...a) => {
                    const rows = await st.all(...a);
                    const hook = afterMentionRead; afterMentionRead = null;
                    if (hook) await hook();
                    return rows;
                } });
            },
            tx: (fn, opts) => t.db.tx(fn, opts),
        });
        const racingDiscovery = createDiscovery({ db: discoveryDb, terms, sites, extract: async () => [] });
        const urls = async (id = 'connect') => (await terms.backlinks(id, 200)).map((l) => l.url);

        // Born before: the keyless row cannot be checked against a withdrawal, so it is not served until reported again.
        assert.deepStrictEqual(await urls(), [], 'a row without a publication key is not served');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Old', title: 'Old, again', revision: '1' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.deepStrictEqual(await urls(), ['https://openvibe.wiki/Old'], 're-reporting the page sets its key');

        // Record, re-record (one row per term and page, canonical URL: tracking parameters and a trailing slash dropped).
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming', title: 'Streaming', revision: '1' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: 'https://openvibe.wiki/Streaming/?utm_source=x', title: 'Streaming, again', revision: '1' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        let links = await terms.backlinks('connect');
        const streaming = links.find((l) => l.url === 'https://openvibe.wiki/Streaming');
        assert.deepStrictEqual([streaming.site, streaming.title], ['wiki', 'Streaming, again']);
        assert.ok(streaming.seen_at);
        assert.strictEqual(links.filter((l) => l.url.startsWith('https://openvibe.wiki/Streaming')).length, 1, 'one row per term and page');
        assert.deepStrictEqual(await terms.recordMentions([
            { term_id: 'connect', url: 'https://openvibe.closed/x', revision: '1' },
            { term_id: 'connect', url: 'https://example.com/x', revision: '1' },
            { term_id: 'connect', url: 'http://openvibe.blog/insecure', revision: '1' },
        ]), { ok: true, recorded: 0, withdrawn: 0, stale: 0 }, 'only pages of listed open OpenVibe sites');

        // A page discovery never saw is deleted by its publisher: its backlink goes, and a late report is refused.
        const hidden = 'https://openvibe.blog/post/hidden';
        await terms.recordMentions([{ term_id: 'connect', url: hidden, title: 'A post its author hid', revision: '1' }]);
        assert.ok((await urls()).includes(hidden));
        const w = await discovery.discover({ service: 'blog', url: hidden, deleted: true });
        assert.strictEqual(w.withdrawn, true);
        assert.ok(!(await urls()).includes(hidden), 'the withdrawn page is no longer a backlink');
        assert.strictEqual(await t.db.prepare('SELECT 1 AS x FROM term_mentions WHERE url = ?').get(hidden), undefined, 'its stored title and URL are deleted');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: `${hidden}?utm_campaign=late`, title: 'A post its author hid', revision: '1' }]),
            { ok: true, recorded: 0, withdrawn: 1, stale: 0 }, 'a late report for the withdrawn page is refused');
        assert.ok(!(await urls()).includes(hidden), 'the late report republished nothing');
        // The publisher's next public revision publishes the page again, and so its backlinks.
        await discovery.discover({ service: 'blog', url: hidden, revision: 'r2', title: 'Back', text: 'Nothing new', published: true, visibility: 'public' });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: hidden, title: 'Back', revision: 'r2' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.ok((await urls()).includes(hidden));

        // A page discovery knows is unpublished at its revision: the same.
        const post = 'https://openvibe.blog/post/known';
        await discovery.discover({ service: 'blog', url: post, revision: '1', title: 'Known', text: 'Plain words', published: true, visibility: 'public' });
        await terms.recordMentions([{ term_id: 'connect', url: post, title: 'Known', revision: '1' }, { term_id: 'whip', url: post, title: 'Known', revision: '1' }]);
        assert.ok((await urls()).includes(post) && (await urls('whip')).includes(post));
        await discovery.discover({ service: 'blog', url: post, revision: '1', published: false });
        assert.ok(!(await urls()).includes(post) && !(await urls('whip')).includes(post), 'every term loses the unpublished page');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: post, revision: '1' }]), { ok: true, recorded: 0, withdrawn: 1, stale: 0 });

        // A row that reached the store while its page was being withdrawn is still never served.
        const raced = 'https://openvibe.blog/post/raced';
        await discovery.discover({ service: 'blog', url: raced, deleted: true });
        const { key } = require('../server/terms/discovery').locatePage(raced, sites);
        await t.db.prepare("INSERT INTO term_mentions (term_id, url, publication_key, site, title, revision) VALUES ('connect', ?, ?, 'blog', 'Raced', '1')").run(raced, key);
        assert.ok(!(await urls()).includes(raced), 'the read leaves out a withdrawn page');

        // Review of 97368052, point 2: withdrawn, republished with a redacted title, then a delayed report from the
        // withdrawn revision arrives. It is refused as stale, and the redacted title is the one served.
        const renamed = 'https://openvibe.blog/post/renamed';
        const titleOf = async (u) => ((await terms.backlinks('connect', 200)).find((l) => l.url === u) || {}).title;
        await discovery.discover({ service: 'blog', url: renamed, revision: '1', title: 'Jane Doe at home', text: 'Words', published: true, visibility: 'public' });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: renamed, title: 'Jane Doe at home', revision: '1' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        await discovery.discover({ service: 'blog', url: renamed, revision: '1', published: false });
        assert.strictEqual(await titleOf(renamed), undefined);
        await discovery.discover({ service: 'blog', url: renamed, revision: '2', title: 'A post', text: 'Words', published: true, visibility: 'public' });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: renamed, title: 'A post', revision: '2' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: `${renamed}?utm_source=late`, title: 'Jane Doe at home', revision: '1' }]),
            { ok: true, recorded: 0, withdrawn: 0, stale: 1 }, 'the delayed report from the withdrawn revision is refused');
        assert.strictEqual(await titleOf(renamed), 'A post', 'the redacted title stays');
        assert.strictEqual((await t.db.prepare('SELECT title FROM term_mentions WHERE url = ?').get(renamed)).title, 'A post', 'the old title is not stored');
        // The same revision, re-reported, still refreshes the row; a respelled revision ('02') is that revision.
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: renamed, title: 'A post, again', revision: '02' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.strictEqual(await titleOf(renamed), 'A post, again');
        // A report without a revision cannot be checked: nothing is recorded.
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: renamed, title: 'Jane Doe at home' }]), { ok: true, recorded: 0, withdrawn: 0, stale: 0 });
        assert.strictEqual(await titleOf(renamed), 'A post, again');

        // Republished without a withdrawal in between: the newer public revision removes the old revision's backlink.
        const edited = 'https://openvibe.blog/post/edited';
        await discovery.discover({ service: 'blog', url: edited, revision: '1', title: 'Jane Doe', text: 'Words', published: true, visibility: 'public' });
        await terms.recordMentions([{ term_id: 'connect', url: edited, title: 'Jane Doe', revision: '1' }]);
        await discovery.discover({ service: 'blog', url: edited, revision: '2', title: 'Someone', text: 'Words', published: true, visibility: 'public' });
        assert.strictEqual(await titleOf(edited), undefined, 'the superseded revision\'s title is gone');
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: edited, title: 'Jane Doe', revision: '1' }]), { ok: true, recorded: 0, withdrawn: 0, stale: 1 });
        assert.strictEqual(await titleOf(edited), undefined);

        // A page discovery never saw: two reports out of order keep the newer one; discovery's first sight of the
        // page at a newer revision removes the older backlink.
        const unseen = 'https://openvibe.wiki/Unseen';
        await terms.recordMentions([{ term_id: 'connect', url: unseen, title: 'Newer', revision: '5' }]);
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: unseen, title: 'Older', revision: '4' }]), { ok: true, recorded: 0, withdrawn: 0, stale: 1 });
        assert.strictEqual(await titleOf(unseen), 'Newer');
        await discovery.discover({ service: 'wiki', url: unseen, revision: '6', title: 'Unseen', text: 'Words', published: true, visibility: 'public' });
        assert.strictEqual(await titleOf(unseen), undefined, 'a backlink older than the first public head is removed');
        // And a row from an older revision that reached the store anyway is never served.
        const { key: unseenKey } = require('../server/terms/discovery').locatePage(unseen, sites);
        await t.db.prepare("INSERT INTO term_mentions (term_id, url, publication_key, site, title, revision) VALUES ('connect', ?, ?, 'wiki', 'Older', '5')").run(unseen, unseenKey);
        assert.strictEqual(await titleOf(unseen), undefined, 'the read leaves out a row older than the public head');

        // Review of ced69356, point 3: a page with a revision 1 backlink and no discovery head. A reporter updates the
        // row to revision 2 while discovery creates the first head at revision 2 from the revision 1 row it read; the
        // delete must not take the reporter's committed revision 2 row with it.
        const firstSight = 'https://openvibe.wiki/First-sight';
        await terms.recordMentions([{ term_id: 'connect', url: firstSight, title: 'Revision one', revision: '1' }]);
        afterMentionRead = () => t.db.prepare("UPDATE term_mentions SET title = 'Revision two', revision = '2' WHERE term_id = 'connect' AND url = ?").run(firstSight);
        await racingDiscovery.discover({ service: 'wiki', url: firstSight, revision: '2', title: 'First sight', text: 'Words', published: true, visibility: 'public' });
        assert.strictEqual(afterMentionRead, null, 'the concurrent report ran between the read and the delete');
        assert.strictEqual(await titleOf(firstSight), 'Revision two', 'the reporter\'s committed revision 2 backlink survives discovery\'s first head');
        // A revision 1 row that is still revision 1 at the delete goes, as before.
        const firstOld = 'https://openvibe.wiki/First-sight-old';
        await terms.recordMentions([{ term_id: 'connect', url: firstOld, title: 'Revision one', revision: '1' }]);
        await racingDiscovery.discover({ service: 'wiki', url: firstOld, revision: '2', title: 'First sight', text: 'Words', published: true, visibility: 'public' });
        assert.strictEqual(await t.db.prepare('SELECT 1 AS x FROM term_mentions WHERE url = ?').get(firstOld), undefined, 'the superseded row is still deleted');

        // The other order: the reporter's insert meets the revision 1 row, then discovery's first head at revision 2
        // deletes that row before the reporter locks it. The report is written anew, not counted on a missing row.
        const gone = 'https://openvibe.wiki/Gone-under';
        const { key: goneKey } = require('../server/terms/discovery').locatePage(gone, sites);
        const discoveryFirstSight = async (u, k) => {
            await t.db.prepare("INSERT INTO term_discovery_heads (publication_key, revision, content_hash, url) VALUES (?, '2', 'h', ?)").run(k, u);
            await t.db.prepare("DELETE FROM term_mentions WHERE term_id = 'connect' AND url = ? AND revision = '1'").run(u);
        };
        await terms.recordMentions([{ term_id: 'connect', url: gone, title: 'Revision one', revision: '1' }]);
        beforeRowLock = () => discoveryFirstSight(gone, goneKey);
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: gone, title: 'Revision two', revision: '2' }]), { ok: true, recorded: 1, withdrawn: 0, stale: 0 });
        assert.strictEqual(beforeRowLock, null, 'discovery ran between the reporter\'s insert and its lock');
        assert.strictEqual(await titleOf(gone), 'Revision two', 'a report counted as recorded is a served backlink');
        // And a revision 1 report caught the same way is refused against the head discovery just created.
        const goneOld = 'https://openvibe.wiki/Gone-under-old';
        const { key: goneOldKey } = require('../server/terms/discovery').locatePage(goneOld, sites);
        await terms.recordMentions([{ term_id: 'connect', url: goneOld, title: 'Revision one', revision: '1' }]);
        beforeRowLock = () => discoveryFirstSight(goneOld, goneOldKey);
        assert.deepStrictEqual(await terms.recordMentions([{ term_id: 'connect', url: goneOld, title: 'Revision one', revision: '1' }]), { ok: true, recorded: 0, withdrawn: 0, stale: 1 });
        assert.strictEqual(await t.db.prepare('SELECT 1 AS x FROM term_mentions WHERE url = ?').get(goneOld), undefined);

        // One batch, one transaction: a failure part way publishes nothing.
        inserts = 0; failInsertAt = 2;
        await assert.rejects(() => terms.recordMentions([
            { term_id: 'connect', url: 'https://openvibe.wiki/Batch-a', revision: '1' }, { term_id: 'connect', url: 'https://openvibe.wiki/Batch-b', revision: '1' },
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
        const pair = [{ term_id: 'connect', url: 'https://openvibe.wiki/Http-a', revision: '1' }, { term_id: 'connect', url: 'https://openvibe.wiki/Http-b', revision: '1' }];
        inserts = 0; failInsertAt = 2;
        assert.strictEqual((await report(pair)).status, 503);
        failInsertAt = 0;
        assert.ok(!(await urls()).some((u) => /Http-/.test(u)), 'a 503 left nothing public');
        let r = await report(pair);
        assert.strictEqual(r.status, 200, 'the failed batch did not use the quota');
        assert.deepStrictEqual(await r.json(), { ok: true, recorded: 2, withdrawn: 0, stale: 0 });
        assert.strictEqual((await report([{ term_id: 'connect', url: 'https://openvibe.wiki/Http-c', revision: '1' }])).status, 429);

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
