'use strict';
// Admin → Routes (plan routes 12-22, R5; public/js/admin/routes.js) and the owner's switch on My machines
// (public/js/my/route-sharing.js), run on linkedom with the server's answers given here. The tab stays out of the list
// until routes answer; drag, the arrow keys, Resume and the location switches send the revision the page read; a test
// shows its answer; the switch says the plan's words and saves for that machine only.
//   ov test test/admin-routes-page.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const pub = path.join(__dirname, '..', 'public');
const read = (f) => fs.readFileSync(path.join(pub, f), 'utf8');
const SRC = read('js/admin/routes.js');
const tick = () => new Promise((r) => setImmediate(r));

const ROUTE = { name: 'relay.example', title: 'Relay example', project: null, allow: [{ host: 'relay.example', ports: [443] }], kind: 'tunnel', strategy: 'failover',
    when_none: 'wait', official_only: false, caps: {}, enabled: true, revision: 7, updated_at: '2027-01-02T10:00:00.000Z',
    paused: { code: 'banned', reason: 'Banned for too many connections', status: 403, location: 'ov-node-01', at: '2027-01-02T10:00:00.000Z' },
    locations: [{ id: 'ov-node-01', kind: 'node', label: 'official', region: 'eu-central', state: 'refused', breaker_until: null, connect_ms: 40 },
        { id: 'bobs', kind: 'node', label: 'community', region: 'eu-west', state: 'ok', breaker_until: null, connect_ms: null, weight: 3 },
        { id: 'direct', kind: 'direct', label: 'official', region: 'here', state: 'ok', breaker_until: null, connect_ms: null }] };
const LOCS = [{ id: 'bobs', kind: 'node', node_id: 'lnk_X', label: 'community', region: 'eu-west', caps: {}, drain: false, enabled: true, revision: 4 },
    { id: 'ov-node-01', kind: 'node', node_id: 'lnk_Y', label: 'official', region: 'eu-central', caps: {}, drain: false, enabled: true, revision: 2 }];

