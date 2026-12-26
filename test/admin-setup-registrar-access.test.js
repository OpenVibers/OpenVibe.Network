'use strict';
// Setup: registrar access is one prerequisite row (plan new 381; owner-audit-1208: "registry/API provisioning differs
// between sandbox and production, and funding or identity eligibility differs from usable capability"). A test
// (sandbox) key, an account without money and one the registrar has not allowed are told apart, and none of them is
// ever counted as working: only a real, funded, allowed account whose keys are connected (and passed their test) is,
// and only for the keys the owner answered about. Domains down means no claim and no save, and rows kept from an
// earlier Domains answer claim nothing either. The answers live in network.setup_registrar, so network.setup stays what
// the previous release validates (its schema refuses any other member).
//   node test/admin-setup-registrar-access.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');
const { keyRow, registrarRow, settleAlternatives, settleDependents, checklist, applyProblems, REGISTRAR_SCHEMA, REGISTRAR_NAMESPACE, TASKS_SCHEMA, NAMESPACE } = require('../server/admin/setup');

const out = (...a) => process.stdout.write(a.join(' ') + '\n');
const fp = (v) => crypto.createHash('sha256').update(`fake|${v}`).digest('hex');
const NS = 'domains.registrars';
// The shape OpenVibe.Domains publishes (server/registrars.js): one x-required-for per registrar, its keys together.
const reg = (title, feature, secret = true, test = true) => ({ type: 'string', title, 'x-group': 'Domains', 'x-required-for': feature, 'x-owner-input': { group: 'domains', unlocks: 'x', test }, ...(secret ? { writeOnly: true } : {}) });
const props = (test = true) => ({
    cloudflare_api_token: reg('Cloudflare API token', 'Cloudflare domains', true, test),
    namecheap_api_user: reg('Namecheap API user', 'Namecheap domains', true, test),
    namecheap_api_key: reg('Namecheap API key', 'Namecheap domains', true, test),
    namecheap_client_ip: reg('Namecheap allowed address', 'Namecheap domains', false, test),
});
const nsOf = (keys, test = true) => ({
    namespace: NS, values: keys ? { namecheap_api_user: { redacted: true, fingerprint: fp(keys.user) }, namecheap_api_key: { redacted: true, fingerprint: fp(keys.key) }, namecheap_client_ip: '203.0.113.7' } : {},
    classification: { cloudflare_api_token: 'secret', namecheap_api_user: 'secret', namecheap_api_key: 'secret', namecheap_client_ip: 'internal' },
    schema: { properties: props(test) },
});
// A passed test of each Namecheap key, of the values nsOf(keys) saves (tried: the digest the proxy records)
const { triedDigest } = require('../server/admin/ai-config-proxy');
const passed = (keys = { user: 'nc-user-a', key: 'nc-key-a' }) => { const n = nsOf(keys); return new Map(['namecheap_api_user', 'namecheap_api_key', 'namecheap_client_ip'].map((k) => [`domains|${NS}|${k}`, { passed: true, outcome: 'passed', message: 'ok', at: '2026-12-24T00:00:00Z', tried: triedDigest('domains', NS, k, n.values[k], null) }])); };
const build = (n, tests, record) => {
    const rows = settleDependents(settleAlternatives(Object.entries(n.schema.properties).map(([k, p]) => keyRow('domains', n, k, p, tests))));
    const p = registrarRow(rows, record);
    if (p) rows.push(p);
    return { rows, p, list: checklist(rows) };
};

// The answers sit in a namespace of their own, never in network.setup (not a to-do, and not a member the previous
// release's schema refuses), and read clearly.
assert.ok(REGISTRAR_SCHEMA.properties.registrar_access && !TASKS_SCHEMA.properties.registrar_access);
assert.deepStrictEqual([REGISTRAR_NAMESPACE, NAMESPACE], ['network.setup_registrar', 'network.setup']);
assert.deepStrictEqual(require('openvibe-shared/config').lintSchema(REGISTRAR_SCHEMA), []);

