'use strict';
// /@name passes the person's use_for_training to Shared as `train` (openvibe-shared 4.505.0: seo.mayTrain, seo.noAi,
// agent-layer noTraining and NO_TRAIN_SIGNAL). A page open to search whose person said yes says index, follow, so the
// agent layer makes its Markdown copy (/@name.md, or Accept: text/markdown), which says ai-train=yes. Said no, or a
// switch that cannot be read: the page says noai, noimageai and ai-train=no, and no copy is made. Checked through the real
// page handler, mounted as server/index.js mounts it, with the switch changed between visits, two copies asked at once,
// a failed read, and a bot-scoped X-Robots-Tag that must stay scoped.
//   node test/profile-markdown-train.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
await globalThis.__ovNetworkDdl('INSERT INTO username_legacy_coverage VALUES (true)');
await require('../server/identity/username-policy').initializeActivation(db);

// Rows as the release before the switch wrote them: no AI training columns named (on, revision 0).
await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, subject_id, role, public_page_bio, profile_public) VALUES
    (1, 'ann', 'Ann', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0AAAA', 'user', 'Hi', 1),
    (2, 'bob', 'Bob', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0BBBB', 'user', 'Hi', 1),
    (3, 'cat', 'Cat', 'x', 'usr_01JAB2C3D4E5F6G7H8J9K0CCCC', 'user', 'Hi', 0)`).run();
await db.prepare('UPDATE users SET ai_training_opt_out = true WHERE id = 1').run();

const aiTraining = require('../server/identity/ai-training');
const NO = 'search=yes, ai-input=yes, ai-train=no';
const YES = 'search=yes, ai-input=yes, ai-train=yes';
const inventory = async () => ({ ok: false, status: 503, json: async () => ({}) });
// As server/index.js: the signals, then the agent layer, then the page.
const site = (store) => {
    const profiles = require('../server/profile/public').createPublicProfiles({ db: store, fetchImpl: inventory, log: { warn() {} } });
    const app = express();
    app.use(aiTraining.profileSignals(store));
    require('openvibe-shared/agent-layer').mount(app, { descriptor: require('../server/agent-descriptor'), render: async () => null });
    app.get('/@:username', profiles.pageHandler);
    return app;
};
// A database whose AI training read fails; every other read works.
const failing = new Proxy(db, { get: (t, k) => (k === 'prepare'
    ? (sql) => { if (/ai_training_opt_out/.test(sql)) throw new Error('connection lost'); return t.prepare(sql); }
    : (typeof t[k] === 'function' ? t[k].bind(t) : t[k])) });
// A route that sets a bot-scoped X-Robots-Tag after the no-training signals.
const scoped = express();
scoped.use((req, res, next) => { aiTraining.sendNoTraining(req, res); next(); });
scoped.get('/x', (_req, res) => res.set('X-Robots-Tag', 'googlebot: noindex').send('ok'));

const servers = [site(db), site(failing), scoped].map((a) => http.createServer(a));
for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));
const [base, failBase, scopedBase] = servers.map((s) => `http://127.0.0.1:${s.address().port}`);
const get = (p, { at = base, headers = {} } = {}) => fetch(at + p, { headers }).then(async (r) => ({ status: r.status, headers: r.headers, text: await r.text() }));
const robotsMeta = (html) => (html.match(/<meta name="robots" content="([^"]*)">/) || [])[1];
const signal = (md) => (md.match(/^signal: (.*)$/m) || [])[1];

try {
    // ── Said yes (never touched): the page says index, follow, and its Markdown copy exists and says yes ──
    let r = await get('/@bob');
    assert.deepStrictEqual([r.status, robotsMeta(r.text), r.headers.get('x-robots-tag'), r.headers.get('content-signal')], [200, 'index, follow', null, null]);
    const bobMd = await get('/@bob.md');
    assert.strictEqual(bobMd.status, 200, bobMd.text);
    assert.match(bobMd.headers.get('content-type'), /^text\/markdown/);
    assert.deepStrictEqual([signal(bobMd.text), bobMd.headers.get('content-signal'), bobMd.headers.get('x-robots-tag')], [YES, YES, null]);
    assert.match(bobMd.text, /^canonical: "https:\/\/openvibe\.network\/@bob"$/m);
    assert.match(bobMd.text, /\n# Bob\n/);
    r = await get('/@bob', { headers: { accept: 'text/markdown' } });
    assert.deepStrictEqual([r.status, signal(r.text)], [200, YES], 'a copy asked for by Accept');

    // ── Said no: noai on the page and its headers, and no copy ──
    r = await get('/@ann');
    assert.deepStrictEqual([r.status, robotsMeta(r.text), r.headers.get('x-robots-tag'), r.headers.get('content-signal')], [200, 'noai, noimageai', 'noai, noimageai', NO]);
    r = await get('/@ann.md');
    assert.strictEqual(r.status, 404, 'no copy of a person who said no');
    assert.doesNotMatch(r.text, /ai-train=yes|AI training/);
    r = await get('/@ann', { headers: { accept: 'text/markdown' } });
    assert.deepStrictEqual([r.status, r.headers.get('content-type').split(';')[0], robotsMeta(r.text)], [200, 'text/html', 'noai, noimageai'], 'by Accept: the page itself');

    // ── A private profile: noindex and no copy, as before ──
    r = await get('/@cat');
    assert.strictEqual(robotsMeta(r.text), 'noindex');
    assert.strictEqual((await get('/@cat.md')).status, 404);

    // ── Two copies asked at once each carry their own person's answer ──
    const both = await Promise.all([get('/@bob.md'), get('/@ann.md'), get('/@bob.md'), get('/@ann.md')]);
    assert.deepStrictEqual(both.map((x) => [x.status, signal(x.text) || null]), [[200, YES], [404, null], [200, YES], [404, null]]);

    // ── Changed between visits: Bob turns it off; the copy he had is not "not modified", it is gone ──
    await db.prepare('UPDATE users SET ai_training_opt_out = true WHERE id = 2').run();
    r = await get('/@bob.md', { headers: { 'if-none-match': bobMd.headers.get('etag') } });
    assert.strictEqual(r.status, 404, 'not a 304 for the copy made while he said yes');
    r = await get('/@bob');
    assert.deepStrictEqual([robotsMeta(r.text), r.headers.get('content-signal')], ['noai, noimageai', NO]);
    await db.prepare('UPDATE users SET ai_training_opt_out = false WHERE id = 2').run();
    assert.strictEqual(signal((await get('/@bob.md')).text), YES, 'on again: the copy comes back');

    // ── A switch that cannot be read is no, never yes ──
    assert.strictEqual(await aiTraining.trainFor(failing, 2), null);
    assert.strictEqual(await aiTraining.trainFor(db, 2), true);
    assert.strictEqual(await aiTraining.trainFor(db, 999), null, 'no such account');
    r = await get('/@bob', { at: failBase });
    assert.deepStrictEqual([r.status, robotsMeta(r.text), r.headers.get('x-robots-tag'), r.headers.get('content-signal')], [200, 'noai, noimageai', 'noai, noimageai', NO]);
    assert.strictEqual((await get('/@bob.md', { at: failBase })).status, 404);

    // ── A bot-scoped X-Robots-Tag stays scoped: noai, noimageai is a value of its own (Shared's noTraining) ──
    const raw = await new Promise((resolve, reject) => http.get(`${scopedBase}/x`, (res) => { res.resume(); resolve(res.rawHeaders); }).on('error', reject));
    const robots = raw.flatMap((v, i) => (i % 2 === 0 && /^x-robots-tag$/i.test(v) ? [raw[i + 1]] : []));
    assert.deepStrictEqual(robots, ['googlebot: noindex', 'noai, noimageai']);

    console.log('profile Markdown copy and train: ok');
} finally {
    for (const s of servers) s.close();
}
process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
