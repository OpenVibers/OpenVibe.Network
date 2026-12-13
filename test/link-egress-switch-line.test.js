'use strict';
/**
 * 12-13: on the Link page the line under "Use my computer's internet" always read "Off: your agents always use
 * OpenVibe's address." while the switch was on, and a QA pass took it for the state. The line now follows the switch:
 * the saved setting when the page loads, and every flip after that.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'egress-settings.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'page.js'), 'utf8');

function fakePage(saved) {
    const listeners = {};
    const line = { textContent: 'On: while this computer is on, your agents browse from its internet.' };
    const enabled = { checked: true, addEventListener: (type, fn) => { listeners[type] = fn; } };
    const form = {
        elements: { enabled, offline: { value: '' }, cap: { value: '' }, sites: { value: '' } },
        querySelector: (sel) => (sel === '[data-egress-now]' ? line : sel === '[data-egress-status]' ? { textContent: '' } : null),
        addEventListener: () => {},
    };
    const document = { querySelector: (sel) => (sel === '[data-egress-settings]' ? form : null) };
    const fetch = async () => ({ ok: true, json: async () => saved });
    return { line, enabled, listeners, context: vm.createContext({ document, fetch, Error }) };
}

(async () => {
    assert.ok(page.includes('<small data-egress-now>On: while this computer is on, your agents browse from its internet.</small>'),
        'the page starts with the On line, as the switch starts on');
    assert.ok(!page.includes("<small>Off: your agents always use OpenVibe's address.</small>"), 'the fixed Off line is gone');

    const off = fakePage({ egress_via_link: false, offline_choice: 'openvibe', monthly_bytes: 20e9, excluded_sites: [] });
    vm.runInContext(src, off.context);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(off.enabled.checked, false);
    assert.strictEqual(off.line.textContent, "Off: your agents always use OpenVibe's address.", 'a saved Off reads Off');

    off.enabled.checked = true;
    off.listeners.change();
    assert.strictEqual(off.line.textContent, 'On: while this computer is on, your agents browse from its internet.', 'flipping it on reads On');
    off.enabled.checked = false;
    off.listeners.change();
    assert.match(off.line.textContent, /^Off:/, 'and back');

    const on = fakePage({ egress_via_link: true, offline_choice: 'wait', monthly_bytes: 5e9, excluded_sites: ['bank.example'] });
    vm.runInContext(src, on.context);
    await new Promise((r) => setImmediate(r));
    assert.match(on.line.textContent, /^On:/, 'a saved On reads On');

    console.log('ok link-egress-switch-line');
})().catch((e) => { console.error(e); process.exit(1); });