// ── Nothing saved yet: the registrar row is the one action; access waits on it ──
let b = build(nsOf(null), new Map(), null);
assert.strictEqual(b.p.state, 'needed');
assert.deepStrictEqual(b.p.after, { id: `domains/${NS}/cloudflare_api_token`, title: 'Cloudflare API token', why: 'first' });
assert.strictEqual(b.list.counts.actions, 1, 'one registrar to pick, not one more row to answer');
assert.strictEqual(b.p.basis, null, 'nothing to answer yet');
assert.strictEqual(b.p.capacity, false);
assert.ok(!('digest' in JSON.parse(JSON.stringify(b.rows[0]))), 'the value digest is never sent to the page');

// ── A registrar's keys saved and passed: access is the one action, three questions unanswered ──
const keysA = { user: 'nc-user-a', key: 'nc-key-a' };
b = build(nsOf(keysA), passed(), null);
assert.strictEqual(b.p.registrar, 'Namecheap domains');
assert.strictEqual(b.p.after, undefined);
assert.match(b.p.basis, /^[0-9a-f]{16}$/);
assert.deepStrictEqual(b.p.checks, { key: 'unknown', funded: 'unknown', eligible: 'unknown' });
assert.deepStrictEqual([b.p.state, b.p.capacity], ['needed', false]);
assert.strictEqual(b.list.counts.actions, 1, 'Cloudflare is optional now; access is the one thing left');
const basisA = b.p.basis;
const rec = (key, funded, eligible, extra = {}) => ({ registrar: 'Namecheap domains', basis: basisA, key, funded, eligible, at: '2026-12-24T10:00:00Z', by: 'owner', ...extra });

// ── A test (sandbox) key is never capacity, even with money and a yes ──
b = build(nsOf(keysA), passed(), rec('sandbox', 'yes', 'yes'));
assert.deepStrictEqual([b.p.state, b.p.capacity, b.p.checks.key], ['needed', false, 'sandbox']);
assert.strictEqual(b.list.counts.connected, b.rows.filter((r) => r.state === 'connected').length);
assert.ok(!b.list.rows.some((r) => r.kind === 'prerequisite' && r.state === 'connected'));
// funding and eligibility are their own answers
b = build(nsOf(keysA), passed(), rec('real', 'no', 'yes'));
assert.deepStrictEqual([b.p.state, b.p.checks.funded], ['needed', 'no']);
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'no'));
assert.deepStrictEqual([b.p.state, b.p.checks.eligible], ['needed', 'no']);
// all three yes: Ready, and the only capacity
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'yes'));
assert.deepStrictEqual([b.p.state, b.p.capacity, b.p.answered], ['connected', true, { at: '2026-12-24', by: 'owner' }]);
assert.strictEqual(b.list.counts.actions, 0);
// a real key never tested: not known to work, not capacity
b = build(nsOf(keysA), new Map(), rec('real', 'yes', 'yes'));
assert.deepStrictEqual([b.p.untested, b.p.capacity, b.p.state], [true, false, 'needed']);
// plan 332: those keys are Not tested, yet the access row still takes the answers (no wait on them) and asks for the test
assert.deepStrictEqual(b.rows.filter((r) => r.kind === 'key' && r.required_for === 'Namecheap domains').map((r) => r.state), ['untested', 'untested', 'untested']);
assert.deepStrictEqual([b.p.after, b.p.basis, b.p.registrar], [undefined, basisA, 'Namecheap domains'], 'saved untested keys pick the registrar, not a wait');
assert.deepStrictEqual([b.list.counts.untested, b.list.counts.actions], [3, 1]);

