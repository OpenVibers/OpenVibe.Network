'use strict';
// Plan 35, "Show which saved provider setting was tested" (owner audit 12-08: a test passed on the server's settings
// file key while the key saved in Setup was refused). The guided setup's "Test Decisions now" (/admin/guide,
// public/js/admin/guide.js) used to say only "Saved. The recommended setting is on." Now the Decisions card shows the
// step test's answer: which saved value was tested and its revision, what the provider said, routing now, the saved
// and the staged revision. The real page scripts run here on a small fake DOM, with OpenVibe.AI's answers stubbed at api().
//   node test/admin-guide-step-test.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

class Node {
    constructor(tag) { this.tag = tag; this.children = []; this.attrs = {}; this.className = ''; this.on = {}; this.disabled = false; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...k) { for (const c of k) this.children.push(typeof c === 'string' ? { text: c } : c); }
    replaceChildren(...k) { this.children = []; this.append(...k); }
    addEventListener(t, f) { this.on[t] = f; }
    focus() {}
    get textContent() { return this.children.map((c) => (c instanceof Node ? c.textContent : c.text)).join(' ').replace(/\s+/g, ' ').trim(); }
    all(pred, out = []) { if (pred(this)) out.push(this); for (const c of this.children) if (c instanceof Node) c.all(pred, out); return out; }
    querySelectorAll() { return []; }
}
const box = new Node('div');
const toasts = [];
let aiReady = false;
let testAnswer = null;      // () => a value or a thrown error (or a promise of one)
const calls = [];
const ctx = {
    console, window: {}, location: { hash: '#decisions' }, history: { replaceState() {} },
    toast(msg, type) { toasts.push([msg, type]); },
    esc: (s) => String(s ?? ''),
    document: {
        createElement: (t) => new Node(t), getElementById: (id) => (id === 'guide-content' ? box : null),
        querySelector: (sel) => (sel === '.guide-card' ? card() : null), querySelectorAll: () => [], addEventListener() {},
    },
    api: async (p, o) => {
        calls.push([p, o && o.method]);
        if (p === '/api/admin/setup') return { services: [], groups: [], rows: [] };
        if (p === '/api/admin/ai/setup') return { steps: [{ id: 'decide', name: 'Decisions', route: 'decide', current: { provider: 'gemini', model: 'gemini-flash' }, ready: aiReady }] };
        if (p === '/api/v1/machines') return { machines: [] };
        if (p === '/api/admin/guide') return { skipped: [], seen: ['welcome'] };
        if (p === '/api/admin/ai/setup/test/decide') return testAnswer();
        throw new Error('unexpected ' + p);
    },
};
vm.createContext(ctx);
for (const f of ['ai-setup.js', 'guide-rules.js', 'guide.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', f), 'utf8'), ctx, { filename: f });
vm.runInContext('globalThis.__g = { loadGuide, guideGo, at: () => guideAt };', ctx);
const G = ctx.__g;
function card() { return box.all((n) => n.className === 'guide-card')[0]; }
const cardText = () => card().textContent;
const applyButton = () => card().all((n) => /guide-apply/.test(n.className))[0];
const problem = (status, body) => Object.assign(new Error(body.error), { status, body });
async function pressTest() { const b = applyButton(); assert.ok(b, 'the card offers "Test Decisions now"'); await b.on.click(); }

