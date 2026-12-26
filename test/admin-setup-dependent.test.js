'use strict';
// Setup: dependent steps are one owner action (plan new 381; owner-audit-1208: "only one owner action should represent
// dependent signup and OAuth/setup rows"). The needed keys of one sign-up sit under the first and count once; CSAM
// scanning waits on the NCMEC registration; a set key whose test failed (a provider error) is never folded in; the page
// and the guide count actions, not rows.
//   node test/admin-setup-dependent.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { keyRow, taskRow, settleAlternatives, settleDependents, checklist, TASKS_SCHEMA } = require('../server/admin/setup');
const { triedDigest } = require('../server/admin/ai-config-proxy');

const field = (title, feature, account, extra = {}) => ({
    title, type: 'string', 'x-group': account, 'x-required-for': feature, 'x-owner-input': { group: 'design-publishing', unlocks: 'x' }, ...extra,
});
const ns = (namespace, values, properties) => ({ namespace, values, schema: { properties } });
const rowsOf = (service, n, tests = new Map()) => Object.entries(n.schema.properties).map(([k, p]) => keyRow(service, n, k, p, tests));

const store = ns('codes.publishing', {}, {
    'chrome.client_id': field('Chrome client ID', 'Publishing the extension', 'Chrome Web Store'),
    'chrome.client_secret': field('Chrome client secret', 'Publishing the extension', 'Chrome Web Store'),
    'chrome.refresh_token': field('Chrome refresh token', 'Publishing the extension', 'Chrome Web Store'),
    'npm.token': field('npm token', 'Publishing the libraries', 'npm'),
});
// A set key whose last test failed: the provider or the key is wrong. That is never an owner step folded under another.
const failing = ns('codes.publishing2', { 'gh.client_id': 'Ov23liEXAMPLE' }, {
    'gh.client_id': field('GitHub client ID', 'GitHub sign-in', 'GitHub'),
    'gh.client_secret': field('GitHub client secret', 'GitHub sign-in', 'GitHub'),
});
// A test counts only for the value it tried (plan 332): the fixture carries the digest of the value set now.
const tests = new Map([['codes|codes.publishing2|gh.client_id', [{ passed: false, outcome: 'failed', message: 'GitHub answered 401', at: '2026-12-21T00:00:00Z',
    tried: triedDigest('codes', 'codes.publishing2', 'gh.client_id', 'Ov23liEXAMPLE', null) }]]]);
const tasks = Object.entries(TASKS_SCHEMA.properties).map(([k, p]) => taskRow(k, p, null));
const rows = settleDependents(settleAlternatives([...rowsOf('codes', store), ...rowsOf('codes', failing, tests), ...tasks]));
const by = (title) => rows.find((r) => r.title === title);

// ── One sign-up is one action ──
assert.strictEqual(by('Chrome client ID').steps, 3, 'the first key leads and says how many keys the sign-up gives');
assert.strictEqual(by('Chrome client ID').after, undefined);
assert.deepStrictEqual(by('Chrome client secret').after, { id: 'codes/codes.publishing/chrome.client_id', title: 'Chrome client ID', why: 'same_setup' });
assert.strictEqual(by('Chrome refresh token').after.id, 'codes/codes.publishing/chrome.client_id');
assert.strictEqual(by('Chrome client secret').state, 'needed', 'still needed: only its count and place change');
assert.strictEqual(by('npm token').after, undefined, 'another account is its own action');

// ── A provider error stays its own row ──
assert.strictEqual(by('GitHub client ID').state, 'not_working');
assert.strictEqual(by('GitHub client secret').after, undefined, 'a failing key never leads a needed one');
assert.strictEqual(by('GitHub client ID').after, undefined);

// ── A to-do that can only follow another ──
assert.deepStrictEqual(by('Turn on CSAM scanning').after, { id: 'network/network.setup/ncmec_registration', title: 'Register with NCMEC\'s CyberTipline', why: 'first' });
assert.deepStrictEqual(by('Register with NCMEC\'s CyberTipline').unblocks, [{ id: 'network/network.setup/csam_scanning', title: 'Turn on CSAM scanning' }]);
const doneFirst = [taskRow('ncmec_registration', TASKS_SCHEMA.properties.ncmec_registration, { done_at: '2026-12-20T00:00:00Z', done_by: 'owner' }),
    taskRow('csam_scanning', TASKS_SCHEMA.properties.csam_scanning, null)];
