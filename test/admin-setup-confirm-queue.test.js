'use strict';
// Prepare, then confirm (12-06, the owner: the admin's "Confirm it's you" is his alone). A Setup save refused for want of
// a fresh sign-in waits in the page's memory, the bar names what waits, and one confirmation saves them all; the key is
// never written to any storage and the field is cleared at once.
//   node test/admin-setup-confirm-queue.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'public', 'js', 'admin');
const read = (f) => fs.readFileSync(path.join(dir, f), 'utf8');
const el = () => ({
    hidden: true, textContent: '', className: '', children: [], dataset: {}, setAttribute() {}, addEventListener(t, f) { this.on = f; },
    replaceChildren(...c) { this.children = c; }, append(...c) { this.children.push(...c); }, scrollIntoView() {}, querySelector() { return el(); },
});
const bar = el();
const stored = [];
const storage = { getItem: () => null, setItem: (k, v) => stored.push(String(v)), removeItem() {} };
let mode = 'fresh';
const calls = [];
const toasts = [];
let setupRows = [];
const ctx = {
    esc: (s) => String(s ?? ''), timeAgo: () => '', currentUser: null, console, CSS: { escape: (s) => s },
    document: { addEventListener() {}, getElementById: (id) => (id === 'setup-fresh' ? bar : null), createElement: el, querySelector: () => null },
    location: { hash: '', origin: 'https://openvibe.network' },
    window: { open: () => null, addEventListener() {}, removeEventListener() {}, localStorage: storage },
    localStorage: storage, sessionStorage: storage, setInterval: () => 0, clearInterval() {},
    toast: (m, t) => toasts.push([m, t]), loadSetup: async () => {},
    api: async (url, opts) => {
        // the pass reads Setup again first (plan new 381): the rows are as they were when the change was prepared
        if (url === '/api/admin/setup') return { rows: setupRows };
        calls.push({ url, body: opts && opts.body });
        if (mode === 'fresh') throw Object.assign(new Error('Confirm it\'s you'), { status: 403, body: { code: 'config.fresh_required' } });
        return { ok: true };
    },
};
vm.createContext(ctx);
vm.runInContext('let token = "old";\n' + read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
    + '\n;globalThis.__s = { setupSave, setupSaveQueued, SETUP_QUEUE };', ctx);
const S = ctx.__s;
const textOf = (c) => (typeof c === 'string' ? c : (c.textContent || '') + (c.children || []).map(textOf).join(''));
const barText = () => bar.children.map(textOf).join('');

(async () => {
    const result = el();
    const li = { querySelector: () => result };
    const row = { id: 'connect.porkbun.api_key', service: 'connect', namespace: 'connect.porkbun', key: 'api_key', title: 'Porkbun API key' };
    const input = { type: 'password', value: 'pk1_sentinel_value', focus() {} };
    await S.setupSave(li, row, input, { disabled: false, textContent: 'Save' });
    assert.strictEqual(input.value, '', 'the field is cleared at once');
    assert.strictEqual(S.SETUP_QUEUE.size, 1, 'the refused save waits');
    assert.ok(/1 change is ready: Porkbun API key/.test(barText()), 'the bar names what waits');
    assert.strictEqual(bar.hidden, false, 'the bar shows');
    assert.ok(/saves when you confirm/.test(result.textContent), 'the row says it waits');

    const row2 = { id: 'connect.porkbun.secret', service: 'connect', namespace: 'connect.porkbun', key: 'secret_api_key', title: 'Porkbun secret API key' };
    setupRows = [row, row2];
    await S.setupSave(li, row2, { type: 'password', value: 'sk1_sentinel_value', focus() {} }, { disabled: false, textContent: 'Save' });
    assert.strictEqual(S.SETUP_QUEUE.size, 2);
    assert.ok(/2 changes are ready/.test(barText()) && /Confirm and save all 2/.test(barText()), 'one button for both');

    mode = 'ok';
    calls.length = 0;
    await S.setupSaveQueued();
    assert.strictEqual(S.SETUP_QUEUE.size, 0, 'everything that waited is saved');
    assert.deepStrictEqual(calls.map((c) => c.url), [
        '/api/admin/ai/config/connect/connect.porkbun/secrets/api_key',
        '/api/admin/ai/config/connect/connect.porkbun/secrets/secret_api_key',
    ]);
    assert.strictEqual(calls[0].body.value, 'pk1_sentinel_value');
    assert.ok(toasts.some(([m]) => m === '2 saved'), 'one toast for the pass');
    assert.ok(!stored.some((v) => v.includes('sentinel')), 'a waiting key is never written to storage');
    // One row still refused as not fresh (2026-12-06: it stopped the whole pass silently): the rest save, it waits, and
    // the page says so.
    mode = 'fresh';
    await S.setupSave(li, row, { type: 'password', value: 'pk1_second', focus() {} }, { disabled: false, textContent: 'Save' });
    await S.setupSave(li, row2, { type: 'password', value: 'sk1_second', focus() {} }, { disabled: false, textContent: 'Save' });
    const realApi = ctx.api;
    ctx.api = async (url, opts) => {
        if (url === '/api/admin/setup') return { rows: setupRows };
        calls.push({ url, body: opts && opts.body });
        if (/\/secrets\/api_key$/.test(url)) throw Object.assign(new Error('Confirm it\'s you'), { status: 403, body: { code: 'config.fresh_required' } });
        return { ok: true };
    };
    vm.runInContext('api = globalThis.api;', ctx);
    toasts.length = 0; calls.length = 0;
    await S.setupSaveQueued();
    assert.strictEqual(calls.length, 2, 'the row after a refused one is still tried');
    assert.strictEqual(S.SETUP_QUEUE.size, 1, 'only the refused row waits');
    assert.ok(toasts.some(([m]) => /Still waiting for you to confirm: Porkbun API key/.test(m)), 'and the page says what still waits');
    ctx.api = realApi;
    console.log('admin setup confirm queue: refused saves wait in memory, one confirmation saves them all, a refused row never stops the rest: passed');
})().catch((e) => { console.error(e); process.exit(1); });
