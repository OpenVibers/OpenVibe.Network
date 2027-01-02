'use strict';
// Admin → Routes, New route and Edit (public/js/admin/route-form.js), run on linkedom with the server's answers given
// here. A new route is sent whole and without a revision, in the shape Contracts says (network.route-manage-request@1);
// an address, a bad port or a bad weight is said in the form and nothing is sent; an edit sends the revision read and
// never a pause or a resume; a weight goes only with Shared by weight; a conflict keeps the form and what was typed.
//   ov test test/admin-route-form.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { validate } = require('openvibe-contracts');

const pub = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(pub, f), 'utf8');
const tick = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)); };

const ROUTE = { name: 'relay.example', title: 'Relay example', project: null, allow: [{ host: 'relay.example', ports: [443] }], kind: 'tunnel', strategy: 'spread',
    when_none: 'wait', official_only: false, caps: { connections: 20, bytes_per_month: 5e9 }, enabled: true, revision: 7, updated_at: '2027-01-02T10:00:00.000Z',
    paused: { code: 'banned', reason: 'Banned for too many connections', status: 403, location: 'ov-node-01', at: '2027-01-02T10:00:00.000Z' },
    locations: [{ id: 'ov-node-01', kind: 'node', label: 'official', region: 'eu-central', state: 'ok', weight: 2 },
        { id: 'bobs', kind: 'node', label: 'community', region: 'eu-west', state: 'ok', weight: 3 }] };
const LOCS = [{ id: 'bobs', kind: 'node', label: 'community', region: 'eu-west', caps: {}, drain: false, enabled: true, revision: 4 },
    { id: 'hosted-1', kind: 'hosted', label: 'official', region: 'us-east', caps: {}, drain: false, enabled: true, revision: 1 },
    { id: 'ov-node-01', kind: 'node', label: 'official', region: 'eu-central', caps: {}, drain: false, enabled: true, revision: 2 }];

function page(answer) {
    const { window, document } = parseHTML(`<!doctype html><html><body><div class="section active" id="sec-routes"><div id="routes-content"></div></div></body></html>`);
    const calls = [], toasts = [];
    const ctx = {
        window, document, console, Date, JSON, Promise, Map, Set, Number, String, Object, encodeURIComponent,
        CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') }, setTimeout: () => 0, clearTimeout: () => {}, currentUser: { role: 'admin' }, filterAdminNav: () => {},
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        toast: (m, type) => toasts.push([type, m]),
        api: async (p, o = {}) => {
            const body = o.body ? JSON.parse(JSON.stringify(o.body)) : null;
            calls.push([o.method || 'GET', p, body]);
            const a = await answer(o.method || 'GET', p, body);
            if (a instanceof Error) throw a;
            return a;
        },
    };
    vm.createContext(ctx);
    vm.runInContext(read('js/admin/routes.js'), ctx, { filename: 'routes.js' });
    vm.runInContext(read('js/admin/route-form.js'), ctx, { filename: 'route-form.js' });
    return { ctx, document, calls, toasts, el: document.getElementById('routes-content') };
}
const problem = (status, code, detail) => Object.assign(new Error('Request failed'), { status, body: { code, detail } });
const fire = (el, type) => el.dispatchEvent(new el.ownerDocument.defaultView.Event(type, { bubbles: true, cancelable: true }));
const puts = (p) => p.calls.filter(([m]) => m === 'PUT');
// linkedom's :checked reads the attribute, as a browser's reads the state: a press here sets both, a radio clears its group.
const press = (el, on = true) => {
    if (el.type === 'radio') for (const o of el.ownerDocument.querySelectorAll(`[name="${el.name}"]`)) { o.checked = false; o.removeAttribute('checked'); }
    el.checked = on; el.toggleAttribute('checked', on);
};
const isOn = (el) => el.matches(':checked');

