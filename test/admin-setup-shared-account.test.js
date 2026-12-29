'use strict';
// Setup: one provider account asked for by two services is one owner action (plan new 381; owner-audit-1208: "the same
// blocked workload should lead to one actionable prerequisite across provider, AI and Host setup views"). AI's servers
// and Host's price sources each picked their own first option (Hetzner, DigitalOcean): two sign-ups where one Hetzner
// account does both. Now both groups pick the provider they share, or the one the owner already has; the second key sits
// under the first as "Same account"; a failing key stays its own Not working row; the page, the guide and the AI setup's
// machines list say the same.
//   node test/admin-setup-shared-account.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { keyRow, settleAlternatives, settleDependents, checklist } = require('../server/admin/setup');
const { triedDigest } = require('../server/admin/ai-config-proxy');

// OpenVibe.AI server/settings.js hostRows(SERVER_HOSTS): one key per host, x-owner-row the host id, one feature for all.
const AI_HOSTS = [['hetzner', 'Hetzner Cloud'], ['ovh', 'OVHcloud'], ['vultr', 'Vultr'], ['digitalocean', 'DigitalOcean'], ['linode', 'Linode (Akamai)']];
const aiServers = Object.fromEntries(AI_HOSTS.map(([id, name]) => [`${id}.key`, {
    type: 'string', title: `${name} API key`, 'x-group': 'servers', 'x-bind': `${id}.origin`, 'x-owner-row': id,
    'x-owner-input': { group: 'servers', unlocks: `Lets OpenVibe run agent desktops on ${name}.`, test: true },
    'x-required-for': 'Running agent desktops, Codes runners and routers',
}]));
// OpenVibe.Host server/data-sources-config.js: two read-only tokens, one x-group, one feature each.
const hostTok = (id, name) => [`${id}.token`, {
    type: 'string', title: `${name} API token (read only)`, 'x-group': 'Hosting prices',
    'x-owner-input': { group: 'data-sources', unlocks: `Adds ${name}'s plans to the hosting comparison.`, test: true },
    'x-required-for': `${name} in the hosting comparison`,
}];
const hostSources = Object.fromEntries([hostTok('digitalocean', 'DigitalOcean'), hostTok('hetzner', 'Hetzner Cloud')]);
const SECRET = { redacted: true, fingerprint: 'fp' };
const cls = (props) => Object.fromEntries(Object.keys(props).map((k) => [k, 'secret']));

function setup({ ai = {}, host = {}, tests = new Map(), withHost = true } = {}) {
    const spaces = [['ai', { namespace: 'ai.servers', values: ai, classification: cls(aiServers), schema: { properties: aiServers } }]];
    if (withHost) spaces.push(['host', { namespace: 'host.data_sources', values: host, classification: cls(hostSources), schema: { properties: hostSources } }]);
    const rows = [];
    for (const [service, n] of spaces) for (const [k, p] of Object.entries(n.schema.properties)) rows.push(keyRow(service, n, k, p, tests));
    return settleDependents(settleAlternatives(rows));
}
const of = (rows) => Object.fromEntries(rows.map((r) => [r.id, r]));
const needed = (rows) => rows.filter((r) => r.state === 'needed').map((r) => r.id);

// ── The provider id comes from the schema ──
let rows = setup();
let r = of(rows);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].provider, 'hetzner', 'AI names it with x-owner-row');
assert.strictEqual(r['host/host.data_sources/hetzner.token'].provider, 'hetzner', 'Host names it in the key');

// ── Nothing set: both groups pick Hetzner, and Host's token comes with AI's key ──
assert.deepStrictEqual(needed(rows), ['ai/ai.servers/hetzner.key', 'host/host.data_sources/hetzner.token'], 'one provider for both, not Hetzner and DigitalOcean');
assert.strictEqual(r['host/host.data_sources/digitalocean.token'].state, 'optional');
assert.strictEqual(r['host/host.data_sources/hetzner.token'].alternatives, 1);
assert.deepStrictEqual(r['host/host.data_sources/hetzner.token'].after,
    { id: 'ai/ai.servers/hetzner.key', title: 'Hetzner Cloud API key', why: 'same_account', service_name: 'OpenVibe.AI' });
assert.deepStrictEqual(r['ai/ai.servers/hetzner.key'].shares,
    [{ id: 'host/host.data_sources/hetzner.token', title: 'Hetzner Cloud API token (read only)', service_name: 'OpenVibe.Host' }]);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].after, undefined);
let list = checklist(rows);
assert.strictEqual(list.counts.actions, 1, 'one sign-up waits on the owner');
assert.strictEqual(list.counts.needed, 2, 'the state counts still add up to the rows');
assert.deepStrictEqual(list.groups.filter((g) => g.counts.needed).map((g) => [g.id, g.counts.actions]), [['servers', 1], ['data-sources', 0]]);

// ── One service alone keeps its own first option, as before ──
assert.deepStrictEqual(needed(setup({ withHost: false })), ['ai/ai.servers/hetzner.key']);

// ── The owner already has a DigitalOcean token in Host: AI asks for that account, and says why ──
rows = setup({ host: { 'digitalocean.token': SECRET } });
r = of(rows);
assert.deepStrictEqual(needed(rows), ['ai/ai.servers/digitalocean.key']);
assert.deepStrictEqual(r['ai/ai.servers/digitalocean.key'].known_account,
    { id: 'host/host.data_sources/digitalocean.token', title: 'DigitalOcean API token (read only)', service_name: 'OpenVibe.Host' });