// ── Answers for other keys or another registrar no longer count (changed after, or an older record) ──
b = build(nsOf({ user: 'nc-user-a', key: 'nc-key-B' }), passed(), rec('real', 'yes', 'yes'));
assert.deepStrictEqual([b.p.old_answers, b.p.capacity, b.p.checks.key], [true, false, 'unknown'], 'a replaced key needs new answers');
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'yes', { registrar: 'Porkbun domains' }));
assert.deepStrictEqual([b.p.old_answers, b.p.capacity], [true, false]);
b = build(nsOf(keysA), passed(), { registrar: 'Namecheap domains', basis: basisA });   // no answers at all
assert.deepStrictEqual([b.p.checks, b.p.capacity], [{ key: 'unknown', funded: 'unknown', eligible: 'unknown' }, false]);

// ── A failing key is an error it waits on, never an owner action ──
const failing = passed();
// a failure counts only for the value it tried (plan 332): this one is of the key saved now
failing.set(`domains|${NS}|namecheap_api_key`, { passed: false, outcome: 'failed', message: 'Namecheap: API access not enabled', at: '2026-12-24T00:00:00Z', tried: triedDigest('domains', NS, 'namecheap_api_key', nsOf(keysA).values.namecheap_api_key, null) });
b = build(nsOf(keysA), failing, rec('real', 'yes', 'yes'));
assert.deepStrictEqual([b.p.after && b.p.after.id, b.p.capacity], [`domains/${NS}/namecheap_api_key`, false]);
assert.deepStrictEqual([b.list.counts.actions, b.list.counts.not_working], [0, 1]);
// Domains did not answer: no row, nothing claimed
assert.strictEqual(registrarRow([], rec('real', 'yes', 'yes')), null);
// Rows kept from an earlier Domains answer (?kept=1, kept_at) are old: they claim no registrar and no capacity
{
    const kept = settleDependents(settleAlternatives(Object.entries(nsOf(keysA).schema.properties).map(([k, p]) => Object.assign(keyRow('domains', nsOf(keysA), k, p, passed()), { kept_at: '2026-12-24T09:00:00.000Z' }))));
    assert.strictEqual(registrarRow(kept, rec('real', 'yes', 'yes')), null, 'kept rows are not what Domains holds now');
}

// ── A provider note fits it like any Needed row: the registrar still deciding is not the owner's action ──
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'no'));
applyProblems(b.rows, new Map([[b.p.id, { kind: 'waiting_iam', note: null, noted_at: '2026-12-24T10:00:00Z' }]]), Date.parse('2026-12-25T10:00:00Z'));
assert.deepStrictEqual([b.p.state, b.p.capacity, b.p.problem.kind, checklist(b.rows).counts.actions], ['provider', false, 'waiting_iam', 0]);
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'yes'));
applyProblems(b.rows, null);
assert.deepStrictEqual([b.p.state, b.p.problem], ['connected', undefined], 'Ready takes no note');
b = build(nsOf(keysA), passed(), rec('sandbox', 'yes', 'yes'));
applyProblems(b.rows, null);
assert.deepStrictEqual([b.p.problem, checklist(b.rows).counts.actions, checklist(b.rows).counts.unknown], [{ unknown: true }, 0, 1], 'notes unread: not known, never an action');

