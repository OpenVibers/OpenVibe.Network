'use strict';
// Setup's shared owner sign-in and the confirm queue, against the review of 12-28 (plan new 381):
//   1. Confirming the queue writes only what waited when the owner confirmed: a change prepared while Setup is read
//      again is not part of that yes, and still waits.
//   2. The record forms with the real schemas: Network's own sign-in apps (server/auth/providers/config.js, which name no
//      x-required-for, so they are Optional) and Connect's sign-in apps (OpenVibe.Connect server/settings.js, a group of
//      alternatives). An Optional app at the console of a Needed one is listed under it; it is never counted.
//   3. Another app at the same console keeps its own "The provider has a problem" button: its approval can wait alone.
//   4. A key rotated the same day to one with the same last characters is another value: a change queued for the old
//      one is dropped, never written over the newer key.
//   node test/admin-setup-sign-in-review.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { keyRow, settleAlternatives, settleDependents, settleSignIns, checklist } = require('../server/admin/setup');
const signIn = require('../server/auth/providers/config');

// ── 2. The record with the real schemas ──
// Network's own sign-in settings, as Setup reads them.
const network = { namespace: 'network.signin', values: {}, schema: signIn.schemaFor('https://openvibe.network') };
// Connect's sign-in apps, built the way OpenVibe.Connect's server/settings.js builds them (field()).
const CONNECT = [
    ['twitch', 'Twitch', 'https://dev.twitch.tv/console/apps'],
    ['google', 'Google', 'https://console.cloud.google.com/apis/credentials'],
    ['linear', 'Linear', 'https://linear.app/settings/api/applications'],
    ['notion', 'Notion', 'https://www.notion.so/my-integrations'],
    ['meta', 'Meta', 'https://developers.facebook.com/apps/'],
    ['twilio', 'Twilio', 'https://console.twilio.com/us1/account/keys-credentials/api-keys'],
];
const connectProps = {};
for (const [id, label, at] of CONNECT) {
    for (const kind of ['id', 'secret']) {
        connectProps[`${id}_client_${kind}`] = {
            type: 'string', title: `${label} client ${kind === 'secret' ? 'secret' : 'ID'}`, 'x-group': 'Sign-in apps',
            'x-owner-input': { group: 'sign-in-apps', unlocks: `${label} for agents`, get_it_at: at, get_it_how: 'x', test: true },
            'x-required-for': `${label} sign-in`,
        };
    }
}
const rowsOf = (service, ns) => Object.entries(ns.schema.properties).filter(([, p]) => p['x-owner-input']).map(([k, p]) => keyRow(service, ns, k, p, new Map()));
const build = (connectValues) => settleDependents(settleAlternatives([
    ...rowsOf('network', network), ...rowsOf('connect', { namespace: 'connect.signin_apps', values: connectValues, schema: { properties: connectProps } }),
]));
const FB_ID = 'network/network.signin/facebook.client_id';
const FB_SECRET = 'network/network.signin/facebook.client_secret';

// The owner started Connect's Meta app (its client ID saved): its secret is the one Needed step at developers.facebook.com.
const started = { meta_client_id: '1234567890' };
const plain = checklist(build(started));
const rows = build(started);
const records = settleSignIns(rows);
const by = (id) => rows.find((r) => r.id === id);
assert.strictEqual(by(FB_ID).state, 'optional', 'Network\'s Facebook app is Optional with its real schema');
const fb = records.find((x) => x.host === 'developers.facebook.com');
assert.ok(fb, 'the Facebook/Meta pair forms one sign-in record with the real schemas');
assert.strictEqual(fb.lead, 'connect/connect.signin_apps/meta_client_secret', 'the Needed Meta step leads it');
assert.ok(fb.rows.includes(FB_ID) && fb.rows.includes(FB_SECRET), 'Network\'s Facebook keys point at it');
assert.strictEqual(by(FB_ID).sign_in, fb.id);
assert.deepStrictEqual(by(FB_ID).after, { id: fb.lead, title: 'Meta client secret', why: 'same_sign_in' }, 'listed under the Meta step');
assert.strictEqual(by(FB_SECRET).after.why, 'same_setup', 'its secret comes with its client id');
assert.strictEqual(by(fb.lead).sign_in_steps, 2, 'one sign-in for two apps');
assert.strictEqual(by(FB_ID).state, 'optional', 'still Optional: the record does not make it Needed');
const list = checklist(rows);
assert.deepStrictEqual(list.counts, plain.counts, 'the record changes no count: an Optional app is never an action');
const order = list.rows.map((r) => r.id);
assert.ok(order.indexOf(FB_ID) > order.indexOf(fb.lead), 'drawn under the Meta step');
// Where nothing at a console is Needed (Connect's Meta waits as an alternative), no record is made there.
const fresh = build({});
const freshRecords = settleSignIns(fresh);
assert.ok(!freshRecords.some((x) => x.host === 'developers.facebook.com'), 'two Optional apps make no record');
assert.ok(fresh.filter((r) => r.id.startsWith('network/network.signin/facebook.')).every((r) => r.sign_in === undefined && r.after === undefined));
// Connect's first option (Twitch) is Needed: Network's Twitch app is made with the same sign-in.
const tw = freshRecords.find((x) => x.host === 'dev.twitch.tv');
assert.ok(tw && tw.rows.includes('network/network.signin/twitch.client_id'), 'Twitch: one sign-in record with the real schemas');

