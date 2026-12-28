'use strict';
// Your domains on openvibe.link/machines (plan 167): the box and its script are on the hub only while
// NETWORK_MESH_DOMAINS is on, openvibe.link proxies the API, and the page (public/js/link/mesh-domains.js) shows the record
// to publish and a Check that sends once, keeps a failed read from looking like "no domains", and drops an answer that
// came back for another account.
//   ov test test/mesh-domains-hub.test.js   (or: node test/mesh-domains-hub.test.js)
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');
const { Node } = require('./helpers/machines-page');
const { createLinkRoutes } = require('../server/link/routes');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'public/js/link/mesh-domains.js'), 'utf8');

async function hub(env) {
    const was = process.env.NETWORK_MESH_DOMAINS;
    if (env == null) delete process.env.NETWORK_MESH_DOMAINS; else process.env.NETWORK_MESH_DOMAINS = env;
    const app = express();
    app.use(createLinkRoutes({ log: { warn() {}, log() {} } }));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
        return await new Promise((resolve, reject) => {
            http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/machines?sso=none', headers: { Host: 'openvibe.link' } }, (res) => {
                let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
            }).on('error', reject);
        });
    } finally {
        server.close();
        if (was == null) delete process.env.NETWORK_MESH_DOMAINS; else process.env.NETWORK_MESH_DOMAINS = was;
    }
}

