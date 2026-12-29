'use strict';
/**
 * Link Send: the relay now answers `withdrawn` for an item the sender took back (DELETE /api/v1/me/nodes/send/:id).
 * The openvibe.link page lists its own outbox every five seconds, and a state it had no words for read as the
 * pending line, "Waiting for <machine> to accept", for an item that will never arrive. This runs the page's real
 * script (server/link/send.js, its Locker import left out) against a stubbed outbox and reads the line it draws.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'send.js'), 'utf8')
    .replace(/^import \{ locker \} from '\/locker\.mjs';$/m, 'const locker = {};');
assert.ok(!/^import /m.test(src), 'the page script has no other import');

function fakePage(items) {
    const drawn = [];
    const delivery = { replaceChildren: (...nodes) => { drawn.splice(0, drawn.length, ...nodes.map((n) => n.textContent)); } };
    const node = () => ({ textContent: '', hidden: false, addEventListener: () => {}, querySelector: () => null, classList: { toggle() {}, add() {}, remove() {} } });
    const select = { value: '', options: [], replaceChildren() {}, add() {} };
    const status = node();
    const form = {
        elements: { machine: select, file: { files: [], value: '', addEventListener: () => {} }, text: { value: '' } },
        querySelector: (sel) => (sel === '[data-send-status]' ? status : null),
        addEventListener: () => {},
    };
    const document = {
        querySelector: (sel) => (sel === '[data-link-send]' ? form : sel === '[data-send-delivery]' ? delivery : null),
        getElementById: () => null,
        createElement: () => node(),
    };
    const fetch = async (url) => {
        if (url === '/auth/me') return { ok: false, status: 401, json: async () => ({}) };
        if (url === '/api/v1/me/nodes/send') return { ok: true, status: 200, json: async () => ({ items }) };
        return { ok: false, status: 404, json: async () => ({}) };
    };
    class Option { constructor(text, value) { this.text = text; this.value = value; } }
    return { drawn, context: vm.createContext({ document, fetch, Option, Error, JSON, Date, Math, Number, Array, setInterval: () => 0, setTimeout: () => 0 }) };
}

(async () => {
    const at = new Date().toISOString();
    const page = fakePage([
        { id: 'snd_a', target_name: 'Desk', bytes: 0, state: 'withdrawn', created_at: at },
        { id: 'snd_b', target_name: 'Desk', bytes: 2048, state: 'pending', created_at: at },
    ]);
    vm.runInContext(src, page.context);
    for (let i = 0; i < 5 && page.drawn.length < 2; i++) await new Promise((r) => setImmediate(r));
    assert.equal(page.drawn.length, 2, 'the page drew its two items');
    assert.match(page.drawn[0], /^You withdrew it; Desk will not receive it · /, 'a withdrawn item says so');
    assert.doesNotMatch(page.drawn[0], /Waiting/, 'and is not shown as still waiting');
    assert.match(page.drawn[1], /^Waiting for Desk to accept · 2 KB/, 'a waiting item still reads as waiting');
    console.log('ok link-send-page-withdrawn');
})().catch((e) => { console.error(e); process.exit(1); });