assert.strictEqual(r['ai/ai.servers/digitalocean.key'].alternatives, 4);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].state, 'optional');
assert.strictEqual(checklist(rows).counts.actions, 1);

// ── A failing key is a provider error: it is never folded in or counted as an action ──
// A test counts only for the value it tried (plan 332): the fixture carries the digest of the value set now.
const failed = new Map([['host|host.data_sources|hetzner.token', [{ passed: false, outcome: 'failed', message: 'Hetzner refused the token (401)', at: '2026-12-22T00:00:00Z',
    tried: triedDigest('host', 'host.data_sources', 'hetzner.token', SECRET, null) }]]]);
rows = setup({ host: { 'hetzner.token': SECRET }, tests: failed });
r = of(rows);
assert.strictEqual(r['host/host.data_sources/hetzner.token'].state, 'not_working');
assert.strictEqual(r['host/host.data_sources/hetzner.token'].after, undefined);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].state, 'needed');
assert.strictEqual(r['ai/ai.servers/hetzner.key'].shares, undefined, 'nothing to fold under it');
list = checklist(rows);
assert.deepStrictEqual([list.counts.actions, list.counts.not_working], [1, 1]);
// A saved key not tested yet (plan 332) is never folded in or counted as an action either, and it is the owner's account.
rows = setup({ host: { 'hetzner.token': SECRET } });
r = of(rows);
assert.strictEqual(r['host/host.data_sources/hetzner.token'].state, 'untested');
assert.strictEqual(r['host/host.data_sources/hetzner.token'].after, undefined);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].shares, undefined);
assert.strictEqual(r['ai/ai.servers/hetzner.key'].known_account.id, 'host/host.data_sources/hetzner.token');
list = checklist(rows);
assert.deepStrictEqual([list.counts.actions, list.counts.untested, list.counts.not_working], [1, 1, 0]);

// ── The page says it in words ──
rows = setup();
r = of(rows);
list = checklist(rows);
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const ctx = { esc, timeAgo: () => '5m ago', currentUser: null, console, document: { addEventListener() {} }, location: { hash: '' } };
vm.createContext(ctx);
vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js') + '\n;globalThis.__s = { setupStateLine, setupRowHtml };', ctx);
const S = ctx.__s;
assert.strictEqual(S.setupStateLine(r['host/host.data_sources/hetzner.token']),
    'Same account as "Hetzner Cloud API key" (OpenVibe.AI): sign up once there, then make this key too.');
assert.strictEqual(S.setupStateLine(r['ai/ai.servers/hetzner.key']),
    'Needed for running agent desktops, Codes runners and routers. Or any one of the 4 other options in this group. The same account also gives: Hetzner Cloud API token (read only) (OpenVibe.Host).');
const html = S.setupRowHtml(r['host/host.data_sources/hetzner.token']);
assert.ok(html.includes('is-step') && html.includes('>Same account<') && !html.includes('>Needed<'), 'not drawn as one more Needed row');
const known = of(setup({ host: { 'digitalocean.token': SECRET } }))['ai/ai.servers/digitalocean.key'];
assert.ok(S.setupStateLine(known).endsWith('You have this account already: "DigitalOcean API token (read only)" (OpenVibe.Host) is set.'), S.setupStateLine(known));

// ── The guide counts it once, and says where ──
const G = require('../public/js/admin/guide-rules.js');
const g = G.build({ setup: list, ai: null, machines: null, access: {}, progress: {} });
const servers = g.steps.find((s) => s.id === 'keys-servers');
const sources = g.steps.find((s) => s.id === 'keys-data-sources');
assert.deepStrictEqual([servers.count, servers.state], [1, 'needs_you']);
assert.deepStrictEqual([sources.count, sources.state], [0, 'todo'], 'not "nothing waits", not one more thing for the owner');
assert.strictEqual(sources.plain, '1 uses an account another step asks for too: Hetzner Cloud API token (read only) comes with Hetzner Cloud API key (OpenVibe.AI).');

// ── The AI setup's machines list shows the same chip ──
const els = {};
const el = (id) => (els[id] ||= { id, innerHTML: '' });
el('setup-main');
const actx = { esc, toast() {}, api: async () => ({}), console, window: {}, document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] } };
vm.createContext(actx);
vm.runInContext(read('ai-setup.js') + '\n;globalThis.__m = { set: (m) => { aiSetupMachines = m; }, renderAiSetupMachines };', actx);
const step = { id: 'run/run.vast/vast.key', kind: 'key', title: 'Vast.ai API key', service_name: 'OpenVibe.Run', state: 'needed',
    after: { id: 'ai/ai.gpus/vast.key', title: 'Vast.ai key', why: 'same_account', service_name: 'OpenVibe.AI' } };
actx.__m.set({ compute: { values: {} }, keys: [{ ...step, id: 'ai/ai.gpus/vast.key', title: 'Vast.ai key', after: undefined }, step] });
actx.__m.renderAiSetupMachines();
const chips = [...els['setup-main'].innerHTML.matchAll(/setup-pill [a-z]+">([^<]+)</g)].map((m) => m[1]);
assert.deepStrictEqual(chips, ['Needed', 'Same account'], 'a key that comes with another sign-up is not one more Needed');

console.log('setup shared account: one provider asked for by two services is one owner action; errors stay their own: passed');
