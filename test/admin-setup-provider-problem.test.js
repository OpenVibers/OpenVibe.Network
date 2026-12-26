'use strict';
// Setup: a dated provider problem (plan new 381; setup-sweep-2026-12-08: "a provider-owned broken CAPTCHA isn't solved
// by asking the owner to retry"; discontinued issuance; waiting on IAM, billing or identity approval). The owner notes
// it on a Needed or Not working row; the row is then Provider, says since when and why, is no longer one more thing
// that needs the owner, and its dependent steps stay under it. A note 30 days old asks the owner to look again. A note
// holds no account identifier, only the owner can write one, and a clear puts the row back.
//   node test/admin-setup-provider-problem.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');
const { keyRow, taskRow, settleAlternatives, settleDependents, applyProblems, checklist, TASKS_SCHEMA, PROBLEMS } = require('../server/admin/setup');
const { buildWorld } = require('./security-world');

const DAY = 86400000;
const NOW = Date.parse('2026-12-22T12:00:00Z');
const field = (title, feature, account) => ({ title, type: 'string', 'x-group': account, 'x-required-for': feature, 'x-owner-input': { group: 'domains', unlocks: 'x', get_it_at: 'https://example.com/keys' } });
const ns = { namespace: 'domains.registrars2', values: {}, schema: { properties: {
    'reg.user': field('Registrar API user', 'Registering domains', 'Registrar'),
    'reg.key': field('Registrar API key', 'Registering domains', 'Registrar'),
    'cloud.key': field('Cloud API key', 'Renting servers', 'Cloud'),
} } };
const build = (problems) => {
    const rows = settleDependents(settleAlternatives([
        ...Object.entries(ns.schema.properties).map(([k, p]) => keyRow('domains', ns, k, p, new Map())),
        ...Object.entries(TASKS_SCHEMA.properties).map(([k, p]) => taskRow(k, p, null)),
    ]));
    return applyProblems(rows, new Map(Object.entries(problems)), NOW);
};
const by = (rows, title) => rows.find((r) => r.title === title);
const ncmec = 'network/network.setup/ncmec_registration';
const at = (days) => new Date(NOW - days * DAY).toISOString();

// ── Before: every row asks ──
const before = checklist(build({}));
assert.strictEqual(before.counts.provider, 0);

// ── A broken CAPTCHA on the registrar's sign-up, and NCMEC deciding an identity check ──
const rows = build({
    'domains/domains.registrars2/reg.user': { kind: 'captcha_broken', note: 'The sign-up CAPTCHA never loads', noted_at: at(3) },
    [ncmec]: { kind: 'waiting_identity', note: null, noted_at: at(0) },
});
const user = by(rows, 'Registrar API user');
assert.strictEqual(user.state, 'provider', 'a noted provider problem is its own state');
assert.deepStrictEqual(user.problem, { kind: 'captcha_broken', label: PROBLEMS.captcha_broken, note: 'The sign-up CAPTCHA never loads', since: '2026-12-19', days: 3, stale: false });
assert.strictEqual(by(rows, 'Registrar API key').after.id, user.id, 'the same sign-up\'s other key stays under it');
assert.strictEqual(by(rows, 'Turn on CSAM scanning').after.id, ncmec, 'scanning still waits on NCMEC');
const list = checklist(rows);
assert.strictEqual(list.counts.provider, 2);
assert.strictEqual(list.counts.actions, before.counts.actions - 2, 'neither the registrar sign-up nor NCMEC (with scanning) asks the owner now');
assert.strictEqual(list.counts.needed + list.counts.provider + list.counts.not_working + list.counts.connected + list.counts.optional, list.counts.total);
const ids = list.rows.map((r) => r.id);
assert.strictEqual(ids.indexOf('domains/domains.registrars2/reg.key'), ids.indexOf(user.id) + 1, 'the step is drawn under its lead');
assert.ok(ids.indexOf(user.id) > ids.indexOf('domains/domains.registrars2/cloud.key'), 'Needed rows come first');