// The page on a tiny DOM. `answer(method, path, body, token)` returns a value, an Error, or a promise of either.
function page(answer) {
    const box = new Node('div');
    box.setAttribute('id', 'mc-domains');
    box.hidden = true;
    const store = { openvibe_active_account: '7' };
    const who = { token: 'tok-7' };
    const calls = [];
    const heard = {};
    const sandbox = {
        console, Date, Number, String, Set, Math, JSON, Promise, Array,
        localStorage: { getItem: (k) => (k in store ? store[k] : null) },
        getAuthToken: () => who.token,
        navigator: { clipboard: { writeText: async () => {} } },
        document: {
            createElement: (t) => new Node(t),
            getElementById: (id) => (id === 'mc-domains' ? box : box.all((n) => n.getAttribute('id') === id)[0] || null),
            addEventListener: (t, fn) => { (heard[t] = heard[t] || []).push(fn); },
        },
        apiFetch: async (p, o = {}) => {
            const body = o.body ? JSON.parse(o.body) : null;
            calls.push({ method: o.method || 'GET', path: p, body, token: o.token });
            const a = await answer(o.method || 'GET', p, body, o.token);
            if (a instanceof Error) throw a;
            return a;
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox);
    const text = () => box.textContent;
    const buttons = (label) => box.all((n) => n.tagName === 'BUTTON' && n.textContent === label);
    const switchTo = (id, token) => { store.openvibe_active_account = id; who.token = token; };
    return { box, calls, text, buttons, switchTo, start: () => Promise.all((heard.DOMContentLoaded || []).map((fn) => fn())), sandbox };
}
const settle = () => new Promise((r) => setImmediate(r));
const later = () => { let done; const p = new Promise((r) => { done = r; }); return { p, done }; };
const problem = (status, code, message) => Object.assign(new Error(message), { status, code });
const DOMAIN = (over = {}) => ({
    id: 'mdom_01J0000000000000000000000A', domain: 'home.ada-lovelace.net', status: 'pending', note: null,
    record: { type: 'TXT', name: '_openvibe.home.ada-lovelace.net', value: 'openvibe-verify=0123456789abcdef0123456789abcdef01234567' },
    in_use: false, ...over,
});

(async () => {
    // ── The switch: off, the hub is as before; on, it carries the box and its script.
    const off = await hub(null);
    assert.strictEqual(off.status, 200, 'the hub is served');
    assert.ok(off.body.includes('id="mc-spare"'), 'the hub page');
    assert.ok(!off.body.includes('mc-domains') && !off.body.includes('mesh-domains.js'), 'switch off: no box and no script');
    assert.ok(!(await hub('no')).body.includes('mc-domains'), '"no" is off');
    const on = await hub('1');
    assert.ok(on.body.includes('<div class="ma-box md-box" id="mc-domains" hidden'), 'switch on: the box');
    assert.ok(on.body.indexOf('id="mc-domains"') > on.body.indexOf('id="mc-spare"') && on.body.indexOf('id="mc-domains"') < on.body.indexOf('id="sec-security"'), 'the box is in the Machines section');
    assert.ok(on.body.includes('<script src="/js/link/mesh-domains.js" defer></script>'), 'switch on: the script');
    assert.ok(!fs.readFileSync(path.join(ROOT, 'public/my.html'), 'utf8').includes('mesh-domains'), 'openvibe.my keeps its own Machines section');

    // openvibe.link sends the API to Network on its own session (not a 301 to openvibe.network).
    const vhost = fs.readFileSync(path.join(ROOT, 'deploy/nginx/parked-domains.conf'), 'utf8');
    const link = vhost.slice(vhost.indexOf('server_name openvibe.link;'));
    assert.ok(/location ~ \^\/api\/v1\/mesh\/domains\(\/\|\$\) \{\s*proxy_pass http:\/\/127\.0\.0\.1:4000;/.test(link.slice(0, link.indexOf('location / { return 301'))), 'openvibe.link proxies /api/v1/mesh/domains');

    // ── A failed read is never "No domains yet".
    let p = page(() => problem(500, 'mesh_domains.failed', 'the domain could not be saved'));
    await p.start(); await settle();
    assert.strictEqual(p.box.hidden, false, 'the box shows');
    assert.ok(!p.text().includes('No domains yet'), 'a failed read is not an empty list');
    assert.strictEqual(p.buttons('Try again').length, 1, 'it offers Try again');
    p = page(() => Object.assign(new Error('Failed to fetch'), { network: true }));
    await p.start(); await settle();
    assert.ok(p.text().includes('could not be read') && !p.text().includes('No domains yet'), 'a dropped connection is not an empty list');

    // ── The record to publish, and a Check that goes once however often it is pressed.
    let check = later();
    p = page((method, url) => (method === 'GET' ? { domains: [DOMAIN()] } : check.p));
    await p.start(); await settle();
    assert.ok(p.text().includes('_openvibe.home.ada-lovelace.net'), 'the record name');
    assert.ok(p.text().includes('openvibe-verify=0123456789abcdef0123456789abcdef01234567'), 'the record value');
    assert.ok(p.text().includes('TXT') && p.text().includes('Not proven yet'), 'the type and the state');
    p.buttons('Check')[0].fire('click');
    assert.strictEqual(p.buttons('Checking…').length, 1, 'the button says it is checking');
    assert.strictEqual(p.buttons('Checking…')[0].disabled, true, 'and cannot be pressed');
    p.buttons('Checking…')[0].fire('click');
    await settle();
    assert.strictEqual(p.calls.filter((c) => c.method === 'POST').length, 1, 'two clicks send one check');
    assert.deepStrictEqual(p.calls[1], { method: 'POST', path: '/api/v1/mesh/domains/mdom_01J0000000000000000000000A/verify', body: null, token: 'tok-7' }, 'the check goes as the account that read the list');
    check.done({ domain: DOMAIN({ status: 'verified', verified_at: new Date().toISOString() }) });
    await settle();
    assert.ok(p.text().includes('Proven') && p.text().includes('is proven.'), 'the answer is shown');
    assert.ok(!p.text().includes('Not proven yet'), 'the old state is gone');
    assert.strictEqual(p.buttons('Check')[0].disabled, false, 'Check works again');

    // ── A failed lookup or a dropped connection is not "not there": the row keeps its state and says why.
    p = page((method) => (method === 'GET' ? { domains: [DOMAIN({ status: 'verified' })] } : problem(502, 'mesh_domains.dns', 'the lookup of _openvibe.home.ada-lovelace.net failed (ESERVFAIL); nothing changed, try again')));
    await p.start(); await settle();
    p.buttons('Check')[0].fire('click'); await settle();
    assert.ok(p.text().includes('nothing changed, try again') && p.text().includes('Proven'), 'a 502 keeps the proof shown');
    p = page((method) => (method === 'GET' ? { domains: [DOMAIN({ status: 'verified' })] } : new Error('Failed to fetch')));
    await p.start(); await settle();
    p.buttons('Check')[0].fire('click'); await settle();
    assert.ok(p.text().includes('could not be reached. Nothing changed.') && p.text().includes('Proven'), 'no answer keeps the proof shown');

    // ── The account changed while the check waited: its answer is not shown, and the list is read for the new account.
    check = later();
    p = page((method, url, body, token) => (method === 'GET' ? { domains: token === 'tok-7' ? [DOMAIN()] : [] } : check.p));
    await p.start(); await settle();
    p.buttons('Check')[0].fire('click'); await settle();
    p.switchTo('9', 'tok-9');
    check.done({ domain: DOMAIN({ status: 'verified' }) });
    await settle(); await settle();
    assert.ok(!p.text().includes('home.ada-lovelace.net'), "account 7's domain is not shown to account 9");
    assert.ok(p.text().includes('No domains yet'), "account 9's own list");
    assert.deepStrictEqual(p.calls.map((c) => [c.method, c.token]), [['GET', 'tok-7'], ['POST', 'tok-7'], ['GET', 'tok-9']], 'the list is read again as account 9');
    // Switched before pressing: nothing is sent for the old account.
    p = page((method, url, body, token) => (method === 'GET' ? { domains: [DOMAIN()] } : { domain: DOMAIN({ status: 'verified' }) }));
    await p.start(); await settle();
    p.switchTo('9', 'tok-9');
    p.buttons('Check')[0].fire('click'); await settle();
    assert.ok(!p.calls.some((c) => c.method === 'POST'), 'no check is sent once another account is active');

    // No token to bind (a guest session active over a signed-in cookie): nothing is read, and the box says why, once.
    let reads = 0;
    p = page(() => (++reads > 3 ? problem(429, 'rate_limited', 'too many requests') : { domains: [] }));  // the old page read in a loop
    p.switchTo('anon', null);
    await p.start(); await settle(); await settle();
    assert.strictEqual(p.calls.length, 0, 'no read goes out on whatever cookie the browser holds');
    assert.ok(p.text().includes('Sign in with an account') && !p.text().includes('No domains yet'), 'the box asks for an account');

    // ── Add: once per press, the record shown, the server's reason for a refusal.
    const add = later();
    p = page((method) => (method === 'GET' ? { domains: [] } : add.p));
    await p.start(); await settle();
    const input = p.box.all((n) => n.tagName === 'INPUT')[0];
    const form = p.box.all((n) => n.tagName === 'FORM')[0];
    input.value = '  nas.ada-lovelace.net ';
    form.fire('submit', { preventDefault() {} });
    form.fire('submit', { preventDefault() {} });
    await settle();
    assert.deepStrictEqual(p.calls.filter((c) => c.method === 'POST').map((c) => c.body), [{ domain: 'nas.ada-lovelace.net' }], 'two presses add once');
    add.done({ created: true, domain: DOMAIN({ id: 'mdom_01J0000000000000000000000B', domain: 'nas.ada-lovelace.net', record: { type: 'TXT', name: '_openvibe.nas.ada-lovelace.net', value: 'openvibe-verify=ff' } }) });
    await settle();
    assert.ok(p.text().includes('_openvibe.nas.ada-lovelace.net') && p.text().includes('Added nas.ada-lovelace.net'), 'the new record is shown');
    assert.strictEqual(input.value, '', 'the field is cleared');
    p = page((method) => (method === 'GET' ? { domains: [] } : problem(400, 'mesh_domains.domain', '.local names only a private network; use a domain you registered')));
    await p.start(); await settle();
    p.box.all((n) => n.tagName === 'INPUT')[0].value = 'nas.local';
    p.box.all((n) => n.tagName === 'FORM')[0].fire('submit', { preventDefault() {} });
    await settle();
    assert.ok(p.text().includes('.local names only a private network'), 'the refusal says why');

    // ── Remove asks once more first.
    p = page((method) => (method === 'GET' ? { domains: [DOMAIN()] } : {}));
    await p.start(); await settle();
    p.buttons('Remove')[0].fire('click');
    assert.ok(!p.calls.some((c) => c.method === 'DELETE'), 'the first press only asks');
    p.buttons('Remove home.ada-lovelace.net?')[0].fire('click'); await settle();
    assert.strictEqual(p.calls.filter((c) => c.method === 'DELETE').length, 1, 'the second press removes');
    assert.ok(p.text().includes('Removed.') && p.text().includes('No domains yet'), 'the row is gone');

    console.log('mesh-domains-hub: ok');
})().catch((err) => { console.error(err); process.exit(1); });
