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
const passed = (n) => new Map(['namecheap_api_user', 'namecheap_api_key', 'namecheap_client_ip'].map((k) => [`domains|${NS}|${k}`, { passed: true, message: 'ok', at: '2026-12-24T00:00:00Z', tried: null }]));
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

// ── Answers for other keys or another registrar no longer count (changed after, or an older record) ──
b = build(nsOf({ user: 'nc-user-a', key: 'nc-key-B' }), passed(), rec('real', 'yes', 'yes'));
assert.deepStrictEqual([b.p.old_answers, b.p.capacity, b.p.checks.key], [true, false, 'unknown'], 'a replaced key needs new answers');
b = build(nsOf(keysA), passed(), rec('real', 'yes', 'yes', { registrar: 'Porkbun domains' }));
assert.deepStrictEqual([b.p.old_answers, b.p.capacity], [true, false]);
b = build(nsOf(keysA), passed(), { registrar: 'Namecheap domains', basis: basisA });   // no answers at all
assert.deepStrictEqual([b.p.checks, b.p.capacity], [{ key: 'unknown', funded: 'unknown', eligible: 'unknown' }, false]);

// ── A failing key is an error it waits on, never an owner action ──
const failing = passed();
failing.set(`domains|${NS}|namecheap_api_key`, { passed: false, message: 'Namecheap: API access not enabled', at: '2026-12-24T00:00:00Z', tried: null });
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
    const dom = { seen: [], keys: { user: 'nc-user-a', key: 'nc-key-a' }, down: false };
    const summary = () => ({
        service: 'domains', namespace: NS, revision: 2, sealed: true, pins: [], active: null, last_known_good: null, kek: 'k1',
        ...nsOf(dom.keys, false),
        secrets: Object.fromEntries([['namecheap_api_user', dom.keys.user], ['namecheap_api_key', dom.keys.key]].map(([k, v]) => [k, { redacted: true, fingerprint: fp(v), hint: v.slice(-4), set_at: '2026-12-24T09:00:00Z', set_by: null, bound_to: null }])),
    });
    const srv = http.createServer((req, res) => {
        dom.seen.push(req.url);
        const ok = req.url.split('?')[0] === '/internal/config' && !dom.down;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify(ok ? { namespaces: [summary()] } : { code: 'down', error: 'down' }));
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
        assert.strictEqual(audit.length, 4, 'one audit row per saved answer');
        assert.ok(audit.every((a) => !/nc-user|nc-key|203\.0\.113/.test(a.details)), 'no account name, key or address is kept');
        out('admin-setup-registrar-access: all checks passed');
    } finally {
        if (w) await w.stop();
        await new Promise((r) => srv.close(r));
    }
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