settleDependents(doneFirst);
assert.strictEqual(doneFirst[1].after, undefined, 'once NCMEC is done, scanning is the owner\'s next action');

// ── The checklist counts actions and draws each step under its lead ──
const list = checklist(rows);
assert.strictEqual(list.counts.needed, rows.filter((r) => r.state === 'needed').length, 'the state counts still add up to the rows');
// Needed: Chrome (1 action for 3 keys), npm, NCMEC (+ scanning), DMCA; GitHub secret. The failing GitHub ID is an
// error, counted in not_working only, never as one more thing to give.
assert.strictEqual(list.counts.not_working, 1);
assert.strictEqual(list.counts.actions, list.counts.needed - 3);
const ids = list.rows.map((r) => r.id);
const at = (id) => ids.indexOf(id);
assert.strictEqual(at('codes/codes.publishing/chrome.client_secret'), at('codes/codes.publishing/chrome.client_id') + 1);
assert.strictEqual(at('codes/codes.publishing/chrome.refresh_token'), at('codes/codes.publishing/chrome.client_id') + 2);
assert.strictEqual(at('network/network.setup/csam_scanning'), at('network/network.setup/ncmec_registration') + 1, 'scanning sits under NCMEC');
const legal = list.groups.find((g) => g.id === 'legal');
assert.strictEqual(legal.counts.actions, legal.counts.needed - 1, 'the Legal group counts NCMEC and scanning once');

// ── The page and the guide say it in words ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const ctx = {
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' },
};
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupSummary, setupStateLine, setupRowHtml };', ctx);
const S = ctx.__s;
assert.strictEqual(S.setupSummary({ needed: 5, not_working: 1, connected: 4, optional: 0, actions: 3 }), '3 things need you (5 steps) · 1 not working · 4 connected');
assert.strictEqual(S.setupSummary({ needed: 2, not_working: 0, connected: 1, optional: 0 }), '2 things need you · 0 not working · 1 connected', 'an older answer without actions reads as before');
assert.strictEqual(S.setupStateLine(by('Chrome client ID')), 'Needed for publishing the extension. One sign-up: 3 keys, listed together.');
assert.strictEqual(S.setupStateLine(by('Chrome client secret')), 'Comes with "Chrome client ID" above: the same sign-up gives it.');
assert.strictEqual(S.setupStateLine(by('Turn on CSAM scanning')), 'Waits on "Register with NCMEC\'s CyberTipline" above: do that first.');
assert.strictEqual(S.setupStateLine(by('Register with NCMEC\'s CyberTipline')), 'Needed for reporting abuse imagery as US law requires. Then: Turn on CSAM scanning.');
const html = S.setupRowHtml(by('Chrome client secret'));
assert.ok(html.includes('is-step') && html.includes('>Same step<') && !html.includes('>Needed<'), 'a step is not drawn as one more Needed row');
assert.ok(S.setupRowHtml(by('Turn on CSAM scanning')).includes('>Waits<'));
assert.ok(S.setupRowHtml(by('GitHub client ID')).includes('>Not working<'), 'a provider error keeps its own chip');

const G = require('../public/js/admin/guide-rules.js');
const g = G.build({ setup: list, ai: null, machines: null, access: {}, progress: {} });
const legalStep = g.steps.find((s) => s.id === 'keys-legal');
assert.strictEqual(legalStep.count, legal.counts.actions, 'the guide counts the same actions');
assert.ok(legalStep.plain.startsWith(`${legal.counts.actions} things here wait on you.`), legalStep.plain);