function admin(answer) {
    const { window, document } = parseHTML(`<!doctype html><html><body><nav><input id="admin-nav-search" value=""><button id="routes-tab-btn" data-off>Routes</button></nav>
        <div class="section active" id="sec-routes"><div id="routes-content"></div></div><div id="toast-container"></div></body></html>`);
    const calls = [], toasts = [];
    const ctx = {
        window, document, console, Date, JSON, Promise, Map, Set, Number, String, Object, encodeURIComponent,
        CSS: { escape: (s) => String(s).replace(/["\\]/g, '\\$&') }, setTimeout: () => 0, clearTimeout: () => {},
        currentUser: { role: 'admin' }, filterAdminNav: () => { ctx.filtered = true; },
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
        toast: (m, type) => toasts.push([type, m]),
        api: async (p, o = {}) => {
            // Through JSON, as a request goes: the page's objects come from its own realm.
            const body = o.body ? JSON.parse(JSON.stringify(o.body)) : null;
            calls.push([o.method || 'GET', p, body]);
            const a = await answer(o.method || 'GET', p, body);
            if (a instanceof Error) throw a;
            return a;
        },
    };
    vm.createContext(ctx);
    vm.runInContext(SRC, ctx, { filename: 'routes.js' });
    vm.runInContext(read('js/admin/route-form.js'), ctx, { filename: 'route-form.js' });
    return { ctx, document, calls, toasts, el: document.getElementById('routes-content') };
}
const problem = (status, code, detail) => Object.assign(new Error('Request failed'), { status, body: { code, detail } });
const click = (el) => el.dispatchEvent(new el.ownerDocument.defaultView.Event('click', { bubbles: true }));
const pointer = (el, type, clientY) => { const e = new el.ownerDocument.defaultView.Event(type, { bubbles: true, cancelable: true }); Object.assign(e, { clientY, pointerId: 1, button: 0 }); el.dispatchEvent(e); };

(async () => {
    // ── The panel: the tab, its section and script; a tab that is off is never listed ──
    const html = read('admin.html');
    assert.match(html, /<button class="admin-tab-btn" id="routes-tab-btn" data-off onclick="showTab\('routes',this\)"><i data-ov-icon="route"/);
    assert.ok(html.includes('id="sec-routes"') && html.includes('<script src="/js/admin/routes.js" defer></script>'));
    const boot = read('js/admin/boot.js');
    assert.match(boot, /routes: loadRoutes,/);
    assert.match(boot, /routesNavProbe\(\);/);
    assert.match(boot, /tab\.hasAttribute\('data-off'\)\) return false;/, 'a tab marked off is not allowed');
    assert.ok(!/<select\b|fa-solid|fa-[a-z]/.test(SRC), 'our own controls and glyphs only');

    // ── The probe: routes off (404) keeps the tab out; routes on brings it in ──
    let p = admin(async () => problem(404, 'not_found'));
    await p.ctx.routesNavProbe();
    assert.ok(p.document.getElementById('routes-tab-btn').hasAttribute('data-off'));
    p = admin(async () => ({}));
    await p.ctx.routesNavProbe();
    assert.ok(p.document.getElementById('routes-tab-btn').hasAttribute('data-off'), 'an answer without routes is not routes');
    p = admin(async () => ({ routes: [] }));
    await p.ctx.routesNavProbe();
    assert.ok(!p.document.getElementById('routes-tab-btn').hasAttribute('data-off') && p.ctx.filtered);
    p = admin(async () => ({ routes: [] }));
    p.ctx.currentUser = { role: 'global_mod' };
    await p.ctx.routesNavProbe();
    assert.equal(p.calls.length, 0, 'a moderator is not asked about: routes are an admin\u2019s');
    p = admin(async () => problem(404, 'not_found'));
    await p.ctx.loadRoutes();
    assert.match(p.el.textContent, /Routes are off on this server/);

    // ── The list: live state, the pause and its reason, the pool in order with handles, the locations' switches ──
    let routes = [structuredClone(ROUTE)], locs = structuredClone(LOCS);
    p = admin(async (method, url, body) => {
        if (method === 'GET' && url === '/api/v1/admin/routes') return { routes };
        if (method === 'GET' && url === '/api/v1/admin/route-locations') return { locations: locs };
        if (method === 'PUT') return body.expected_revision === 99 ? problem(412, 'revision.conflict') : {};
        if (url.endsWith('/test')) return { route: 'relay.example', port: 443, answer: 'wait', location: null, tested_at: '2027-01-02T10:01:00.000Z',
            locations: [{ id: 'ov-node-01', ready: false, why: 'resting' }, { id: 'bobs', ready: false, why: 'owner_off' }] };
        if (url.includes('/history')) return { route: 'relay.example', next: null, events: [
            { id: 2, type: 'refused', name: 'relay.example', location: 'ov-node-01', code: 'banned', reason: 'Banned for too many connections', status: 403, at: '2027-01-02T10:00:00.000Z' },
            { id: 1, type: 'changed', name: 'relay.example', change: 'created', revision: 1, at: '2027-01-01T10:00:00.000Z' }] };
        throw new Error(`unexpected ${method} ${url}`);
    });
    await p.ctx.loadRoutes();
    const text = p.el.textContent.replace(/\s+/g, ' ');
    assert.deepEqual([p.el.querySelector('.rt-head h3').textContent.trim(), p.el.querySelector('.rt-head code').textContent, p.el.querySelector('.rt-badge').textContent],
        ['Relay example', 'relay.example', 'Paused']);
    assert.match(text, /The other side banned OpenVibe at ov-node-01 \(answer 403\)/);
    assert.match(text, /Banned for too many connections/);
    assert.match(text, /Connects to relay\.example \(port 443\)/);
    const ids = () => [...p.el.querySelectorAll('.rt-pool-item')].map((li) => li.dataset.rtId);
    assert.deepEqual(ids(), ['ov-node-01', 'bobs', 'direct']);
    assert.equal(p.el.querySelectorAll('[data-rt-grip]').length, 3, 'each location has a handle');
    assert.ok(p.el.querySelector('.rt-pool-item').textContent.includes('Official \u00b7 eu-central \u00b7 Refused \u00b7 40 ms'));
    assert.equal(p.el.querySelectorAll('select').length, 0);
    assert.ok(p.el.querySelectorAll('[data-ov-icon]').length >= 8, 'our glyphs');
    assert.equal(p.el.querySelectorAll('input[role="switch"][data-rt-loc]').length, 4, 'On and Drain for each location');

    // Resume: the route as read, resume true and the revision read.
    click(p.el.querySelector('[data-rt-act="resume"]'));
    await tick(); await tick();
    let put = p.calls.find(([m]) => m === 'PUT');
    assert.equal(put[1], '/api/v1/admin/routes/relay.example');
    assert.deepEqual([put[2].resume, put[2].expected_revision, put[2].pause], [true, 7, undefined]);
    assert.deepEqual(put[2].locations, [{ id: 'ov-node-01' }, { id: 'bobs', weight: 3 }, { id: 'direct' }]);
    assert.ok(!('paused' in put[2]) && !('updated_at' in put[2]) && !('name' in put[2]), 'only what a change may say');
    await tick(); await tick();

    // Drag the first location below the second by its handle: the new order, with the revision read.
    p.calls.length = 0;
    const items = [...p.el.querySelectorAll('.rt-pool-item')];
    items.forEach((li, i) => { li.getBoundingClientRect = () => ({ top: i * 50 }); Object.defineProperty(li, 'offsetHeight', { value: 50 }); });
    const grip = items[0].querySelector('[data-rt-grip]');
    pointer(grip, 'pointerdown', 10);
    pointer(grip, 'pointermove', 80);
    assert.deepEqual(ids(), ['bobs', 'ov-node-01', 'direct'], 'it moves under the finger');
    pointer(grip, 'pointerup', 80);
    await tick();
    put = p.calls.find(([m]) => m === 'PUT');
    assert.deepEqual(put[2].locations, [{ id: 'bobs', weight: 3 }, { id: 'ov-node-01' }, { id: 'direct' }]);
    assert.equal(put[2].expected_revision, 7);
    assert.equal(put[2].resume, undefined, 'a new order resumes nothing');
    await tick(); await tick();

    // The arrow keys on a handle do the same; a conflict is read again and said plainly.
    routes = [{ ...structuredClone(ROUTE), revision: 99 }];
    await p.ctx.loadRoutes();
    p.calls.length = 0;
    const key = new p.document.defaultView.Event('keydown', { bubbles: true, cancelable: true });
    key.key = 'ArrowDown';
    p.el.querySelector('[data-rt-grip]').dispatchEvent(key);
    await tick(); await tick(); await tick();
    put = p.calls.find(([m]) => m === 'PUT');
    assert.deepEqual(put[2].locations.map((l) => l.id), ['bobs', 'ov-node-01', 'direct']);
    assert.match(p.toasts.at(-1)[1], /Someone changed this a moment ago/);
    assert.ok(p.calls.some(([m, u], i) => m === 'GET' && u === '/api/v1/admin/routes' && i > p.calls.indexOf(put)), 'and read again');

    // A location switch: the whole record as read, with its revision.
    routes = [structuredClone(ROUTE)];
    await p.ctx.loadRoutes();
    p.calls.length = 0;
    const drain = p.el.querySelector('[data-rt-loc="bobs"][data-rt-field="drain"]');
    drain.checked = true;
    drain.dispatchEvent(new p.document.defaultView.Event('change', { bubbles: true }));
    await tick();
    put = p.calls.find(([m]) => m === 'PUT');
    assert.equal(put[1], '/api/v1/admin/route-locations/bobs');
    assert.deepEqual(put[2], { ...LOCS[0], drain: true });
    await tick(); await tick();

    // Test and History.
    click(p.el.querySelector('[data-rt-act="test"]'));
    await tick(); await tick();
    const test = p.el.querySelector('[data-rt-test="relay.example"]').textContent.replace(/\s+/g, ' ');
    assert.match(test, /a site waits and asks again in 30 seconds/);
    assert.match(test, /ov-node-01 Resting after failures/);
    assert.match(test, /bobs Its owner has not switched it on/);
    assert.match(test, /A test only decides: it opens no connection/);
    click(p.el.querySelector('[data-rt-act="history"]'));
    await tick(); await tick();
    const hist = p.el.querySelector('[data-rt-history="relay.example"]');
    assert.equal(hist.hidden, false);
    assert.match(hist.textContent, /The other side banned OpenVibe at ov-node-01 \(answer 403\): Banned for too many connections/);
    assert.match(hist.textContent, /Created \(revision 1\)/);

    // ── My machines: the owner's switch, in the plan's words, for that machine only ──
    const my = parseHTML('<!doctype html><html><body><p id="mc-status"></p></body></html>');
    const saves = [];
    const myCtx = { window: my.window, document: my.document, console, Date, JSON, Promise, Map, Set, Number, String, Object, Array, Math, URLSearchParams, encodeURIComponent,
        location: { search: '' }, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
        apiFetch: async (url, o = {}) => {
            if (!o.method) return { explanation: "Other people's OpenVibe connections go out through this computer's internet, so those sites see your address.",
                machines: [{ node_id: 'lnk_HOME', linked: true, routes_on: false }] };
            saves.push([o.method, url, JSON.parse(o.body)]);
            return { node_id: 'lnk_HOME', routes_on: true };
        } };
    vm.createContext(myCtx);
    vm.runInContext(read('js/my/machines.js'), myCtx, { filename: 'machines.js' });
    vm.runInContext(read('js/my/route-sharing.js'), myCtx, { filename: 'route-sharing.js' });
    assert.equal(myCtx.mcRouteSwitch({ id: 'dev_1' }), null, 'a machine without Link has no switch');
    const other = myCtx.mcRouteSwitch({ id: 'dev_2', principal_id: 'lnk_OTHER' });
    const slot = myCtx.mcRouteSwitch({ id: 'dev_3', name: 'Den PC', principal_id: 'lnk_HOME' });
    my.document.body.append(other, slot);
    await tick(); await tick();
    assert.equal(other.parentNode, null, 'a machine the read does not name gets nothing');
    assert.equal(slot.hidden, false);
    assert.match(slot.textContent, /Carry other people\u2019s OpenVibe connections/);
    assert.ok(slot.textContent.includes("Other people's OpenVibe connections go out through this computer's internet, so those sites see your address."));
    const box = slot.querySelector('input[role="switch"]');
    assert.equal(box.checked, false, 'off by default');
    assert.ok(slot.querySelector('[data-ov-icon="route"]'));
    box.checked = true;
    box.dispatchEvent(new my.window.Event('change'));
    await tick(); await tick();
    assert.deepEqual(saves, [['PUT', '/api/v1/me/route-sharing/lnk_HOME', { on: true }]]);
    assert.match(my.document.getElementById('mc-status').textContent, /Other people\u2019s OpenVibe connections may go out through Den PC/);
    assert.ok(read('my.html').includes('<script src="/js/my/route-sharing.js" defer></script>'));
    assert.match(read('js/my/machines.js'), /mcRouteSwitch\(m\)/);
    console.log('admin-routes-page: the Routes tab lists, drags, resumes, drains, tests and shows history; My machines has the owner\u2019s switch');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