(async () => {
    await G.loadGuide();
    assert.strictEqual(G.at(), 'decisions');
    assert.match(cardText(), /Test Decisions now/);

    // A good key saved in Setup: its revision, accepted, available, in use, and a staged revision apart.
    testAnswer = () => { aiReady = true; return { ok: true, provider: 'gemini', model: 'gemini-flash', latency_ms: 140, tested: { source: 'vault', revision: 7 }, authorization: 'accepted',
        availability: { state: 'available', reason: null }, setup: { active_revision: 9, current: { revision: 7, value: 'in_use' }, staged: { revision: 10 } } }; };
    await pressTest();
    assert.ok(calls.some(([p, m]) => p === '/api/admin/ai/setup/test/decide' && m === 'POST'));
    let t = cardText();
    assert.match(t, /It works/);
    assert.match(t, /Tested The key saved in Setup, revision 7/);
    assert.match(t, /Provider said Accepted/);
    assert.match(t, /Routing now Available/);
    assert.match(t, /Saved in Setup In use, revision 7/);
    assert.match(t, /Staged Revision 10: not in use and not tested/);
    assert.ok(!applyButton(), 'read again: Decisions is ready, and the answer stays on its card');
    assert.deepStrictEqual(toasts.pop(), ['It works', 'success']);
    assert.ok(!toasts.some(([m]) => /recommended setting is on/.test(m)), 'a test is not told as a saved setting');
    const facts = card().all((n) => n.className === 'guide-test is-ok')[0];
    assert.strictEqual(facts.attrs.role, 'status');

    // Read everything again: an old answer is not kept.
    await G.loadGuide();
    assert.doesNotMatch(cardText(), /Provider said/);
    aiReady = false;
    await G.loadGuide();

    // It answered through another provider while the saved key was refused: not "It works".
    testAnswer = () => ({ ok: true, provider: 'cheap-structured', model: 'mini', tested: { source: 'vault', revision: 8 }, authorization: 'refused',
        availability: { state: 'limited', reason: 'Two models are paused <after failures>' }, setup: { active_revision: 8, current: { revision: 8, value: 'in_use' }, staged: null } });
    await pressTest();
    t = cardText();
    assert.match(t, /It answered, but the key was refused/);
    assert.doesNotMatch(t, /It works/);
    assert.match(t, /Tested The key saved in Setup, revision 8/);
    assert.match(t, /Provider said Refused/);
    assert.match(t, /Routing now Limited: Two models are paused <after failures>/, 'AI\'s reason, as text');
    assert.doesNotMatch(t, /Staged/);
    assert.deepStrictEqual(toasts.pop(), ['It answered, but the key was refused', 'error']);

    // The saved key does not open: 409 setup.key_locked, nothing sent.
    testAnswer = () => { throw problem(409, { error: 'The key saved in Setup does not open. Enter it again.', code: 'setup.key_locked',
        tested: { source: null, revision: null }, setup: { active_revision: 8, current: { revision: 8, value: 'locked' }, staged: null } }); };
    await pressTest();
    t = cardText();
    assert.match(t, /Key locked The key saved in Setup does not open\. Enter it again\./);
    assert.match(t, /Tested Nothing: no key was sent/);
    assert.match(t, /Saved in Setup Key locked \(revision 8\): it does not open/);
    assert.deepStrictEqual(toasts.pop(), ['Key locked', 'error']);

    // The settings file key, not the saved one, and the provider gave no verdict.
    testAnswer = () => ({ ok: true, provider: 'gemini', tested: { source: 'env', revision: null }, authorization: 'unproven', availability: { state: 'available' }, setup: { current: { revision: null, value: 'not_saved' } } });
    await pressTest();
    t = cardText();
    assert.match(t, /It answered, but the key is not proven/);
    assert.match(t, /Tested The server settings file key, not one saved in Setup/);
    assert.match(t, /Saved in Setup No key saved/);
    assert.strictEqual(toasts.pop()[1], 'warning');

    // An AI from before plan 35: no such fields, so the card claims nothing beyond "It answered".
    testAnswer = () => ({ ok: true, provider: 'gemini', model: 'gemini-flash' });
    await pressTest();
    t = cardText();
    assert.match(t, /It answered gemini · gemini-flash/);
    assert.doesNotMatch(t, /It works|Tested|Provider said/);

    // Late: the owner opens another step while the test waits; the answer is not drawn there, and waits on Decisions.
    let release;
    testAnswer = () => new Promise((res) => { release = () => res({ ok: true, provider: 'gemini', tested: { source: 'vault', revision: 11 }, authorization: 'accepted', availability: { state: 'available' }, setup: { current: { revision: 11, value: 'in_use' } } }); });
    const sent = calls.filter(([p]) => p === '/api/admin/ai/setup/test/decide').length;
    const button = applyButton();
    const pending = button.on.click();
    await new Promise((r) => setImmediate(r));
    await button.on.click();   // pressed twice: one request
    assert.strictEqual(calls.filter(([p]) => p === '/api/admin/ai/setup/test/decide').length, sent + 1);
    G.guideGo('credits');
    release();
    await pending;
    assert.strictEqual(G.at(), 'credits');
    assert.doesNotMatch(cardText(), /revision 11|Provider said/);
    G.guideGo('decisions');
    assert.match(cardText(), /Tested The key saved in Setup, revision 11/);

    // pending-reread: "Read everything again" while a test waits clears the answer, and the late answer does not put
    // it (or an older one) back.
    testAnswer = () => new Promise((res) => { release = () => res({ ok: true, provider: 'gemini', tested: { source: 'vault', revision: 12 }, authorization: 'accepted', availability: { state: 'available' }, setup: { current: { revision: 12, value: 'in_use' } } }); });
    const late = applyButton().on.click();
    await new Promise((r) => setImmediate(r));
    vm.runInContext('globalThis.__last = guideModel.steps[guideModel.steps.length - 1].id;', ctx);
    G.guideGo(ctx.__last);
    const readAll = card().all((n) => n.tag === 'button' && /Read everything again/.test(n.textContent))[0];
    assert.ok(readAll, 'the last step offers "Read everything again"');
    await readAll.on.click();
    assert.strictEqual(G.at(), 'decisions');
    assert.doesNotMatch(cardText(), /Provider said|revision 1[12]/, 'the reset cleared the answer');
    release();
    await late;
    assert.doesNotMatch(cardText(), /Provider said|revision 1[12]/, 'the late answer does not restore the cleared receipt');
    G.guideGo('credits');
    G.guideGo('decisions');
    assert.doesNotMatch(cardText(), /Provider said|revision 1[12]/, 'nor when the step is opened again');

    console.log('admin-guide-step-test: the guide\'s step test names the tested revision, the provider\'s answer, routing and the saved and staged values');
})().catch((e) => { console.error(e); process.exit(1); });