// ── empty-partial-complete-failed: an alternatives group's option is a whole account (plan new 381 review) ──
// Connect's real schema (OpenVibe.Connect server/settings.js): one x-group for every app, one x-required-for per app,
// a client ID (not secret-named) then its secret.
const apps = ['Twitch', 'Google', 'Linear', 'Notion', 'Meta', 'Twilio'];
const connectProps = Object.fromEntries(apps.flatMap((a) => ['id', 'secret'].map((k) => [`${a.toLowerCase()}_client_${k}`, {
    type: 'string', title: `${a} client ${k === 'id' ? 'ID' : 'secret'}`, 'x-group': 'Sign-in apps', 'x-required-for': `${a} sign-in`,
    'x-owner-input': { group: 'sign-in-apps', unlocks: 'x', test: true },
}])));
const connectRows = (values, testsOf = new Map()) => {
    const n = { namespace: 'connect.signin_apps', values, schema: { properties: connectProps }, classification: Object.fromEntries(Object.keys(connectProps).map((k) => [k, k.endsWith('_secret') ? 'secret' : 'config'])) };
    return settleDependents(settleAlternatives(rowsOf('connect', n, testsOf)));
};
const secretSet = { redacted: true, fingerprint: 'fp' };
const st = (rs) => Object.fromEntries(rs.map((r) => [r.key, r.state]));
const onlyNeeded = (rs) => rs.filter((r) => r.state === 'needed').map((r) => r.key);
// empty: the first app's ID and secret are both needed, as one action, and name the five other apps
let cr = connectRows({});
assert.deepStrictEqual(onlyNeeded(cr), ['twitch_client_id', 'twitch_client_secret'], 'the ID and the secret are not split');
assert.strictEqual(cr[0].alternatives, 5, 'five other apps, not five other keys');
assert.strictEqual(cr[0].steps, 2);
assert.strictEqual(cr[1].after.id, 'connect/connect.signin_apps/twitch_client_id');
assert.ok(cr.slice(2).every((r) => r.state === 'optional' && r.alternative === true));
assert.strictEqual(checklist(cr).counts.actions, 1, 'one sign-in app to make');
// partial: one app half set: its other key is the one action; the other apps are alternatives
cr = connectRows({ google_client_id: '123.apps.googleusercontent.com' });
assert.deepStrictEqual(onlyNeeded(cr), ['google_client_secret']);
assert.strictEqual(st(cr).twitch_client_id, 'optional');
assert.strictEqual(checklist(cr).counts.actions, 1);
// complete: nothing waits
cr = connectRows({ google_client_id: '123.apps.googleusercontent.com', google_client_secret: secretSet });
assert.deepStrictEqual(onlyNeeded(cr), []);
assert.strictEqual(checklist(cr).counts.actions, 0);
// failed: the staged app's test failed: an error on that app, never a reason to need every other app
cr = connectRows({ google_client_id: '123.apps.googleusercontent.com' },
    new Map([['connect|connect.signin_apps|google_client_id', [{ passed: false, outcome: 'failed', message: 'invalid_client', at: '2026-12-21T00:00:00Z',
        tried: triedDigest('connect', 'connect.signin_apps', 'google_client_id', '123.apps.googleusercontent.com', null) }]]]));
assert.strictEqual(st(cr).google_client_id, 'not_working');
assert.deepStrictEqual(onlyNeeded(cr), ['google_client_secret'], 'the other apps are not required');
assert.ok(['twitch', 'linear', 'notion', 'meta', 'twilio'].every((a) => st(cr)[`${a}_client_id`] === 'optional' && st(cr)[`${a}_client_secret`] === 'optional'));
const crList = checklist(cr);
assert.deepStrictEqual([crList.counts.actions, crList.counts.not_working], [1, 1], 'the error stays apart from the action');
// Domains' registrars (OpenVibe.Domains server/registrars.js): six registrars, ten secret keys. Six options, not ten.
const reg = (title, key, feature, secret = true) => [key, { type: 'string', title, 'x-group': 'Domains', 'x-required-for': feature, 'x-owner-input': { group: 'domains', unlocks: 'x' }, ...(secret ? { writeOnly: true } : {}) }];
const registrarProps = Object.fromEntries([
    reg('Cloudflare API token', 'cloudflare_api_token', 'Cloudflare domains'),
    reg('Porkbun API key', 'porkbun_api_key', 'Porkbun domains'), reg('Porkbun secret API key', 'porkbun_secret_api_key', 'Porkbun domains'),
    reg('Namecheap API user', 'namecheap_api_user', 'Namecheap domains'), reg('Namecheap API key', 'namecheap_api_key', 'Namecheap domains'),
    reg('Namecheap allowed address', 'namecheap_client_ip', 'Namecheap domains', false),
    reg('Gandi personal access token', 'gandi_api_token', 'Gandi domains'),
    reg('Dynadot API key', 'dynadot_api_key', 'Dynadot domains'), reg('Dynadot API secret', 'dynadot_api_secret', 'Dynadot domains'),
    reg('Spaceship API key', 'spaceship_api_key', 'Spaceship domains'), reg('Spaceship API secret', 'spaceship_api_secret', 'Spaceship domains'),
]);
const regRows = settleDependents(settleAlternatives(rowsOf('domains', { namespace: 'domains.registrars', values: {}, schema: { properties: registrarProps } })));
assert.strictEqual(regRows[0].alternatives, 5, 'five other registrars, not nine other keys');
assert.deepStrictEqual(onlyNeeded(regRows), ['cloudflare_api_token']);
// a pair registrar first: both halves stay needed, as one action
const { cloudflare_api_token: _cf, ...pairsFirst } = registrarProps;
const pairRows = settleDependents(settleAlternatives(rowsOf('domains', { namespace: 'domains.registrars', values: {}, schema: { properties: pairsFirst } })));
assert.deepStrictEqual(onlyNeeded(pairRows), ['porkbun_api_key', 'porkbun_secret_api_key']);
assert.strictEqual(pairRows[0].alternatives, 4);
assert.strictEqual(checklist(pairRows).counts.actions, 1);