// ── The page says which answer is missing and never says a test key works ──
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', f), 'utf8');
const ctx = { esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'), timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' } };
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupStateLine, setupRowHtml };', ctx);
const S = ctx.__s;
const line = (record, tests = passed()) => S.setupStateLine(build(nsOf(keysA), tests, record).p);
assert.match(line(rec('sandbox', 'yes', 'yes')), /^A test key runs no real domain: make a real key at Namecheap/);
assert.match(line(rec('sandbox', 'yes', 'yes')), /Not counted as working until all three are yes\. Key: test \(sandbox\) key/);
assert.match(line(null), /^Say if the Namecheap key is a real one or a test \(sandbox\) key\./);
assert.match(line(rec('real', 'no', 'yes')), /^Add the money Namecheap asks for/);
assert.match(line(rec('real', 'yes', 'no')), /^Ask Namecheap to allow API access for real domains/);
assert.match(line(rec('real', 'yes', 'yes')), /^Namecheap can run real domains\./);
assert.match(line(rec('real', 'yes', 'yes'), new Map()), /^Test the Namecheap key above first/);
assert.match(S.setupRowHtml(build(nsOf(keysA), passed(), rec('real', 'yes', 'yes')).p), /setup-state is-ok">Ready</);
assert.match(S.setupRowHtml(build(nsOf(keysA), passed(), rec('sandbox', 'yes', 'yes')).p), /setup-state is-bad">Needed</);
assert.match(S.setupStateLine(build(nsOf(null), new Map(), null).p), /^Waits on "Cloudflare API token" above/);

// ── The route, against a fake Domains: answers bound to the keys saved now ──
(async () => {
    const { buildWorld } = require('./security-world');
    const dom = { seen: [], keys: { user: 'nc-user-a', key: 'nc-key-a' }, down: false, testable: false, readDown: false, hold: null, arrived: null };
    const summary = () => ({
        service: 'domains', namespace: NS, revision: 2, sealed: true, pins: [], active: null, last_known_good: null, kek: 'k1',
        ...nsOf(dom.keys, dom.testable),
        secrets: Object.fromEntries([['namecheap_api_user', dom.keys.user], ['namecheap_api_key', dom.keys.key]].map(([k, v]) => [k, { redacted: true, fingerprint: fp(v), hint: v.slice(-4), set_at: '2026-12-24T09:00:00Z', set_by: null, bound_to: null }])),
    });
    const srv = http.createServer(async (req, res) => {
        dom.seen.push(req.url);
        const at = req.url.split('?')[0];
        // what Domains holds when the call arrives; a held call answers that later (a slow Domains)
        const now = { namespaces: [summary()] };
        const hold = dom.hold;
        if (at === '/internal/config' && dom.arrived) { const a = dom.arrived; dom.arrived = null; a(); }
        if (at === '/internal/config' && hold) await hold;
        // the Test button: Domains tries the saved key and says it works; reading the one namespace fails while readDown
        const test = req.method === 'POST' && at.startsWith(`/internal/config/${NS}/test/`) && !dom.down;
        const one = req.method === 'GET' && at === `/internal/config/${NS}` && !dom.down && !dom.readDown;
        const ok = (at === '/internal/config' && !dom.down) || test || one;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify(!ok ? { code: 'down', error: 'down' } : test ? { ok: true, message: 'Namecheap answered' } : one ? now.namespaces[0] : now));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const none = 'http://127.0.0.1:9';
    const env = { OV_DOMAINS_INTERNAL_URL: `http://127.0.0.1:${srv.address().port}` };
    for (const s of ['AI', 'BILLING', 'SERVICES', 'WATCH', 'BENCH', 'REPORT', 'HOST', 'CODES', 'ACTOR', 'CHAT', 'CONNECT', 'DEALS', 'WORK', 'SOURCES', 'DESIGN', 'MEDIA', 'RUN', 'MAIL']) env[`OV_${s}_INTERNAL_URL`] = none;
    let w = null;
    try {
        w = await buildWorld({ label: 'registrar-access', env });
        const o = w.users.owner;
        const tok = jwt.sign({ sub: o.id, id: o.id, username: o.username, subject_id: o.subject, role: o.role, auth_time: Math.floor(Date.now() / 1000) }, w.keys.privateKey, { algorithm: 'RS256', issuer: w.issuer, expiresIn: '1h' });
        const call = (m, p, body) => w.call({ authorization: `Bearer ${tok}`, cookie: `ov_token=${tok}` }, m, p, body);
        const access = async () => (await call('GET', '/api/admin/setup')).body.rows.find((r) => r.kind === 'prerequisite');
        let p = await access();
        assert.deepStrictEqual([p.registrar, p.state, p.capacity], ['Namecheap domains', 'needed', false]);
        const answer = (extra) => call('POST', '/api/admin/setup/registrar', { registrar: p.registrar, basis: p.basis, key: 'real', funded: 'yes', eligible: 'yes', ...extra });

        let r = await w.call('staff', 'POST', '/api/admin/setup/registrar', { registrar: p.registrar, basis: p.basis, key: 'real', funded: 'yes', eligible: 'yes' });
        assert.strictEqual(r.status, 403, 'a plain admin cannot answer');
        assert.strictEqual((await answer({ key: 'production' })).status, 400, 'only the answers the page offers');
        assert.strictEqual((await call('POST', '/api/admin/setup/tasks/registrar_access', { done: true })).status, 404, 'not a to-do to mark done');

        r = await answer({ key: 'sandbox' });
        assert.strictEqual(r.status, 200, r.text);
        p = await access();
        assert.deepStrictEqual([p.state, p.capacity, p.checks.key], ['needed', false, 'sandbox'], 'a saved sandbox answer is not capacity');
        r = await answer();
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.row.state, 'connected');
        p = await access();
        assert.deepStrictEqual([p.state, p.capacity], ['connected', true]);
        // a double click: both land, the same answers, nothing else changes
        const both = await Promise.all([answer(), answer()]);
        assert.deepStrictEqual(both.map((x) => [x.status, x.body.row && x.body.row.state]), [[200, 'connected'], [200, 'connected']]);
        assert.strictEqual((await access()).capacity, true);

        // network.setup holds no answer: the previous release (TASKS_SCHEMA, additionalProperties: false, the whole
        // namespace checked on every write) still marks a to-do done and undoes it after answers are saved here
        {
            const tasks = await w.db.prepare("SELECT values_json FROM config_snapshots WHERE namespace = 'network.setup' AND state = 'active'").get();
            assert.ok(!tasks || !('registrar_access' in JSON.parse(tasks.values_json)), 'no answer in network.setup');
            const kept = await w.db.prepare("SELECT values_json FROM config_snapshots WHERE namespace = 'network.setup_registrar' AND state = 'active'").get();
            assert.deepStrictEqual(Object.keys(JSON.parse(kept.values_json)), ['registrar_access'], 'the answers are in their own namespace');
            const quiet = { info() {}, warn() {}, error() {} };
            const old = await require('openvibe-shared/config').createConfigStore({ db: w.db, service: 'network', namespace: 'network.setup', schema: JSON.parse(JSON.stringify(TASKS_SCHEMA)), log: quiet });
            await old.apply({ dnssec_records: { done_at: new Date().toISOString(), done_by: o.username } }, { merge: true, actor: o.subject, reason: 'previous release' });
            await old.apply({}, { merge: true, unset: ['dnssec_records'], actor: o.subject, reason: 'previous release' });
            await (await require('../server/admin/setup').tasksStore(w.db)).reload();
            r = await call('POST', '/api/admin/setup/tasks/dnssec_records', { done: true });
            assert.strictEqual(r.status, 200, r.text);
            r = await call('POST', '/api/admin/setup/tasks/dnssec_records', { done: false });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual((await access()).capacity, true, 'the answers still count');
        }

        // the keys change while the page waits: the old page's answer is refused, and the old answers stop counting
        dom.keys = { user: 'nc-user-a', key: 'nc-key-B' };
        r = await answer();
        assert.deepStrictEqual([r.status, r.body.code], [409, 'setup.registrar_changed']);
        p = await access();
        assert.deepStrictEqual([p.old_answers, p.capacity, p.state], [true, false, 'needed']);

        // A late save: its Domains read was slow and saw the keys of then; meanwhile the keys changed and the owner
        // answered for the new ones. The late one is refused: it never replaces the answers for the keys saved now.
        {
            dom.keys = { user: 'nc-user-c', key: 'nc-key-c' };
            const before = await access();
            let release;
            dom.hold = new Promise((r) => { release = r; });
            const arrived = new Promise((r) => { dom.arrived = r; });
            const late = call('POST', '/api/admin/setup/registrar', { registrar: before.registrar, basis: before.basis, key: 'sandbox', funded: 'no', eligible: 'no' });
            await arrived;
            dom.hold = null;
            dom.keys = { user: 'nc-user-c', key: 'nc-key-D' };
            const fresh = await access();
            assert.notStrictEqual(fresh.basis, before.basis);
            r = await call('POST', '/api/admin/setup/registrar', { registrar: fresh.registrar, basis: fresh.basis, key: 'real', funded: 'yes', eligible: 'yes' });
            assert.deepStrictEqual([r.status, r.body.row && r.body.row.capacity], [200, true], r.text);
            release();
            r = await late;
            assert.deepStrictEqual([r.status, r.body.code], [409, 'setup.registrar_changed'], 'a late save for keys no longer saved is refused');
            p = await access();
            assert.deepStrictEqual([p.old_answers, p.checks.key, p.capacity, p.state], [false, 'real', true, 'connected'], 'the answers for the keys saved now stay');
        }

        // A test whose value is not known (Domains' read failed as it was tried: tried null) proves nothing about the
        // key saved now: a key replaced after it is not tested, and is no capacity until a test of it passes.
        {
            dom.testable = true;
            const testAll = () => Promise.all(['namecheap_api_user', 'namecheap_api_key', 'namecheap_client_ip']
                .map((k) => call('POST', `/api/admin/ai/config/domains/${NS}/test/${k}`, {})));
            dom.readDown = true;
            for (const x of await testAll()) assert.deepStrictEqual([x.status, x.body.passed], [200, true], x.text);
            dom.readDown = false;
            dom.keys = { user: 'nc-user-c', key: 'nc-key-never-tested' };
            p = await access();
            r = await answer();
            assert.strictEqual(r.status, 200, r.text);
            p = await access();
            assert.deepStrictEqual([p.untested, p.capacity, p.state], [true, false, 'needed'], 'a key never tested is not capacity');
            // tested now, Domains reading fine: the test is of the key saved now, and the answers count
            for (const x of await testAll()) assert.deepStrictEqual([x.status, x.body.passed], [200, true], x.text);
            p = await access();
            assert.deepStrictEqual([p.untested, p.capacity, p.state], [false, true, 'connected']);
            dom.testable = false;
        }

        // Domains down: nothing is saved, and Setup claims no registrar at all
        dom.down = true;
        r = await answer();
        assert.deepStrictEqual([r.status, r.body.code], [503, 'setup.domains_unavailable']);
        assert.strictEqual(await access(), undefined);
        // nor from the rows Domains gave last time (?kept=1): kept keys are not the keys saved now
        dom.down = false;
        assert.strictEqual((await access()).registrar, 'Namecheap domains');
        dom.down = true;
        const keptPage = (await call('GET', '/api/admin/setup?kept=1')).body;
        assert.ok(keptPage.rows.some((x) => x.service === 'domains' && x.kept_at), 'Domains rows are kept, dated');
        assert.strictEqual(keptPage.rows.find((x) => x.kind === 'prerequisite'), undefined, 'and claim no registrar access');
        const audit = await w.db.prepare("SELECT details FROM audit_log WHERE action = 'setup_registrar_access'").all();
        assert.strictEqual(audit.length, 6, 'one audit row per saved answer');
        assert.ok(audit.every((a) => !/nc-user|nc-key|203\.0\.113/.test(a.details)), 'no account name, key or address is kept');
        out('admin-setup-registrar-access: all checks passed');
    } finally {
        if (w) await w.stop();
        await new Promise((r) => srv.close(r));
    }
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