// ── Old evidence is not current: 30 days on, the row asks again, with the note ──
const old = build({ 'domains/domains.registrars2/cloud.key': { kind: 'waiting_billing', note: null, noted_at: at(45) } });
assert.strictEqual(by(old, 'Cloud API key').state, 'needed');
assert.strictEqual(by(old, 'Cloud API key').problem.stale, true);
assert.strictEqual(checklist(old).counts.actions, before.counts.actions);
// a key saved or tried again after the note is newer evidence: its failed test is said, not hidden under the note
const { triedDigest } = require('../server/admin/ai-config-proxy');
const tried = { title: 'Tried key', type: 'string', 'x-required-for': 'Renting servers', 'x-owner-input': { group: 'domains', test: true } };
const triedNs = { namespace: 'domains.tried', values: { k: 'v1' } };
// shaped as latestTests reads it (plan 332): a list per key, each test with its outcome and the digest of the value it tried
const failed = (when) => new Map([['domains|domains.tried|k', [{ passed: false, outcome: 'failed', message: 'The key was refused', at: when, started: when, tried: triedDigest('domains', 'domains.tried', 'k', 'v1', null) }]]]);
const noted = new Map([['domains/domains.tried/k', { kind: 'waiting_billing', note: null, noted_at: at(7) }]]);
const later = applyProblems([keyRow('domains', triedNs, 'k', tried, failed(at(1)))], noted, NOW)[0];
assert.strictEqual(later.state, 'not_working', 'a test after the note decides the row');
assert.strictEqual(later.problem.stale, true, 'the older note asks to be looked at again');
const earlier = applyProblems([keyRow('domains', triedNs, 'k', tried, failed(at(8)))], noted, NOW)[0];
assert.strictEqual(earlier.state, 'provider', 'a note after the failed test still holds');
// a connected or optional row takes no note: it asks nothing
const dmca = TASKS_SCHEMA.properties.dmca_agent;
const dmcaNote = new Map([['network/network.setup/dmca_agent', { kind: 'captcha_broken', note: null, noted_at: at(1) }]]);
const mark = { done_at: at(1), done_by: 'owner' };
const done = applyProblems([taskRow('dmca_agent', dmca, mark, { done_at: mark.done_at, evidence: 'https://dmca.copyright.gov/osp/' })], dmcaNote, NOW);
assert.strictEqual(done[0].state, 'connected');
assert.strictEqual(done[0].problem, undefined);
// a legal to-do marked done without its proof (main's plan new 332 rule) still waits on the owner's proof, not on the
// provider: a note does not take it out of the owner's actions
const noProof = applyProblems([taskRow('dmca_agent', dmca, mark, null)], dmcaNote, NOW)[0];
assert.strictEqual(noProof.done.proof_missing, true);
assert.strictEqual(noProof.state, 'needed', 'a done to-do without proof stays Needed under a note');
assert.strictEqual(noProof.problem, undefined);
assert.strictEqual(checklist([noProof]).counts.actions, 1);

