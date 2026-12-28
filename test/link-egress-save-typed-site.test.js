'use strict';
/**
 * 12-24 (the owner's audit): on openvibe.link, Save browsing settings with "mybank" in the site box keeps the warning
 * "Type a site like mybank.com." and sends nothing, so the page never says "saved" while that site has no rule.
 * A real site in the box is added and saved with the rest.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'link', 'egress-settings.js'), 'utf8');

function el() {
    return {
        textContent: '', innerHTML: '', className: '', dataset: {}, children: [],
        setAttribute() {}, addEventListener() {}, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; },
        querySelector: () => null, focus() { this.focused = true; },
    };
}

function fakePage(saved) {
    const status = el();
    const list = el();
    const site = { value: '', focus() { site.focused = true; }, addEventListener() {} };
    let submit = null;
    const form = {
        elements: { enabled: { checked: true, addEventListener() {} }, offline: { value: '' }, cap: { value: '' }, site },
        querySelector: (sel) => (sel === '[data-egress-status]' ? status : sel === '[data-rules]' ? list : null),
        querySelectorAll: () => [],
        addEventListener: (type, fn) => { if (type === 'submit') submit = fn; },
    };
    const document = { querySelector: (sel) => (sel === '[data-egress-settings]' ? form : null), createElement: el };
    const puts = [];
    const fetch = async (url, opts = {}) => {
        if (opts.method === 'PUT') { puts.push(JSON.parse(opts.body)); return { ok: true, json: async () => ({}) }; }
        return { ok: true, json: async () => saved };
    };
    const context = vm.createContext({ document, fetch, Error, JSON, window: {}, setTimeout });
    vm.runInContext(src, context);
    return { status, site, puts, submit: () => submit({ preventDefault() {} }) };
}

(async () => {
    const saved = { egress_via_link: true, offline_choice: 'openvibe', monthly_bytes: 20e9, excluded_sites: ['shop.example'], site_routes: [], machines: [] };

    // Not a site: the warning stays and nothing is sent.
    const bad = fakePage(saved);
    await new Promise((r) => setImmediate(r));
    bad.site.value = 'mybank';
    await bad.submit();
    assert.strictEqual(bad.puts.length, 0, 'nothing is saved while the box holds something that is not a site');
    assert.strictEqual(bad.status.textContent, 'Type a site like mybank.com.', 'the warning stays');
    assert.strictEqual(bad.site.value, 'mybank', 'what was typed stays in the box to fix');
    assert.ok(bad.site.focused, 'the box has the focus');

    // Fixed: the site is added and saved with the old rules, and the page says so.
    bad.site.value = 'mybank.com';
    await bad.submit();
    assert.strictEqual(bad.puts.length, 1);
    assert.deepStrictEqual(bad.puts[0].site_routes, [{ site: 'mybank.com', via: 'home' }], 'the new site has its own rule');
    assert.deepStrictEqual(bad.puts[0].excluded_sites, ['shop.example'], 'the saved rules are kept');
    assert.strictEqual(bad.status.textContent, 'Browsing settings saved.');

    // Something that cleans to nothing ("https://", "/mybank") is still not a site: the same warning, nothing sent.
    for (const v of ['https://', '/mybank', 'www.', '#mybank']) {
        const p = fakePage(saved);
        await new Promise((r) => setImmediate(r));
        p.site.value = v;
        await p.submit();
        assert.strictEqual(p.puts.length, 0, `nothing is saved while the box holds ${JSON.stringify(v)}`);
        assert.strictEqual(p.status.textContent, 'Type a site like mybank.com.', `the warning shows for ${JSON.stringify(v)}`);
        assert.strictEqual(p.site.value, v, 'what was typed stays in the box to fix');
    }

    // An empty box saves as before.
    const empty = fakePage(saved);
    await new Promise((r) => setImmediate(r));
    empty.site.value = '   ';
    await empty.submit();
    assert.strictEqual(empty.puts.length, 1, 'a blank box is no site to check');
    assert.strictEqual(empty.status.textContent, 'Browsing settings saved.');

    console.log('ok link-egress-save-typed-site');
})().catch((e) => { console.error(e); process.exit(1); });