// ── 4. A same-day rotation to a key with the same last characters is another value ──
const secretNs = (fingerprint, setAt) => ({
    namespace: 'connect.signin_apps', schema: { properties: connectProps },
    values: { meta_client_secret: { redacted: true, fingerprint, hint: 'ab12' } },
    secret_markers: { meta_client_secret: { hint: 'ab12', set_at: setAt, fingerprint } },
});
const SECRET_PROP = { ...connectProps.meta_client_secret, 'x-owner-input': { ...connectProps.meta_client_secret['x-owner-input'], test: false } };
const keyOf = (n) => JSON.parse(JSON.stringify(keyRow('connect', n, 'meta_client_secret', SECRET_PROP, new Map())));
const FP_OLD = 'a'.repeat(64);
const FP_NEW = 'b'.repeat(64);
const before = keyOf(secretNs(FP_OLD, '2026-12-27T09:00:00.000Z'));
const after = keyOf(secretNs(FP_NEW, '2026-12-27T15:30:00.000Z'));
assert.strictEqual(before.hint, after.hint, 'the same last characters');
assert.strictEqual(before.set_at, after.set_at, 'the same day');
assert.strictEqual(before.state, after.state);
assert.ok(typeof before.version === 'string' && before.version.length >= 16, 'a set key carries its version');
assert.notStrictEqual(before.version, after.version, 'the rotated key is another version');
assert.strictEqual(keyOf(secretNs(FP_OLD, '2026-12-27T09:00:00.000Z')).version, before.version, 'the same saved key keeps its version');
assert.ok(!JSON.stringify(before).includes(FP_OLD.slice(0, 16)), 'the version is not the fingerprint');
assert.strictEqual(keyOf({ ...secretNs(FP_OLD, null), values: {}, secret_markers: {} }).version, null, 'an unset key has none');

// ── The page ──
const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const el = () => ({
    hidden: true, textContent: '', className: '', children: [], dataset: {}, setAttribute() {}, addEventListener() {},
    replaceChildren(...c) { this.children = c; }, append(...c) { this.children.push(...c); }, scrollIntoView() {}, querySelector() { return el(); },
});
const storage = { getItem: () => null, setItem() {}, removeItem() {} };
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
    + '\n;globalThis.__s = { setupSave, setupSaveQueued, setupStateLine, setupProblemButtons, SETUP_QUEUE };', ctx);
const S = ctx.__s;

// 2, on the page: the lead says the sign-in is for both apps; the Optional app says what the sign-in gives it.
const plainRows = JSON.parse(JSON.stringify(rows));
const pg = (id) => plainRows.find((r) => r.id === id);
assert.ok(/One sign-in at developers\.facebook\.com for 2 apps, listed together\./.test(S.setupStateLine(pg(fb.lead))), S.setupStateLine(pg(fb.lead)));
assert.strictEqual(S.setupStateLine(pg(FB_ID)), 'Nothing waits on it. If you want it too, the same sign-in at developers.facebook.com as "Meta client secret" above makes it.');