// ── The page says it, dated, and never "try again" ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
};
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupSummary, setupStateLine, setupRowHtml, setupProblemButtons };', ctx);
const S = ctx.__s;
const year = new Date().getFullYear() === 2026 ? '' : ', 2026';
assert.strictEqual(S.setupStateLine(user), `Its CAPTCHA is broken (noted Dec 19${year}, 3 days ago). The provider has to fix it: trying again does not help. Your note: The sign-up CAPTCHA never loads`);
assert.strictEqual(S.setupStateLine(by(rows, 'Register with NCMEC\'s CyberTipline')), `Waiting on its identity check (noted Dec 22${year}, today). You asked; the provider decides. Nothing to do here until it answers.`);
assert.strictEqual(S.setupStateLine(by(old, 'Cloud API key')), `Needed for renting servers. You noted "Waiting on its billing approval" on Nov 7${year}, 45 days ago. Look whether it still holds, then note it again or clear it.`);
const html = S.setupRowHtml(user);
assert.ok(html.includes('is-provider') && html.includes('>Provider problem<') && !html.includes('>Needed<'));
assert.ok(html.indexOf('setup-get') > html.indexOf('<details'), 'the "Get it at" link folds under More: nothing to go and get now');
assert.strictEqual(S.setupSummary(list.counts).split(' · ')[1], '2 waiting on the provider');
const G = require('../public/js/admin/guide-rules.js');
const legal = G.build({ setup: list, ai: null, machines: null, access: {}, progress: {} }).steps.find((s) => s.id === 'keys-legal');
assert.strictEqual(legal.count, list.groups.find((g) => g.id === 'legal').counts.actions, 'the guide counts the same');
assert.ok(/1 waits on the provider/.test(legal.plain), legal.plain);
assert.ok(S.setupStateLine(later).includes('test failed') && S.setupStateLine(later).includes('The key was refused') && S.setupStateLine(later).includes('Look whether it still holds'), S.setupStateLine(later));
assert.ok(legal.rows.includes(ncmec), 'the guide still shows the row');
// the page: a legal to-do not done yet (its proof form) still offers the note; one done without its proof does not
const el = () => ({ dataset: {}, children: [], append(...c) { this.children.push(...c); }, addEventListener() {} });
const texts = (box) => JSON.stringify(box.children.map(function flat(c) { return { html: c.innerHTML || '', kids: (c.children || []).map(flat) }; }));
ctx.document.createElement = el;
const btn = S.setupProblemButtons;
const open = el(); btn(open, by(rows, 'Register with NCMEC\'s CyberTipline'));
assert.ok(texts(open).includes('It works again'), 'a Provider to-do offers the clear');
const fresh = el(); btn(fresh, taskRow('dmca_agent', dmca, null, null));
assert.ok(texts(fresh).includes('The provider has a problem'), 'a legal to-do not done yet offers the note');
const unproved = el(); btn(unproved, noProof);
assert.strictEqual(unproved.children.length, 0, 'a to-do done without proof takes no provider note');

// ── note-read-failed-is-unknown: notes that could not be read are evidence missing, not "no note" ──
const unread = applyProblems(settleDependents(settleAlternatives([
    ...Object.entries(ns.schema.properties).map(([k, p]) => keyRow('domains', ns, k, p, new Map())),
    ...Object.entries(TASKS_SCHEMA.properties).map(([k, p]) => taskRow(k, p, null)),
])), null, NOW);
const unreadNcmec = unread.find((r) => r.id === ncmec);
assert.deepStrictEqual(unreadNcmec.problem, { unknown: true }, 'a row that could carry a note says its note is not known');
assert.strictEqual(unreadNcmec.state, 'needed', 'and is not called Provider either: nothing says so');
const unreadList = checklist(unread);
assert.strictEqual(unreadList.counts.actions, 0, 'no row is said to need the owner while its note is unknown');
assert.strictEqual(unreadList.counts.unknown, unread.filter((r) => r.state === 'needed' || r.state === 'not_working').length);
assert.strictEqual(unreadList.groups.find((g) => g.id === 'legal').counts.unknown, unread.filter((r) => r.group === 'legal' && r.problem).length);
assert.strictEqual(checklist([noProof]).counts.unknown, 0);
assert.ok(/^Its provider note could not be read just now/.test(S.setupStateLine(unreadNcmec)), S.setupStateLine(unreadNcmec));
const unreadHtml = S.setupRowHtml(unreadNcmec);
assert.ok(unreadHtml.includes('>Not known<') && !unreadHtml.includes('>Needed<'), 'the chip does not say Needed');
assert.ok(/not known \(provider notes could not be read\)/.test(S.setupSummary(unreadList.counts)), S.setupSummary(unreadList.counts));
assert.strictEqual(S.setupSummary(unreadList.counts).split(' · ')[0], '0 things need you', 'no steps are said to wait on the owner');
const noButtons = el(); btn(noButtons, unreadNcmec);
assert.strictEqual(noButtons.children.length, 0, 'neither "none noted" nor a note to change is offered');
const unreadLegal = G.build({ setup: unreadList, ai: null, machines: null, access: {}, progress: {} }).steps.find((s) => s.id === 'keys-legal');
assert.strictEqual(unreadLegal.count, 0, 'the guide counts the same');
assert.notStrictEqual(unreadLegal.state, 'needs_you');
assert.ok(/could not be checked for a provider note/.test(unreadLegal.plain), unreadLegal.plain);

