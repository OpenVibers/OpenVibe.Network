'use strict';
// Setup: dependent OAuth steps share one owner sign-in record, and an old prepared change is not the owner's yes
// (plan new 381; owner-audit-1208: "a dependent OAuth setup should share one owner reauthentication record. An old
// prepared console step … must not be treated as permission to retry"). Connect's Meta app waits on the same sign-in at
// developers.facebook.com as Network's Facebook app: one action, one record, both rows pointing at it. A failing key
// stays its own Not working row. On the page, a change prepared for "Confirm it's you" is saved only if its row is as
// it was then and it is under 30 minutes old; if Setup cannot be read again, nothing is saved.
//   node test/admin-setup-sign-in-record.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { keyRow, settleAlternatives, settleDependents, settleSignIns, checklist } = require('../server/admin/setup');
const { triedDigest } = require('../server/admin/ai-config-proxy');

const FB = 'https://developers.facebook.com/apps/';
const field = (title, feature, account, at) => ({
    title, type: 'string', 'x-group': account, 'x-required-for': feature, 'x-owner-input': { group: 'sign-in-apps', unlocks: 'x', get_it_at: at },
});
const ns = (namespace, values, properties) => ({ namespace, values, schema: { properties } });
const rowsOf = (service, n, tests = new Map()) => Object.entries(n.schema.properties).map(([k, p]) => keyRow(service, n, k, p, tests));

const network = ns('network.signin', {}, {
    'facebook.client_id': field('Facebook client id', 'Sign in with Facebook', 'Facebook', FB),
    'facebook.client_secret': field('Facebook client secret', 'Sign in with Facebook', 'Facebook', FB),
});
const connect = ns('connect.meta', {}, {
    'meta.app_id': field('Meta app ID', 'Posting to Instagram', 'Meta', FB),
    'meta.app_secret': field('Meta app secret', 'Posting to Instagram', 'Meta', FB),
});
// Another provider's console: its own sign-in, its own action.
const google = ns('live.youtube', {}, {
    'youtube.client_id': field('YouTube client id', 'Restreaming to YouTube', 'YouTube', 'https://console.cloud.google.com/apis/credentials'),
});
// A set key at the same console whose last test failed: a provider or key error, never folded into the owner's sign-in.
const failing = ns('chat.facebook', { 'fb.app_id': '1234567890' }, {
    'fb.app_id': field('Chat Facebook app ID', 'Facebook chat', 'Facebook chat', FB),
});
// A test counts only for the value it tried, with its outcome (plan 332): the fixture carries the digest of the value set now.
const tests = new Map([['chat|chat.facebook|fb.app_id', [{ passed: false, outcome: 'failed', message: 'Facebook answered 500', at: '2026-12-22T00:00:00Z',
    tried: triedDigest('chat', 'chat.facebook', 'fb.app_id', '1234567890', null) }]]]);

const rows = settleDependents(settleAlternatives([
    ...rowsOf('network', network), ...rowsOf('connect', connect), ...rowsOf('live', google), ...rowsOf('chat', failing, tests),
]));
const records = settleSignIns(rows);
const by = (title) => rows.find((r) => r.title === title);

// ── One record for the sign-in, every dependent OAuth row pointing at it ──
assert.strictEqual(records.length, 1, 'one record: only developers.facebook.com has two sign-ups');
const rec = records[0];
assert.strictEqual(rec.id, 'sign-in:developers.facebook.com');
assert.strictEqual(rec.get_it_at, FB);
assert.deepStrictEqual(rec.rows.sort(), [
    'connect/connect.meta/meta.app_id', 'connect/connect.meta/meta.app_secret',
    'network/network.signin/facebook.client_id', 'network/network.signin/facebook.client_secret',
]);
for (const id of rec.rows) assert.strictEqual(rows.find((r) => r.id === id).sign_in, rec.id, `${id} points at the record`);
const lead = rows.find((r) => r.id === rec.lead);
assert.strictEqual(lead.after, undefined, 'the record\'s lead is an action of its own');
assert.strictEqual(lead.sign_in_steps, 2, 'it says how many apps the one sign-in is for');
const other = lead.service === 'network' ? by('Meta app ID') : by('Facebook client id');
assert.deepStrictEqual(other.after, { id: lead.id, title: lead.title, why: 'same_sign_in' }, 'the other sign-up waits on the same sign-in');
assert.strictEqual(other.state, 'needed', 'still needed: only its count and place change');
assert.strictEqual(by('Meta app secret').after.why, 'same_setup', 'a key of a sign-up stays with its own sign-up');

