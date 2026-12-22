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
const tests = new Map([['codes|codes.publishing2|gh.client_id', { passed: false, message: 'GitHub answered 401', at: '2026-12-21T00:00:00Z', tried: null }]]);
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
// Needed: Chrome (1 action for 3 keys), npm, NCMEC (+ scanning), DMCA; GitHub secret; not working: GitHub ID.
assert.strictEqual(list.counts.actions, list.counts.needed + list.counts.not_working - 3);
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
assert.strictEqual(S.setupSummary({ needed: 5, not_working: 1, connected: 4, optional: 0, actions: 4 }), '3 things need you (5 steps) · 1 not working · 4 connected');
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
console.log('setup dependent steps: one sign-up and a to-do that follows another are one owner action; provider errors stay their own: passed');