// ── provider-and-untested: main's Provider problem beside plan 332's Not tested (PR #1619 merge) ──
// A saved key its service can test, never tested, is Not tested; a provider note on it changes nothing (only a Needed
// or Not working row takes one), both are counted apart, the page names both and the guide keeps the group to do.
const saved = { namespace: 'domains.saved', values: { k: 'v1' } };
const untestedRow = keyRow('domains', saved, 'k', tried, new Map());
assert.strictEqual(untestedRow.state, 'untested');
const mixed = applyProblems([untestedRow, ...build({ [ncmec]: { kind: 'waiting_identity', note: null, noted_at: at(1) } })],
    new Map([[untestedRow.id, { kind: 'captcha_broken', note: null, noted_at: at(1) }], [ncmec, { kind: 'waiting_identity', note: null, noted_at: at(1) }]]), NOW);
const mixedSaved = mixed.find((r) => r.id === untestedRow.id);
assert.strictEqual(mixedSaved.state, 'untested', 'a saved, untested key is not turned Provider by a note');
assert.strictEqual(mixedSaved.problem, undefined);
const mixedList = checklist(mixed);
assert.deepStrictEqual([mixedList.counts.provider, mixedList.counts.untested], [1, 1], 'each counted apart');
assert.strictEqual(mixedList.counts.total, Object.keys(mixedList.counts).filter((k) => !['total', 'actions', 'unknown'].includes(k)).reduce((a, k) => a + mixedList.counts[k], 0), 'the counts add up to the rows');
const order = mixedList.rows.map((r) => r.state);
assert.ok(order.lastIndexOf('provider') < order.indexOf('untested') && order.lastIndexOf('untested') < order.indexOf('optional'), order.join(','));
const mixedSummary = S.setupSummary(mixedList.counts);
assert.ok(/ · 1 waiting on the provider · .* · 1 not tested · \d+ connected/.test(mixedSummary), mixedSummary);
// the guide: a group whose only waiting row is the provider's, beside a saved key to test, is still to do
const heldKey = keyRow('domains', { namespace: 'domains.held', values: {} }, 'k', tried, new Map());
const pair = checklist(applyProblems([untestedRow, heldKey], new Map([[heldKey.id, { kind: 'waiting_billing', note: null, noted_at: at(1) }]]), NOW));
assert.deepStrictEqual(pair.rows.map((r) => r.state), ['provider', 'untested']);
const pairStep = G.build({ setup: pair, ai: null, machines: null, access: {}, progress: {} }).steps.find((s) => s.id === 'keys-domains');
assert.strictEqual(pairStep.state, 'todo', 'a saved key to test keeps its group to do, not optional as a provider wait alone would');
assert.ok(/not tested yet: press Test/.test(pairStep.plain) && /waits on the provider/.test(pairStep.plain), pairStep.plain);
assert.deepStrictEqual(pairStep.rows, [heldKey.id, untestedRow.id]);
const statesEntry = vm.runInContext("GLOSSARY.find((g) => g.id === 'setup-states')", ctx);
assert.ok(/Not tested means/.test(statesEntry.text) && /Provider problem means/.test(statesEntry.text), 'the glossary explains both');
assert.ok(vm.runInContext('setupHead("")', ctx).includes('Provider problem, Not working, Not tested'), 'the help link names both');