// ── error-only-and-mixed: the guide counts what Setup counts; an error is said apart, never as owner input ──
const keyRowOf = (id, state, extra = {}) => ({ id, state, title: id, service_name: 'OpenVibe.Connect', group: 'sign-in-apps', ...extra });
const guideOf = (rs) => {
    const sl = checklist(rs);
    const out = G.build({ setup: sl, ai: null, machines: null, access: {}, progress: {} });
    return { sl, step: out.steps.find((s) => s.id === 'keys-sign-in-apps'), left: out.steps.find((s) => s.id === 'finish').items.find((i) => i.step === 'keys-sign-in-apps') };
};
// error only: nothing to give, one error
let gv = guideOf([keyRowOf('connect/c/google_client_id', 'not_working'), keyRowOf('connect/c/twitch_client_id', 'optional')]);
assert.strictEqual(gv.sl.counts.actions, 0, 'Setup: no thing needs you');
assert.strictEqual(gv.step.count, 0, 'the guide agrees: a failed test is not owner input');
assert.strictEqual(gv.step.broken, 1);
assert.notStrictEqual(gv.step.state, 'needs_you');
assert.ok(!/wait/.test(gv.step.plain) && /1 is set but not working/.test(gv.step.plain), gv.step.plain);
assert.strictEqual(gv.left.text, 'Sign-in apps · 1 not working', 'still left to fix, said as an error');
assert.strictEqual(S.setupSummary(gv.sl.counts), '0 things need you · 1 not working · 0 connected · 1 optional');
// mixed: one app's secret to give (its ID folded under it), another app failing
gv = guideOf(settleDependents([
    keyRowOf('connect/c/twitch_client_id', 'needed', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Twitch sign-in' }),
    keyRowOf('connect/c/twitch_client_secret', 'needed', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Twitch sign-in' }),
    keyRowOf('connect/c/google_client_id', 'not_working', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Google sign-in' }),
]));
assert.deepStrictEqual([gv.sl.counts.actions, gv.sl.counts.not_working], [1, 1]);
assert.strictEqual(gv.step.count, gv.sl.groups[0].counts.actions, 'the guide and Setup count the same actions');
assert.strictEqual(gv.step.state, 'needs_you');
assert.ok(gv.step.plain.startsWith('1 thing here waits on you.') && /1 is set but not working/.test(gv.step.plain), gv.step.plain);
assert.strictEqual(gv.left.text, 'Sign-in apps · 1 waiting, 1 not working');
assert.ok(S.setupSummary(gv.sl.counts).startsWith('1 thing needs you (2 steps) · 1 not working'), S.setupSummary(gv.sl.counts));

// ── dependent steps and Not tested together (PR #1619 review on 0e4169bc: main's actions and this PR's untested) ──
// A saved sign-in app whose test has not passed yet is the owner's chosen option: the other apps stay optional, it is
// counted as Not tested (never as an action, never as connected), and a half-made app's dependent key counts once.
const twitchOnly = { twitch_client_id: 'tw-123', twitch_client_secret: secretSet };
cr = connectRows(twitchOnly);
assert.deepStrictEqual([st(cr).twitch_client_id, st(cr).twitch_client_secret], ['untested', 'untested'], 'saved, no test passed yet');
assert.deepStrictEqual(onlyNeeded(cr), [], 'a saved, untested app covers the group: no other app is asked for');
assert.ok(['google', 'linear', 'notion', 'meta', 'twilio'].every((a) => st(cr)[`${a}_client_id`] === 'optional'));
let cl = checklist(cr);
assert.deepStrictEqual([cl.counts.actions, cl.counts.needed, cl.counts.untested, cl.counts.connected], [0, 0, 2, 0], 'Not tested is counted apart, not as connected');
assert.strictEqual(cl.groups[0].counts.untested, 2);
// a failed chosen app keeps the group covered too, whatever its state (main #1623 rule kept through the merge)
cr = connectRows(twitchOnly, new Map([['connect|connect.signin_apps|twitch_client_id', [{ passed: false, outcome: 'failed', message: 'invalid_client', at: '2026-12-21T00:00:00Z',
    tried: triedDigest('connect', 'connect.signin_apps', 'twitch_client_id', 'tw-123', null) }]]]));
assert.deepStrictEqual([st(cr).twitch_client_id, st(cr).twitch_client_secret], ['not_working', 'untested']);
assert.deepStrictEqual(onlyNeeded(cr), [], 'a failed chosen key does not make every other app needed');
// mixed: one app made in full and untested, a second app started (ID set, untested) with its secret to give
cr = connectRows({ ...twitchOnly, google_client_id: 'g-123' });
assert.deepStrictEqual(onlyNeeded(cr), ['google_client_secret']);
cl = checklist(cr);
assert.deepStrictEqual([cl.counts.actions, cl.counts.needed, cl.counts.untested], [1, 1, 3]);
// an unstarted app's two needed keys fold into one action beside a saved, untested key in the same group
const mixed = settleDependents([
    keyRowOf('connect/c/twitch_client_id', 'needed', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Twitch sign-in' }),
    keyRowOf('connect/c/twitch_client_secret', 'needed', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Twitch sign-in' }),
    keyRowOf('connect/c/google_client_id', 'untested', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Google sign-in', testable: true }),
    keyRowOf('connect/c/meta_client_id', 'not_working', { kind: 'key', service: 'connect', namespace: 'c', account: 'Sign-in apps', required_for: 'Meta sign-in' }),
]);
assert.strictEqual(mixed[2].after, undefined, 'a saved key is never folded as a step');
gv = guideOf(mixed);
assert.deepStrictEqual([gv.sl.counts.actions, gv.sl.counts.needed, gv.sl.counts.untested, gv.sl.counts.not_working], [1, 2, 1, 1]);
assert.strictEqual(gv.step.count, 1, 'the guide counts the dependent step once, as Setup does');
assert.strictEqual(gv.step.untested, 1);
assert.strictEqual(gv.step.broken, 1);
assert.strictEqual(gv.step.state, 'needs_you');
assert.ok(gv.step.plain.startsWith('1 thing here waits on you.') && /1 is set but not working/.test(gv.step.plain) && /1 saved key is not tested yet: press Test/.test(gv.step.plain), gv.step.plain);
assert.deepStrictEqual(gv.step.rows, ['connect/c/twitch_client_id', 'connect/c/twitch_client_secret', 'connect/c/meta_client_id', 'connect/c/google_client_id'],
    'the waiting rows, then the one to test');
assert.strictEqual(gv.left.text, 'Sign-in apps · 1 waiting, 1 not working, 1 to test');
assert.strictEqual(S.setupSummary(gv.sl.counts), '1 thing needs you (2 steps) · 1 not working · 1 not tested · 0 connected');
// only untested: not done, never "All connected", and the Finish list says what to test
gv = guideOf([keyRowOf('connect/c/google_client_id', 'untested', { testable: true }), keyRowOf('connect/c/twitch_client_id', 'optional')]);
assert.strictEqual(gv.step.state, 'todo');
assert.strictEqual(gv.step.count, 0);
assert.strictEqual(gv.step.plain, '1 saved key is not tested yet: press Test on it below.');
assert.strictEqual(gv.left.text, 'Sign-in apps · 1 to test');
assert.strictEqual(S.setupSummary(gv.sl.counts), '0 things need you · 0 not working · 1 not tested · 0 connected · 1 optional');

// ── The module's own description keeps main's rule (#1623) beside this PR's (plan 332): a merge of main into #1619 had
//    replaced the not_working sentence, so the description no longer said a failing key counts in not_working only ──
// The sentence is read with its line breaks joined: main's #1679 wrapped that paragraph again around its provider note.
const doc = fs.readFileSync(path.join(__dirname, '..', 'server', 'admin', 'setup.js'), 'utf8').split('*/')[0].replace(/\n \* ?/g, ' ');
assert.ok(doc.includes('a provider error stays its own Not working row, counted in counts.not_working only.'), 'a failing key is counted in counts.not_working only');
assert.ok(/counted in counts\.untested only \(plan 332\)/.test(doc), 'a saved key not tested yet is counted in counts.untested only');

console.log('setup dependent steps: one sign-up and a to-do that follows another are one owner action; provider errors stay their own: passed');
