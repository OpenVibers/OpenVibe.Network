'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const { ssoTargets } = require('../server/auth/sso-targets');

const page = fs.readFileSync(path.join(__dirname, '..', 'public/sso-fanout.html'), 'utf8');
const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
const origin = 'https://openvibe.network';
const tick = () => new Promise((r) => setImmediate(r));
async function run(query, { targets = [], logout, stored = {} } = {}) {
    const nodes = new Map(), timers = new Map(), visits = [], requests = [];
    const doc = { cookie: 'ov_token=fixture', getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { style: { setProperty() {} }, innerHTML: '', textContent: '', disabled: false,
            addEventListener(type, fn) { this[type] = fn; } });
        return nodes.get(id);
    } };
    let seq = 0;
    const store = { ...stored };   // removeItem removes, as in a browser
    vm.runInNewContext(script, {
        URL, URLSearchParams, AbortController, document: doc, localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem() {}, removeItem: (k) => { delete store[k]; } },
        location: { origin, hostname: 'openvibe.network', search: query, replace: (u) => visits.push(u) },
        setTimeout(fn, delay) { const id = ++seq; timers.set(id, { delay, fn }); return id; },
        clearTimeout(id) { timers.delete(id); },
        fetch(u, opts) {
            requests.push([u, opts]);
            if (u === '/api/sso/targets') return Promise.resolve({ json: async () => ({ targets }) });
            if (u === '/api/auth/logout') return typeof logout === 'function' ? logout() : logout;
            return Promise.resolve({ type: 'opaque', status: 0 });
        },
    });
    await tick();
    return { nodes, visits, requests, timers, async click() { const btn = nodes.get('skip'); if (!btn.disabled) btn.click(); await tick(); }, async timer(ms) {
        const item = [...timers.entries()].find(([, x]) => x.delay === ms);
        assert.ok(item, 'timer ' + ms);
        timers.delete(item[0]); item[1].fn(); await tick();
    } };
}
(async () => {
    const [live, tools, my] = ['live', 'tools', 'my'].map((id) => ssoTargets({}).find((t) => t.id === id));
    const incoming = await run('?action=login&step=1&done=live&next=%2Fwallet', { targets: [live, my] });
    await incoming.timer(250);
    const hop = new URL(incoming.visits[0]);
    assert.equal(hop.origin, 'https://openvibe.my');
    assert.equal(incoming.requests[1][0], 'https://openvibe.my/robots.txt');
    const back = new URL(hop.searchParams.get('next'));
    assert.equal(back.searchParams.get('done'), 'live', 'never mark My done before it acknowledges');
    assert.equal(back.searchParams.get('my_status'), null);
    assert.match(incoming.nodes.get('list').innerHTML, /OpenVibe.Live · Visited/);

    const hub = await run('?action=login&skip=tools%2Cmy&my_status=existing&next=%2Fprofile', { targets: [live, tools, my] });
    await hub.timer(250);
    const hubNext = new URL(new URL(hub.visits[0]).searchParams.get('next'));
    assert.deepEqual(hubNext.searchParams.get('skip').split(','), ['tools', 'my']);
    assert.equal(hubNext.searchParams.get('my_status'), 'existing');
    assert.match(hub.nodes.get('note').textContent, /kept its existing account/);
    assert.ok(!hub.nodes.get('list').innerHTML.includes('OpenVibe.My'));

    let done;
    const session = new Promise((resolve) => { done = resolve; });
    const closing = await run('?action=logout&next=%2Fwallet', { logout: session, stored: {
        ov_token: 'tok-a', openvibe_accounts: JSON.stringify([{ id: 1, token: 'tok-a' }, { id: 2, token: 'tok-b' }, { id: 3 }]) } });
    assert.equal(closing.requests[1][1].method, 'POST');
    // The sessions this browser held are handed over to be ended, not only forgotten here (each once), the page
    // cookie's too.
    assert.deepEqual(JSON.parse(closing.requests[1][1].body), { tokens: ['tok-a', 'tok-b', 'fixture'] });
    assert.deepEqual(closing.visits, [], 'never return while the server cookie-clear response is pending');
    done({ ok: true, json: async () => ({ ok: true }) }); await tick();
    assert.deepEqual(closing.visits, ['/wallet']);

    let retry;
    let localRequests = 0;
    const blocked = await run('?action=logout&next=%2Fwallet', { targets: [my], logout() {
        localRequests++;
        return localRequests === 1 ? new Promise(() => {}) : new Promise((resolve) => { retry = resolve; });
    } });
    await blocked.click();   // Skip while the other site is getting ready; it must still call local logout.
    assert.equal(localRequests, 1);
    assert.deepEqual(blocked.visits, []);
    assert.equal(blocked.nodes.get('skip').href, undefined, 'the logout control cannot navigate around the final acknowledgement');
    assert.equal(blocked.nodes.get('skip').disabled, true, 'cannot skip past a pending local logout');
    await blocked.timer(250);
    assert.deepEqual(blocked.visits, [], 'an already scheduled remote hop is cancelled too');
    await blocked.timer(3000);
    assert.match(blocked.nodes.get('note').textContent, /did not confirm sign-out/i);
    assert.equal(blocked.nodes.get('skip').textContent, 'Retry Network sign-out');
    assert.equal(blocked.timers.size, 0, 'no automatic return or hidden retry after timeout');
    assert.deepEqual(blocked.visits, []);
    await blocked.click();
    assert.equal(localRequests, 2, 'explicit retry attempts local logout again');
    assert.deepEqual(blocked.visits, []);
    retry({ ok: true, json: async () => ({ ok: true }) }); await tick();
    assert.deepEqual(blocked.visits, ['/wallet'], 'only a successful local acknowledgement returns');

    const failed = await run('?action=logout&next=%2Fwallet', { logout: Promise.resolve({ ok: false, status: 503, json: async () => ({ ok: false }) }) });
    assert.equal(failed.nodes.get('skip').textContent, 'Retry Network sign-out');
    assert.deepEqual(failed.visits, [], 'a service error never resumes the possibly stale session');
    assert.equal(failed.timers.size, 0);

    // A failed answer (503: not signed out) and a retry: storage and the page cookie were cleared before the first
    // request, so the retry must hand over the same sessions again, never an empty list the server answers "ok" to.
    let answers = 0;
    const again = await run('?action=logout&next=%2Fwallet', { stored: { ov_token: 'tok-a', openvibe_accounts: JSON.stringify([{ id: 2, token: 'tok-b' }]) },
        logout: () => Promise.resolve(++answers === 1 ? { ok: false, status: 503, json: async () => ({ ok: false }) } : { ok: true, json: async () => ({ ok: true }) }) });
    assert.equal(again.nodes.get('skip').textContent, 'Retry Network sign-out');
    await again.click();
    const sent = again.requests.filter(([u]) => u === '/api/auth/logout').map(([, o]) => JSON.parse(o.body));
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0], 'the retry ends the same sessions');
    assert.deepEqual(sent[1].tokens, ['tok-a', 'tok-b', 'fixture']);
    assert.deepEqual(again.visits, ['/wallet'], 'confirmed only once they were ended');

    const lost = await run('?action=login&step=1&next=%2F', { targets: [my] });
    assert.match(lost.nodes.get('list').innerHTML, /OpenVibe.My · Not confirmed/);
    await lost.timer(450);
    assert.match(lost.nodes.get('note').textContent, /did not confirm the change/);
    console.log('my-fanout-completion: additive skip, accurate My status, and bounded Network logout acknowledgment');
})().catch((err) => { console.error(err); process.exitCode = 1; });