// ── Other consoles and provider errors stay apart ──
assert.strictEqual(by('YouTube client id').sign_in, undefined);
assert.strictEqual(by('YouTube client id').after, undefined, 'another provider is its own action');
assert.strictEqual(by('Chat Facebook app ID').state, 'not_working');
assert.strictEqual(by('Chat Facebook app ID').sign_in, undefined, 'a failing key is an error, not the owner\'s sign-in');
assert.strictEqual(by('Chat Facebook app ID').after, undefined);

// ── Counted once, drawn together ──
const list = checklist(rows);
assert.strictEqual(list.counts.needed, 5, 'the state counts still add up to the rows');
assert.strictEqual(list.counts.actions, 2, 'Facebook and Meta are one sign-in; YouTube is the other action');
assert.strictEqual(list.counts.not_working, 1);
const order = list.rows.map((r) => r.id);
const at = (id) => order.indexOf(id);
assert.ok(at(other.id) > at(lead.id), 'the dependent sign-up is drawn under the sign-in it waits on');

// ── A single sign-up at a console makes no record ──
const alone = settleDependents(settleAlternatives(rowsOf('network', network)));
assert.deepStrictEqual(settleSignIns(alone), []);
assert.ok(alone.every((r) => r.sign_in === undefined));

// ── A saved key not tested yet is never folded into the sign-in either (main's plan 332 rule) ──
// Its service can test it and no test has passed: it is Not tested, counted in counts.untested only, never an action.
const savedField = { ...field('Saved Facebook app ID', 'Facebook pages', 'Facebook pages', FB) };
savedField['x-owner-input'] = { ...savedField['x-owner-input'], test: true };
const saved = ns('connect.pages', { 'pages.app_id': '9876543210' }, { 'pages.app_id': savedField });
const mixed = settleDependents(settleAlternatives([...rowsOf('network', network), ...rowsOf('connect', connect), ...rowsOf('connect', saved)]));
const mixedRecords = settleSignIns(mixed);
const savedRow = mixed.find((r) => r.title === 'Saved Facebook app ID');
assert.strictEqual(savedRow.state, 'untested', 'saved, not tested yet');
assert.strictEqual(savedRow.sign_in, undefined, 'a saved key is not the owner\'s sign-in');
assert.strictEqual(savedRow.after, undefined);
assert.strictEqual(mixedRecords.length, 1);
assert.ok(!mixedRecords[0].rows.includes(savedRow.id), 'the record points only at Needed rows');
const mixedList = checklist(mixed);
assert.strictEqual(mixedList.counts.untested, 1);
assert.strictEqual(mixedList.counts.actions, 1, 'the one sign-in is the only action; the Not tested key is none');