// 3. The provider-problem button on the other app at the same console, never on a key of one sign-up.
const buttons = (row) => { const box = el(); S.setupProblemButtons(box, row); return box.children.flatMap((c) => c.children).map((b) => b.dataset.act); };
const lead = { id: 'connect/connect.signin_apps/meta_client_id', kind: 'key', state: 'needed', title: 'Meta client ID' };
const otherApp = { id: 'network/network.signin/facebook.client_id', kind: 'key', state: 'needed', after: { id: lead.id, title: lead.title, why: 'same_sign_in' } };
const sameSetup = { id: 'connect/connect.signin_apps/meta_client_secret', kind: 'key', state: 'needed', after: { id: lead.id, title: lead.title, why: 'same_setup' } };
assert.deepStrictEqual(buttons(lead), ['problem']);
assert.deepStrictEqual(buttons(otherApp), ['problem'], 'another app at the same console can note its own provider problem');
assert.deepStrictEqual(buttons({ ...otherApp, state: 'provider', problem: { kind: 'waiting_approval', label: 'x', since: '2026-12-27', days: 0, stale: false } }), ['problem-clear', 'problem'],
    'and clear or change it');
assert.deepStrictEqual(buttons(sameSetup), [], 'a key of one sign-up is noted on its lead, as before');

const refused = () => { throw Object.assign(new Error('Confirm it\'s you'), { status: 403, body: { code: 'config.fresh_required' } }); };
const li = { querySelector: () => el() };
const input = (value) => ({ type: 'password', value, focus() {} });
const button = () => ({ disabled: false, textContent: 'Save' });
const prepare = async (r, value) => {
    api = async () => refused();
    await S.setupSave(li, r, input(value), button());
    assert.ok(S.SETUP_QUEUE.has(r.id), 'the refused save waits for the owner\'s confirmation');
};
const rowA = { id: 'connect/connect.signin_apps/meta_client_secret', service: 'connect', namespace: 'connect.signin_apps', key: 'meta_client_secret', title: 'Meta client secret', state: 'needed', set: false, hint: null, set_at: null, value: null, version: null };
const rowB = { ...rowA, id: 'connect/connect.signin_apps/twitch_client_secret', key: 'twitch_client_secret', title: 'Twitch client secret' };

(async () => {
    // 1. B is prepared while the pass reads Setup again: only A, which the owner confirmed, is written; B still waits.
    await prepare(rowA, 'secret-a');
    const writes = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    let reading = true;
    api = async (url, opts) => {
        if (url === '/api/admin/setup') { await gate; return { rows: [rowA, rowB], services: [] }; }
        if (reading) return refused();   // B's own save, made during the read, waits for a confirmation
        writes.push([url, opts.body.value]);
        return { ok: true };
    };
    const pass = S.setupSaveQueued();
    await S.setupSave(li, rowB, input('secret-b'), button());
    assert.ok(S.SETUP_QUEUE.has(rowB.id), 'B joined the queue during the read');
    reading = false;
    release();
    await pass;
    assert.deepStrictEqual(writes, [['/api/admin/ai/config/connect/connect.signin_apps/secrets/meta_client_secret', 'secret-a']],
        'confirming A does not write B, which joined during the read');
    assert.deepStrictEqual([...S.SETUP_QUEUE.keys()], [rowB.id], 'B still waits for its own confirmation');
    S.SETUP_QUEUE.clear();

    // 4, on the page: a replacement queued for the key as it was is dropped when another tab rotated it the same day to
    // one with the same last characters; the same key as before is still saved.
    const seen = { ...rowA, ...before, id: rowA.id, service: 'connect', namespace: 'connect.signin_apps', title: 'Meta client secret' };
    const confirmWith = async (now) => {
        writes.length = 0; toasts.length = 0;
        api = async (url, opts) => {
            if (url === '/api/admin/setup') return { rows: [now], services: [] };
            writes.push([url, opts.body.value]);
            return { ok: true };
        };
        await S.setupSaveQueued();
    };
    await prepare(seen, 'replacement-1');
    await confirmWith({ ...seen, version: after.version });
    assert.deepStrictEqual(writes, [], 'the newer key with the same hint and day is not overwritten');
    assert.strictEqual(S.SETUP_QUEUE.size, 0, 'the old replacement does not wait any more');
    assert.ok(toasts.some(([m]) => /Not saved, because it changed or waited too long since you entered it: Meta client secret\. Enter it again\./.test(m)));
    await prepare(seen, 'replacement-2');
    await confirmWith(seen);
    assert.deepStrictEqual(writes.map((w) => w[1]), ['replacement-2'], 'the key as it was is replaced');

    console.log('admin setup sign-in review: the queue is the one confirmed, the real schemas form the record, each app keeps its note, a rotation is seen: passed');
})().catch((e) => { console.error(e); process.exit(1); });
