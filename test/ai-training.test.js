'use strict';
// "Use my public posts for AI training" (server/identity/ai-training.js; Contracts 0.494.0): the account switch is on
// until the person turns it off, accounts made before it are on at revision 0, each change queues
// network.ai_training.changed with the next revision in the same transaction (none when nothing changes, none when the
// write fails), a late "on" and a save for another account are refused, POST /internal/ai-training/check answers
// services holding network.ai_training.read (unknown on, deleted off, merged-away its survivor, a failed read 503), and
// the person's own /@name page, its Markdown copy and its JSON reads carry noai, noimageai and ai-train=no when it is off.
//   node test/ai-training.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { validate } = require('openvibe-contracts');
const { getDb } = require('../server/db/database');

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
await require('../server/identity/username-policy').initializeActivation(db);
await require('../server/identity/principals').ensureSchema(db);
await db.prepare("UPDATE oauth_clients SET client_secret = 'tools-secret' WHERE client_id = 'tools'").run();

const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0AAAA';
const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0BBBB';
const OLD = 'usr_01JAB2C3D4E5F6G7H8J9K0CCCC';   // merged into Bob
const GONE = 'usr_01JAB2C3D4E5F6G7H8J9K0DDDD';  // deleted
const ALIAS = 'usr_01JAB2C3D4E5F6G7H8J9K0EEEE'; // only a subject alias of Ann
const NOBODY = 'usr_01JAB2C3D4E5F6G7H8J9K0FFFF';
// Rows as the release before this one wrote them: no AI training columns named.
await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role, public_page_bio) VALUES
    (1, 'ann', 'Ann', 'x', ?, 'user', 'Hi'), (2, 'bob', 'Bob', 'x', ?, 'user', 'Hi')`).run(ANN, BOB);
await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, merged_into) VALUES (3, 'old', 'x', ?, 2)").run(OLD);
await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, deleted_at) VALUES (4, 'deleted-dddd', '!deleted', ?, '2026-12-01T00:00:00Z')").run(GONE);
await db.prepare("INSERT INTO users (id, username, password_hash, is_anon) VALUES (5, 'anon1234', 'x', 1)").run();
await db.prepare("INSERT INTO subject_aliases (alias_id, subject_id, merge_id, merged_at, merged_by) VALUES (?, ?, 'mrg_1', '2026-12-01', 'test')").run(ALIAS, ANN);

const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
const { signToken } = require('../server/auth/routes');
const requireAuth = require('../server/auth/session').makeRequireAuth(() => ({ db, publicKey: keys.publicKey, config }), signToken);
const aiTraining = require('../server/identity/ai-training');
const principals = require('../server/identity/principals');
const eventRelay = require('../server/developer/event-relay');
const profiles = require('../server/profile/public').createPublicProfiles({ db, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }), log: { warn() {} } });
const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
app.use('/oauth', require('../server/auth/oauth-routes'));
app.use('/api/v1/me/ai-training', aiTraining.userRouter(requireAuth));
app.post('/internal/ai-training/check', principals.guard('network.ai_training.read'), aiTraining.internalHandler(db));
// A database that cannot answer: the check must fail, never answer "on".
const broken = { prepare() { throw new Error('connection lost'); } };
app.post('/broken/check', aiTraining.internalHandler(broken));
app.use(aiTraining.profileSignals(db));
require('openvibe-shared/agent-layer').mount(app, { descriptor: require('../server/agent-descriptor'), render: async () => null });
app.get('/@:username', profiles.pageHandler);
app.use('/api/v1/profiles', profiles.api);
app.get('/api/v1/people/@:handle/page', profiles.pageApi);
// A page the agent layer makes a Markdown copy of (public, indexable): the copy of a person who is off must say so.
const copyable = express();
copyable.use(aiTraining.profileSignals(db));
require('openvibe-shared/agent-layer').mount(copyable, { descriptor: require('../server/agent-descriptor'), render: async () => null });
copyable.get('/@:username', (req, res) => res.set('Cache-Control', 'public, max-age=60').type('html')
    .send(`<!DOCTYPE html><html><head><title>${req.params.username}</title><meta name="robots" content="index, follow"></head><body><main><h1>${req.params.username}</h1><p>Public posts.</p></main></body></html>`));
const failing = express();
failing.use(aiTraining.profileSignals(broken));
failing.get('/@:username', (_req, res) => res.type('html').send('<p>page</p>'));
const servers = [app, copyable, failing].map((a) => http.createServer(a));

const outbox = async () => (await db.prepare('SELECT envelope FROM network_event_outbox ORDER BY id').all()).map((r) => r.envelope).filter((e) => e.event_type === 'network.ai_training.changed');
const row = async (id) => await db.prepare('SELECT ai_training_opt_out, ai_training_revision FROM users WHERE id = ?').get(id);

(async () => {
    for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const [base, copyBase, failBase] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
    const tok = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, config);
    const call = (method, p, { body, headers = {}, at = base } = {}) => fetch(at + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, headers: r.headers, text: await r.text() })).then((r) => { try { r.body = JSON.parse(r.text); } catch { r.body = null; } return r; });
    const as = async (id) => ({ authorization: `Bearer ${await tok(id)}` });
    const svc = async () => (await fetch(`${base}/oauth/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'tools', client_secret: 'tools-secret', audience: 'openvibe.network' }) }).then((r) => r.json())).access_token;

    // ── Born before this change: on, revision 0 ──
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'migrations', '0136_ai_training_opt_out.sql'), 'utf8'), /^-- phase: expand$/m);
    assert.deepStrictEqual(await row(1), { ai_training_opt_out: false, ai_training_revision: 0 });
    let r = await call('GET', '/api/v1/me/ai-training');
    assert.strictEqual(r.status, 401, 'signed in only');
    r = await call('GET', '/api/v1/me/ai-training', { headers: await as(5) });
    assert.strictEqual(r.status, 403, 'a guest has no switch');
    r = await call('GET', '/api/v1/me/ai-training', { headers: await as(1) });
    assert.deepStrictEqual([r.status, r.body], [200, { subject: ANN, use_for_training: true, revision: 0 }]);
    assert.ok(r.headers.get('cache-control').includes('no-store'));

    // ── Off: one event in the transaction, the next revision ──
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: 'no' } });
    assert.strictEqual(r.status, 400, 'only true or false');
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: false, expect_subject: BOB } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'ai_training.account_changed'], 'a save made for another account writes nothing');
    assert.deepStrictEqual([await row(1), (await outbox()).length], [{ ai_training_opt_out: false, ai_training_revision: 0 }, 0]);
    // The outbox write fails: the switch is not changed either.
    const realWriter = eventRelay.writerFor;
    eventRelay.writerFor = () => ({ enqueue: async () => { throw new Error('outbox down'); } });
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: false, expect_subject: ANN } });
    eventRelay.writerFor = realWriter;
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(await row(1), { ai_training_opt_out: false, ai_training_revision: 0 }, 'no change without its event');
    // Two at once: one change, one event.
    const both = await Promise.all([1, 2].map(async () => call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: false, expect_subject: ANN } })));
    assert.deepStrictEqual(both.map((x) => x.status), [200, 200]);
    assert.deepStrictEqual(both.map((x) => x.body.changed).sort(), [false, true]);
    assert.deepStrictEqual(both.map((x) => [x.body.use_for_training, x.body.revision]), [[false, 1], [false, 1]]);
    let events = await outbox();
    assert.strictEqual(events.length, 1);
    const env = events[0];
    assert.ok(validate('events.event-envelope@1', env).valid && validate('network.ai_training.changed@1', env.payload).valid);
    assert.deepStrictEqual([env.payload, env.subject, env.actor, env.visibility, env.source],
        [{ subject_id: ANN, revision: 1, use_for_training: false }, { type: 'user', id: ANN, revision: 1 }, { type: 'user', id: ANN }, 'internal', 'network']);

    // ── On again: only from the revision the page saw ──
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: true } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'ai_training.stale'], 'an "on" that names no revision');
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: true, if_revision: 0 } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'ai_training.stale'], 'a late "on" from before the change');
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: true, if_revision: 1, expect_subject: ANN } });
    assert.deepStrictEqual([r.status, r.body], [200, { changed: true, subject: ANN, use_for_training: true, revision: 2 }]);
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(1), body: { use_for_training: false } });
    assert.deepStrictEqual([r.body.changed, r.body.revision], [true, 3], 'off always goes');
    // A closed account changes nothing (a session from before the deletion included).
    r = await call('PUT', '/api/v1/me/ai-training', { headers: await as(4), body: { use_for_training: false } });
    assert.notStrictEqual(r.status, 200);
    events = await outbox();
    assert.deepStrictEqual(events.map((e) => [e.payload.revision, e.payload.use_for_training]), [[1, false], [2, true], [3, false]]);

    // ── POST /internal/ai-training/check ──
    r = await call('POST', '/internal/ai-training/check', { body: { subjects: [ANN] } });
    assert.ok([401, 403].includes(r.status), 'service token only');
    r = await call('POST', '/internal/ai-training/check', { body: { subjects: [ANN] }, headers: { authorization: `Bearer ${await svc()}` } });
    assert.strictEqual(r.status, 403, 'nobody holds the grant until it is given');
    await db.prepare("INSERT INTO principal_grants (client_id, capability, audience, namespaces, granted_by) VALUES ('tools', 'network.ai_training.read', 'openvibe.network', '[]', 'test')").run();
    const auth = { authorization: `Bearer ${await svc()}` };
    for (const bad of [{ subjects: [] }, { subjects: [ANN, ANN] }, { subjects: ['gst_01JAB2C3D4E5F6G7H8J9K0AAAA'] }, { subjects: Array.from({ length: 501 }, (_, i) => `usr_01JAB2C3D4E5F6G7H8J9K${String(i).padStart(5, '0')}`) }]) {
        r = await call('POST', '/internal/ai-training/check', { body: bad, headers: auth });
        assert.strictEqual(r.status, 400, JSON.stringify(bad).slice(0, 80));
    }
    await db.prepare('UPDATE users SET ai_training_opt_out = true, ai_training_revision = 4 WHERE id = 4').run();
    r = await call('POST', '/internal/ai-training/check', { body: { subjects: [ANN, BOB, OLD, GONE, ALIAS, NOBODY] }, headers: auth });
    assert.strictEqual(r.status, 200, r.text);
    assert.ok(validate('network.ai-training-check-result@1', r.body).valid);
    assert.ok(r.headers.get('cache-control').includes('no-store'));
    assert.deepStrictEqual(r.body.subjects, {
        [ANN]: { use_for_training: false, revision: 3 },
        [BOB]: { use_for_training: true, revision: 0 },
        [OLD]: { use_for_training: true, revision: 0 },    // merged away: Bob's
        [GONE]: { use_for_training: false, revision: 5 },  // deleted: off, above its last change
        [ALIAS]: { use_for_training: false, revision: 3 }, // an alias: Ann's
        [NOBODY]: { use_for_training: true, revision: 0 }, // unknown answers like never touched
    });
    r = await call('POST', '/broken/check', { body: { subjects: [ANN] } });
    assert.deepStrictEqual([r.status, r.body.subjects], [503, undefined], 'a failed read is never an answer');

    // ── The person's own page, its JSON read and its Markdown copy ──
    r = await call('GET', '/@ann');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('x-robots-tag'), 'noai, noimageai');
    assert.strictEqual(r.headers.get('content-signal'), 'search=yes, ai-input=yes, ai-train=no');
    assert.match(r.text, /<meta name="robots" content="noai, noimageai">/);
    r = await call('GET', '/@bob');
    assert.deepStrictEqual([r.status, r.headers.get('x-robots-tag'), r.headers.get('content-signal')], [200, null, null], 'on: the page is as before');
    assert.doesNotMatch(r.text, /noai/);
    r = await call('GET', '/api/v1/profiles/ann');
    assert.deepStrictEqual([r.status, r.headers.get('x-robots-tag')], [200, 'noai, noimageai']);
    r = await call('GET', '/api/v1/profiles/bob');
    assert.strictEqual(r.headers.get('x-robots-tag'), null);
    r = await call('GET', '/api/v1/people/@ann/page');
    assert.deepStrictEqual([r.status, r.headers.get('x-robots-tag')], [200, 'noai, noimageai']);

    r = await call('GET', '/@bob.md', { at: copyBase });
    assert.strictEqual(r.status, 200, r.text);
    assert.match(r.text, /^signal: search=yes, ai-input=yes, ai-train=yes$/m);
    assert.strictEqual(r.headers.get('content-signal'), 'search=yes, ai-input=yes, ai-train=yes');
    r = await call('GET', '/@ann.md', { at: copyBase });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/markdown/);
    assert.strictEqual(r.headers.get('content-signal'), 'search=yes, ai-input=yes, ai-train=no');
    assert.strictEqual(r.headers.get('x-robots-tag'), 'noai, noimageai');
    assert.match(r.text, /^signal: search=yes, ai-input=yes, ai-train=no$/m);
    assert.doesNotMatch(r.text, /ai-train=yes/);
    // A copy kept while the switch was on is not confirmed as current (no 304 for its tag).
    await db.prepare('UPDATE users SET ai_training_opt_out = false WHERE id = 1').run();
    const annOn = await call('GET', '/@ann.md', { at: copyBase });
    assert.match(annOn.text, /ai-train=yes/);
    await db.prepare('UPDATE users SET ai_training_opt_out = true WHERE id = 1').run();
    r = await call('GET', '/@ann.md', { at: copyBase, headers: { 'if-none-match': annOn.headers.get('etag') } });
    assert.strictEqual(r.status, 200, 'the copy made while on is not "not modified"');
    assert.match(r.text, /ai-train=no/);
    r = await call('GET', '/@ann', { at: copyBase, headers: { accept: 'text/markdown' } });
    assert.match(r.text, /^signal: search=yes, ai-input=yes, ai-train=no$/m, 'a copy asked for by Accept');
    // The switch cannot be read: the page says no training.
    r = await call('GET', '/@bob', { at: failBase });
    assert.deepStrictEqual([r.status, r.headers.get('x-robots-tag'), r.headers.get('content-signal')], [200, 'noai, noimageai', 'search=yes, ai-input=yes, ai-train=no']);

    // ── A deletion is "off" for the account, queued with it (network.ai_training.changed@1) ──
    // Lee never touched the switch (on, revision 0) and has an account folded into it at revision 2: a site that only
    // knew "on" hears "off" for both ids, above every revision they had, before network.account.deleted.
    const accounts = require('../server/identity/account-data');
    const LEE = 'usr_01JAB2C3D4E5F6G7H8J9K0GGGG';
    const LEE_OLD = 'usr_01JAB2C3D4E5F6G7H8J9K0HHHH';
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id) VALUES (8, 'lee', 'x', ?)").run(LEE);
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id, merged_into, ai_training_opt_out, ai_training_revision) VALUES (9, 'leeold', 'x', ?, 8, true, 2)").run(LEE_OLD);
    const lee = await db.prepare('SELECT * FROM users WHERE id = 8').get();
    const scheduled = await accounts.scheduleDeletion(db, lee, { auth_time: Math.floor(Date.now() / 1000) }, 'lee');
    const work = await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(scheduled.body.deletion_id);
    const mark = (await db.prepare('SELECT coalesce(max(id), 0) AS n FROM network_event_outbox').get()).n;
    assert.ok(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), 'erased');
    const afterDeletion = (await db.prepare('SELECT envelope FROM network_event_outbox WHERE id > ? ORDER BY id').all(mark)).map((x) => x.envelope)
        .filter((e) => ['network.ai_training.changed', 'network.account.deleted'].includes(e.event_type));
    assert.deepStrictEqual(afterDeletion.map((e) => [e.event_type, e.payload.subject_id || e.payload.subject, e.payload.revision, e.payload.use_for_training]), [
        ['network.ai_training.changed', LEE, 3, false],
        ['network.ai_training.changed', LEE_OLD, 3, false],
        ['network.account.deleted', LEE, undefined, undefined],
    ]);
    assert.ok(afterDeletion.slice(0, 2).every((e) => validate('network.ai_training.changed@1', e.payload).valid));
    r = await call('POST', '/internal/ai-training/check', { body: { subjects: [LEE, LEE_OLD] }, headers: auth });
    assert.deepStrictEqual(r.body.subjects, { [LEE]: { use_for_training: false, revision: 4 }, [LEE_OLD]: { use_for_training: false, revision: 4 } }, 'the check stays above the event');
    assert.strictEqual(await accounts.erase(db, work, { now: Date.parse(work.delete_after) }), null, 'a second run changes nothing');
    assert.strictEqual((await db.prepare("SELECT count(*)::int AS n FROM network_event_outbox WHERE id > ? AND envelope->>'event_type' = 'network.ai_training.changed'").get(mark)).n, 2);

    // ── The export and the account page ──
    const part = await require('../server/identity/account-data').networkPart(db, 1);
    const account = part.files.find((f) => f.name === 'account.json').content;
    assert.deepStrictEqual([account.ai_training_opt_out, Number(account.ai_training_revision)], [true, 3]);
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
    assert.match(html, /<input type="checkbox" role="switch" class="ovk-switch" id="ai-training-use" [^>]*>\s*<span class="ovk-set-text">Use my public posts for AI training/);
    assert.match(html, /id="ai-training-note">[^<]+<a href="\/terms">Read the terms<\/a><\/small>/);
    // Its script loads with Account › Privacy (my/core.js MY_PART_SCRIPTS), and reads as it loads.
    assert.ok(!html.includes('src="/js/my/ai-training.js"') && fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'core.js'), 'utf8').includes("data: { has: 'loadAiTraining', src: ['/js/my/ai-training.js'] }"));
    const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'ai-training.js'), 'utf8');
    assert.ok(script.includes("'/api/v1/me/ai-training'") && script.includes('expect_subject') && script.includes('if_revision'));
    const index = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.ok(index.indexOf("profileSignals(db)") > 0 && index.indexOf("profileSignals(db)") < index.indexOf("require('openvibe-shared/agent-layer').mount(app"), 'mounted before the agent layer');
    assert.ok(index.includes("app.post('/internal/ai-training/check', require('./identity/principals').guard('network.ai_training.read')"));
    // The sites that show people's public pages may read it (media-hub is OpenVibe.Pics and OpenVibe.Video), for Network's audience only; nobody else.
    const { DEFAULT_GRANTS } = require('../server/identity/principals');
    assert.deepStrictEqual(DEFAULT_GRANTS.filter((g) => g[1] === 'network.ai_training.read').map((g) => [g[0], g[2], g[3]]).sort(),
        ['blog', 'chat', 'community', 'live', 'media', 'media-hub'].map((c) => [c, 'openvibe.network', []]));

    for (const s of servers) s.close();
    console.log('ai-training: all checks passed');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
})().catch((e) => { console.error(e); process.exit(1); });