// ── The route: owner only, no identifiers, a clear puts the row back ──
(async () => {
    const down = 'http://127.0.0.1:9';
    const env = Object.fromEntries(['AI', 'CHAT', 'DEALS', 'BILLING', 'SERVICES', 'WATCH', 'BENCH', 'REPORT', 'HOST', 'CODES', 'ACTOR', 'CONNECT', 'WORK', 'SOURCES', 'DESIGN', 'DOMAINS', 'MEDIA']
        .map((s) => [`OV_${s}_INTERNAL_URL`, down]));
    let w = null;
    try {
        w = await buildWorld({ label: 'setup-problem', env });
        const owner = w.users.owner;
        const tok = jwt.sign({ sub: owner.id, id: owner.id, username: owner.username, subject_id: owner.subject, role: owner.role, auth_time: Math.floor(Date.now() / 1000) },
            w.keys.privateKey, { algorithm: 'RS256', issuer: w.issuer, expiresIn: '1h' });
        const call = (method, p, body) => w.call({ authorization: `Bearer ${tok}`, cookie: `ov_token=${tok}` }, method, p, body);
        const rowOf = (b, id) => b.rows.find((x) => x.id === id);

        let r = await w.call('staff', 'POST', '/api/admin/setup/problems', { id: ncmec, kind: 'captcha_broken' });
        assert.strictEqual(r.status, 403, 'a plain admin cannot note one');
        for (const kind of ['try_again', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
            r = await call('POST', '/api/admin/setup/problems', { id: ncmec, kind });
            assert.strictEqual(r.status, 400, kind);
        }
        r = await call('POST', '/api/admin/setup/problems', { id: '../x', kind: 'captcha_broken' });
        assert.strictEqual(r.status, 400);
        for (const note of ['Their reply went to owner@example.com', 'Account 1234 5678 9012 is on hold', 'IAM for 1234-5678-9012 is pending', 'Case 123.456.789 opened', 'Ref 1234567']) {
            r = await call('POST', '/api/admin/setup/problems', { id: ncmec, kind: 'waiting_identity', note });
            assert.strictEqual(r.status, 400, note);
            assert.strictEqual(r.body.code, 'setup.identifier_in_note');
        }
        r = await call('GET', '/api/admin/setup');
        assert.strictEqual(r.status, 200);
        const asked = r.body.counts.actions;
        assert.strictEqual(rowOf(r.body, ncmec).state, 'needed', 'a refused note changed nothing');

        r = await call('POST', '/api/admin/setup/problems', { id: ncmec, kind: 'waiting_identity', note: 'Asked on 12/08/2026' });
        assert.strictEqual(r.status, 200, 'a date is not an account number');
        r = await call('POST', '/api/admin/setup/problems', { id: ncmec, kind: 'waiting_identity', note: 'Asked on 2026-12-08' });
        assert.strictEqual(r.status, 200);
        r = await call('GET', '/api/admin/setup');
        assert.strictEqual(rowOf(r.body, ncmec).state, 'provider');
        assert.strictEqual(rowOf(r.body, ncmec).problem.note, 'Asked on 2026-12-08');
        assert.strictEqual(r.body.counts.actions, asked - 1, 'NCMEC and scanning no longer ask the owner');
        assert.strictEqual(r.body.counts.provider, 1);
        assert.strictEqual(r.body.problem_kinds.waiting_identity, PROBLEMS.waiting_identity);
        assert.strictEqual(r.body.problems_read, true);

        // note-read-failed-is-unknown, mounted: the note's read fails while every other read succeeds
        const prepare = w.db.prepare;
        w.db.prepare = function (sql, ...rest) {
            if (/action = 'setup_problem'/.test(String(sql)) && /^\s*SELECT/i.test(String(sql))) throw new Error('audit_log read failed');
            return prepare.call(this, sql, ...rest);
        };
        try { r = await call('GET', '/api/admin/setup'); } finally { w.db.prepare = prepare; }
        assert.strictEqual(r.status, 200, 'the rest of Setup still reads');
        assert.strictEqual(r.body.problems_read, false);
        assert.deepStrictEqual(rowOf(r.body, ncmec).problem, { unknown: true }, 'the note is not known, not absent');
        assert.notStrictEqual(rowOf(r.body, ncmec).state, 'provider');
        assert.ok(r.body.counts.actions < asked, 'the owner prompt is not restored for it');
        assert.ok(r.body.counts.unknown >= 1);
        r = await call('GET', '/api/admin/setup');
        assert.strictEqual(rowOf(r.body, ncmec).state, 'provider', 'once the read works again, the note holds');

        r = await call('POST', '/api/admin/setup/problems', { id: ncmec, kind: null });
        assert.strictEqual(r.status, 200);
        r = await call('GET', '/api/admin/setup');
        assert.strictEqual(rowOf(r.body, ncmec).state, 'needed', 'a clear puts the row back');
        assert.strictEqual(rowOf(r.body, ncmec).problem, undefined);
        assert.strictEqual(r.body.counts.actions, asked);
        const kept = await w.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'setup_problem'").get();
        assert.strictEqual(Number(kept.n), 3, 'each note and each clear is one audit row; a refused one is none');
    } finally {
        if (w) await w.stop();
    }
    console.log('setup provider problems: a dated note stops the checklist asking, old notes ask again, no identifiers: passed');
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