// ── The page ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const el = () => ({
    hidden: true, textContent: '', className: '', children: [], dataset: {}, setAttribute() {}, addEventListener() {},
    replaceChildren(...c) { this.children = c; }, append(...c) { this.children.push(...c); }, scrollIntoView() {}, querySelector() { return el(); },
});
const storage = { getItem: () => null, setItem() {}, removeItem() {} };
const calls = [];
const toasts = [];
let api = null;
const ctx = {
    esc: (s) => String(s ?? ''), timeAgo: () => '', currentUser: null, console, CSS: { escape: (s) => s }, URL,
    document: { addEventListener() {}, getElementById: () => el(), createElement: el, querySelector: () => null },
    location: { hash: '', origin: 'https://openvibe.network' },
    window: { open: () => null, addEventListener() {}, removeEventListener() {}, localStorage: storage },
    localStorage: storage, sessionStorage: storage, setInterval: () => 0, clearInterval() {},
    toast: (m, t) => toasts.push([m, t]), loadSetup: async () => {},
    api: (url, opts) => api(url, opts),
};
vm.createContext(ctx);
vm.runInContext('let token = "old";\n' + read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
    + '\n;globalThis.__s = { setupSave, setupSaveQueued, setupStateLine, setupRowHtml, SETUP_QUEUE };', ctx);
const S = ctx.__s;

assert.strictEqual(S.setupStateLine(other), 'Needs the same sign-in at developers.facebook.com as "' + lead.title + '" above: sign in there once for both.');
assert.ok(/One sign-in at developers\.facebook\.com for 2 apps, listed together\./.test(S.setupStateLine(lead)), 'the lead says the sign-in is for both');
assert.ok(S.setupRowHtml(other).includes('Same sign-in'), 'the chip says Same sign-in');

