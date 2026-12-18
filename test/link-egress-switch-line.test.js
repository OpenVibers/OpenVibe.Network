'use strict';
/**
 * The Link page initially renders this switch off. Its status follows the saved choice when the page loads and
 * every flip after that. The label distinguishes how your own agents connect from lending browsers to other people.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'egress-settings.js'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'page.js'), 'utf8');

const OFF = "Off: your agents use OpenVibe's internet address, not this computer's.";

function fakePage(saved) {
    const listeners = {};
    const line = { textContent: OFF };
    const enabled = { checked: false, addEventListener: (type, fn) => { listeners[type] = fn; } };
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
    const checkbox = page.match(/<input [^>]*name="enabled"[^>]*>/);
    assert.ok(checkbox && !/\bchecked\b/.test(checkbox[0]), 'first paint is unchecked, before the GET');
    assert.ok(page.includes("<b>Use my computer's internet for my own agents</b>"));
    assert.ok(page.includes('<small data-egress-now>' + OFF + '</small>'));
    assert.ok(page.includes('separate from lending browsers to others'));

    const missing = fakePage({ offline_choice: 'openvibe', monthly_bytes: 20e9, excluded_sites: [] });
    vm.runInContext(src, missing.context);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(missing.enabled.checked, false, 'a missing value remains off');
    assert.strictEqual(missing.line.textContent, OFF);

    const off = fakePage({ egress_via_link: false, offline_choice: 'openvibe', monthly_bytes: 20e9, excluded_sites: [] });
    vm.runInContext(src, off.context);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(off.enabled.checked, false);
    assert.strictEqual(off.line.textContent, OFF, 'a saved Off reads Off');

    off.enabled.checked = true;
    off.listeners.change();
    assert.strictEqual(off.line.textContent, 'On: while this computer is on, your agents browse from its internet.', 'flipping it on reads On');
    off.enabled.checked = false;
    off.listeners.change();
    assert.match(off.line.textContent, /^Off:/, 'and back');

    const on = fakePage({ egress_via_link: true, offline_choice: 'wait', monthly_bytes: 5e9, excluded_sites: ['bank.example'] });
    vm.runInContext(src, on.context);
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(on.enabled.checked, true, 'a saved On stays checked');
    assert.match(on.line.textContent, /^On:/, 'a saved On reads On');

    console.log('ok link-egress-switch-line');
})().catch((e) => { console.error(e); process.exit(1); });