(async () => {
    const SRC = read('js/admin/route-form.js');
    assert.ok(!/<select\b|fa-solid|fa-[a-z]/.test(SRC), 'our own controls and glyphs only');
    assert.ok(read('admin.html').includes('<script src="/js/admin/routes.js" defer></script>\n<script src="/js/admin/route-form.js" defer></script>'));

    let routes = [structuredClone(ROUTE)], reply = null;
    const p = page(async (method, url) => {
        if (method === 'GET' && url === '/api/v1/admin/routes') return { routes };
        if (method === 'GET' && url === '/api/v1/admin/route-locations') return { locations: LOCS };
        if (method === 'PUT') return reply || {};
        throw new Error(`unexpected ${method} ${url}`);
    });
    await p.ctx.loadRoutes();
    const $ = (s) => p.el.querySelector(s);
    const set = (s, v) => { $(s).value = v; };

    // ── New route: the button opens the form at the top, with nothing sent ──
    fire($('[data-rt-act="new"]'), 'click');
    let form = $('[data-rt-form="+"]');
    assert.ok(form, 'the form is open');
    assert.ok(!$('[data-rt-act="new"]'), 'and the button waits until it closes');
    assert.equal(form.querySelectorAll('select').length, 0);
    assert.deepEqual([...form.querySelectorAll('[name="loc"]')].map((x) => [x.value, isOn(x)]), [['bobs', false], ['hosted-1', false], ['ov-node-01', false]]);
    assert.ok(isOn(form.querySelector('[name="strategy"][value="failover"]')) && isOn(form.querySelector('[name="kind"][value="tunnel"]')));
    assert.equal(isOn(form.querySelector('[name="enabled"]')), false, 'a new route starts off');
    assert.ok(form.querySelector('[data-rt-rolling]').hidden && [...form.querySelectorAll('[data-rt-spread]')].every((x) => x.hidden), 'no minutes or weights yet');

    // An address is never a host: said in the form, that field marked, nothing sent.
    set('[name="name"]', 'Chat.Relay'); set('[name="title"]', 'Chat relay'); set('[name="host"]', '10.0.0.1');
    fire(form, 'submit');
    await tick();
    assert.equal(puts(p).length, 0);
    assert.match($('[data-rt-form-error]').textContent, /"10\.0\.0\.1" is not a host name\. A route never connects to an address\./);
    assert.equal($('[name="host"]').getAttribute('aria-invalid'), 'true');
    set('[name="host"]', 'chat.relay.example'); set('[name="ports"]', '443, 70000');
    fire(form, 'submit');
    await tick();
    assert.match($('[data-rt-form-error]').textContent, /The ports of chat\.relay\.example are numbers from 1 to 65535/);

    // A second host, Shared by weight with a weight for each location, limits, sign-ins and on.
    set('[name="ports"]', '443, 8443 443');
    fire($('[data-rt-act="host-add"]'), 'click');
    const hosts = form.querySelectorAll('.rt-host');
    assert.equal(hosts.length, 2);
    hosts[1].querySelector('[name="host"]').value = '*.Control.relay.example.';
    hosts[1].querySelector('[name="ports"]').value = '443';
    const spread = form.querySelector('[name="strategy"][value="spread"]');
    press(spread); fire(spread, 'change');
    assert.ok([...form.querySelectorAll('[data-rt-spread]')].every((x) => !x.hidden), 'the weights show for Shared by weight');
    for (const id of ['ov-node-01', 'bobs']) press(form.querySelector(`[name="loc"][value="${id}"]`));
    set('[data-rt-weight="bobs"]', '0');
    fire(form, 'submit');
    await tick();
    assert.match($('[data-rt-form-error]').textContent, /The weight of bobs is a whole number from 1 to 1000/);
    set('[data-rt-weight="bobs"]', '3'); set('[data-rt-weight="hosted-1"]', 'not used: it is off');
    set('[name="connections"]', '50'); set('[name="gb"]', '2.5');
    press(form.querySelector('[name="when_none"][value="wait"]'));
    press(form.querySelector('[name="official_only"]'));
    press(form.querySelector('[name="enabled"]'));
    fire(form, 'submit');
    await tick();
    let [put] = puts(p);
    assert.equal(put[1], '/api/v1/admin/routes/chat.relay');
    assert.deepEqual(put[2], { title: 'Chat relay', project: null, allow: [{ host: 'chat.relay.example', ports: [443, 8443] }, { host: '*.control.relay.example', ports: [443] }],
        kind: 'tunnel', strategy: 'spread', when_none: 'wait', official_only: true, caps: { connections: 50, bytes_per_month: 2_500_000_000 }, enabled: true,
        locations: [{ id: 'bobs', weight: 3 }, { id: 'ov-node-01', weight: 1 }] }, 'the whole route, no revision: it is new');
    const v = validate('network.route-manage-request@1', put[2]);
    assert.ok(v.valid, JSON.stringify(v.errors));
    assert.match(p.toasts.at(-1)[1], /Chat relay is added and on/);
    assert.ok(!$('[data-rt-form]') && $('[data-rt-act="new"]'), 'saved: the form closes');

    // A name that is taken is said so (428 from the server, which a new route never sends a revision for).
    fire($('[data-rt-act="new"]'), 'click');
    set('[name="name"]', 'relay.example'); set('[name="title"]', 'Again'); set('[name="host"]', 'relay.example');
    reply = problem(428, 'revision.expected_required');
    fire($('[data-rt-form]'), 'submit');
    await tick();
    assert.match($('[data-rt-form-error]').textContent, /A route named relay\.example already exists/);
    fire($('[data-rt-act="form-cancel"]'), 'click');
    assert.ok(!$('[data-rt-form]'));
    reply = null;

    // ── Edit: the route as read; weights only while Shared by weight; the revision read; a pause left as it is ──
    p.calls.length = 0;
    fire($('[data-rt-act="edit"][data-rt-route="relay.example"]'), 'click');
    form = $('[data-rt-form="relay.example"]');
    assert.ok(form && !$('.rt-route[data-rt-name="relay.example"]'), 'the form takes the route\u2019s place');
    assert.equal($('[name="title"]').value, 'Relay example');
    assert.equal(form.querySelector('[name="name"]'), null, 'a route keeps its name');
    assert.deepEqual([...form.querySelectorAll('[name="loc"]')].map((x) => [x.value, isOn(x)]), [['ov-node-01', true], ['bobs', true], ['hosted-1', false]], 'its pool first, in order');
    assert.deepEqual([$('[data-rt-weight="ov-node-01"]').value, $('[data-rt-weight="bobs"]').value, $('[name="connections"]').value, $('[name="gb"]').value], ['2', '3', '20', '5']);
    // A refresh while the form is open keeps what was typed.
    set('[name="title"]', 'Relay, renamed');
    await p.ctx.loadRoutes();
    assert.equal($('[name="title"]').value, 'Relay, renamed');
    const failover = $('[name="strategy"][value="failover"]');
    press(failover); fire(failover, 'change');
    set('[name="ports"]', '443, 8443'); set('[name="gb"]', '');
    fire($('[data-rt-form]'), 'submit');
    await tick();
    [put] = puts(p);
    assert.equal(put[1], '/api/v1/admin/routes/relay.example');
    assert.deepEqual(put[2], { title: 'Relay, renamed', project: null, allow: [{ host: 'relay.example', ports: [443, 8443] }], kind: 'tunnel', strategy: 'failover',
        when_none: 'wait', official_only: false, caps: { connections: 20 }, enabled: true, locations: [{ id: 'ov-node-01' }, { id: 'bobs' }], expected_revision: 7 });
    assert.ok(validate('network.route-manage-request@1', put[2]).valid);

    // Someone changed it first: 412, the form stays with what was typed, and nothing is written over.
    routes = [{ ...structuredClone(ROUTE), revision: 8 }];
    await p.ctx.loadRoutes();
    fire($('[data-rt-act="edit"]'), 'click');
    set('[name="title"]', 'Mine');
    reply = problem(412, 'revision.conflict');
    p.calls.length = 0;
    fire($('[data-rt-form]'), 'submit');
    await tick();
    assert.equal(puts(p)[0][2].expected_revision, 8);
    assert.match($('[data-rt-form-error]').textContent, /Someone changed this route while you were editing/);
    assert.equal($('[name="title"]').value, 'Mine');
    console.log('admin-route-form: New route and Edit send the whole route, refuse addresses and bad numbers in place, and never write over a change');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