// ── One provider account asked for by two services (main's same_account rule) comes first ──
// Both sign-ups name one provider account (x-owner-row): settleDependents folds the second under the first as
// "Same account", so it is no second lead and no sign-in record is made over it.
const owned = (n, provider) => ns(n.namespace, {}, Object.fromEntries(Object.entries(n.schema.properties).map(([k, p]) => [k, { ...p, 'x-owner-row': provider }])));
const shared = settleDependents(settleAlternatives([...rowsOf('network', owned(network, 'meta')), ...rowsOf('connect', owned(connect, 'meta'))]));
assert.deepStrictEqual(settleSignIns(shared), [], 'one provider account is already one action: no sign-in record on top');
const sharedOther = shared.find((r) => r.after && r.after.why === 'same_account');
assert.ok(sharedOther, 'the second service\'s sign-up is Same account');
assert.strictEqual(sharedOther.sign_in, undefined, 'and keeps main\'s reading');
assert.strictEqual(checklist(shared).counts.actions, 1, 'counted once');
assert.ok(S.setupRowHtml(sharedOther).includes('Same account'), 'the chip still says Same account');
assert.ok(/^Same account as "/.test(S.setupStateLine(sharedOther)), 'and the line still says Same account');
// A lead that is both: its sign-in for two apps and the account another service shares are both said.
const both = { ...lead, shares: [{ id: 'x', title: 'Hetzner token', service_name: 'OpenVibe.Host' }] };
const line = S.setupStateLine(both);
assert.ok(/One sign-in at developers\.facebook\.com for 2 apps, listed together\. The same account also gives: Hetzner token \(OpenVibe\.Host\)\./.test(line), line);

const refused = () => { throw Object.assign(new Error('Confirm it\'s you'), { status: 403, body: { code: 'config.fresh_required' } }); };
const row = { id: 'connect/connect.meta/meta.app_secret', service: 'connect', namespace: 'connect.meta', key: 'meta.app_secret', title: 'Meta app secret', state: 'needed', set: false, hint: null, set_at: null, value: null };
const li = { querySelector: () => el() };
const prepare = async (r, value) => {
    api = async (url, opts) => { calls.push(url); return refused(); };
    await S.setupSave(li, r, { type: 'password', value, focus() {} }, { disabled: false, textContent: 'Save' });
    assert.ok(S.SETUP_QUEUE.has(r.id), 'the refused save waits for the owner\'s confirmation');
};
// Setup as it is when the owner confirms; every write is recorded.
const confirmWith = async (setup) => {
    calls.length = 0; toasts.length = 0;
    api = async (url, opts) => {
        if (url === '/api/admin/setup') { if (setup instanceof Error) throw setup; return setup; }
        calls.push(url);
        return { ok: true };
    };
    await S.setupSaveQueued();
};
const writes = () => calls.filter((u) => u.includes('/secrets/'));

(async () => {
    // Unchanged and fresh: saved.
    await prepare(row, 'secret-one');
    await confirmWith({ rows: [row], services: [] });
    assert.deepStrictEqual(writes(), ['/api/admin/ai/config/connect/connect.meta/secrets/meta.app_secret'], 'a change confirmed while its row is as it was is saved');
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // The row changed while the change waited (the agent or another tab saved a key): it is dropped, never written.
    await prepare(row, 'secret-two');
    await confirmWith({ rows: [{ ...row, state: 'connected', set: true, hint: 'ab12', set_at: '2026-12-23' }], services: [] });
    assert.deepStrictEqual(writes(), [], 'a change prepared for another state of the row is not saved');
    assert.strictEqual(S.SETUP_QUEUE.size, 0, 'and does not wait any more');
    assert.ok(toasts.some(([m]) => /Not saved, because it changed or waited too long since you entered it: Meta app secret\. Enter it again\./.test(m)), 'the page says so');

    // Old: prepared more than 30 minutes ago (the clock moved on), the row unchanged: dropped.
    await prepare(row, 'secret-three');
    S.SETUP_QUEUE.get(row.id).at -= 31 * 60 * 1000;
    await confirmWith({ rows: [row], services: [] });
    assert.deepStrictEqual(writes(), [], 'an old prepared change is not taken as the owner\'s yes');
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // Setup cannot be read again: nothing is saved, and the change still waits.
    await prepare(row, 'secret-four');
    await confirmWith(new Error('Setup could not be read'));
    assert.deepStrictEqual(writes(), [], 'a failed re-read is never read as "nothing changed"');
    assert.strictEqual(S.SETUP_QUEUE.size, 1, 'it still waits');
    assert.ok(toasts.some(([m]) => /nothing was saved/.test(m)));

    // The row is missing because its service did not answer: it cannot be checked, so it is kept, not saved, not dropped.
    await confirmWith({ rows: [], services: [{ service: 'connect', answered: false }] });
    assert.deepStrictEqual(writes(), []);
    assert.strictEqual(S.SETUP_QUEUE.size, 1, 'a row that could not be checked still waits');
    assert.ok(toasts.some(([m]) => /its service did not answer: Meta app secret/.test(m)));

    // The row comes back as the rows its service gave last time (kept_at: main's rule for a service not answering now):
    // an old answer is not the row now, so even one that looks unchanged is not saved; it still waits.
    await confirmWith({ rows: [{ ...row, kept_at: '2026-12-25T00:00:00.000Z' }], services: [{ service: 'connect', answered: false, retry: true, kept_at: '2026-12-25T00:00:00.000Z' }] });
    assert.deepStrictEqual(writes(), [], 'a kept row is never taken as the check');
    assert.strictEqual(S.SETUP_QUEUE.size, 1, 'the change still waits');
    assert.ok(toasts.some(([m]) => /its service did not answer: Meta app secret/.test(m)));

    // The row is gone (its service answered without it): dropped.
    await confirmWith({ rows: [], services: [{ service: 'connect', answered: true }] });
    assert.deepStrictEqual(writes(), []);
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // Two "signed in" messages at once: one pass, one write.
    await prepare(row, 'secret-five');
    calls.length = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    api = async (url) => {
        if (url === '/api/admin/setup') { await gate; return { rows: [row], services: [] }; }
        calls.push(url);
        return { ok: true };
    };
    const a = S.setupSaveQueued();
    const b = S.setupSaveQueued();
    release();
    await Promise.all([a, b]);
    assert.strictEqual(writes().length, 1, 'the same prepared change is written once');

    // The clock was set back after the change was prepared an hour ago: its age is unknown, so it is too old.
    await prepare(row, 'secret-six');
    S.SETUP_QUEUE.get(row.id).at += 60 * 60 * 1000;
    await confirmWith({ rows: [row], services: [] });
    assert.deepStrictEqual(writes(), [], 'a change whose age cannot be known is not saved');
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // The owner saves the row again while the pass reads Setup: the newer value stands and the older one is never sent.
    await prepare(row, 'secret-old');
    const sent = [];
    let readDone;
    const reading = new Promise((r) => { readDone = r; });
    let putDone;
    const putting = new Promise((r) => { putDone = r; });
    api = async (url, opts) => {
        if (url === '/api/admin/setup') { await reading; return { rows: [row], services: [] }; }
        sent.push(opts.body.value);
        if (opts.body.value === 'secret-new') await putting;
        return { ok: true };
    };
    const pass = S.setupSaveQueued();
    const direct = S.setupSave(li, row, { type: 'password', value: 'secret-new', focus() {} }, { disabled: false, textContent: 'Save' });
    readDone();
    await pass;
    putDone();
    await direct;
    assert.deepStrictEqual(sent, ['secret-new'], 'an older prepared change is never sent after the owner saved the row again');
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // Two changes wait; while the first is written, the agent saves the second row: it is checked again before its write
    // and dropped. A state the first write changes (its group's other option turns optional) is not a reason to drop.
    const rowB = { ...row, id: 'connect/connect.meta/meta.app_id', key: 'meta.app_id', title: 'Meta app ID' };
    const rowC = { ...row, id: 'connect/connect.meta/meta.page_token', key: 'meta.page_token', title: 'Meta page token' };
    await prepare(row, 'secret-a');
    await prepare(rowB, 'secret-b');
    await prepare(rowC, 'secret-c');
    calls.length = 0; toasts.length = 0;
    let nowB = rowB, nowC = rowC;
    api = async (url) => {
        if (url === '/api/admin/setup') return { rows: [row, nowB, nowC], services: [] };
        calls.push(url);
        if (url.endsWith('/meta.app_secret')) { nowB = { ...rowB, state: 'connected', set: true, hint: 'zz99', set_at: '2026-12-23' }; nowC = { ...rowC, state: 'optional' }; }
        return { ok: true };
    };
    await S.setupSaveQueued();
    assert.deepStrictEqual(writes(), ['/api/admin/ai/config/connect/connect.meta/secrets/meta.app_secret', '/api/admin/ai/config/connect/connect.meta/secrets/meta.page_token'],
        'the row the agent saved during the pass is not overwritten; the row whose state only moved is still saved');
    assert.ok(toasts.some(([m]) => /Not saved, because it changed .*: Meta app ID\./.test(m)));
    assert.strictEqual(S.SETUP_QUEUE.size, 0);

    // Setup cannot be read again between two writes: the rest is not saved and still waits.
    await prepare(row, 'secret-d');
    await prepare(rowB, 'secret-e');
    calls.length = 0; toasts.length = 0;
    let reads = 0;
    api = async (url) => {
        if (url === '/api/admin/setup') { reads += 1; if (reads > 1) throw new Error('Setup could not be read'); return { rows: [row, rowB], services: [] }; }
        calls.push(url);
        return { ok: true };
    };
    await S.setupSaveQueued();
    assert.deepStrictEqual(writes(), ['/api/admin/ai/config/connect/connect.meta/secrets/meta.app_secret'], 'a failed re-read between writes saves nothing more');
    assert.deepStrictEqual([...S.SETUP_QUEUE.keys()], [rowB.id], 'and the unchecked change still waits');
    assert.ok(toasts.some(([m]) => /Setup could not be read again: Meta app ID\. It still waits\./.test(m)));
    S.SETUP_QUEUE.clear();

    console.log('admin setup sign-in record: dependent OAuth steps share one owner sign-in; an old or changed prepared change is never saved: passed');
})().catch((e) => { console.error(e); process.exit(1); });
