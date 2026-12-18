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
async function run(query, { targets = [], logout } = {}) {
    const nodes = new Map(), timers = new Map(), visits = [], requests = [];
    const doc = { cookie: 'ov_token=fixture', getElementById(id) {
        if (!nodes.has(id)) nodes.set(id, { style: { setProperty() {} }, innerHTML: '', textContent: '' });
        return nodes.get(id);
    } };
    let seq = 0;
    vm.runInNewContext(script, {
        URL, URLSearchParams, AbortController, document: doc, localStorage: { setItem() {}, removeItem() {} },
        location: { origin, hostname: 'openvibe.network', search: query, replace: (u) => visits.push(u) },
        setTimeout(fn, delay) { const id = ++seq; timers.set(id, { delay, fn }); return id; },
        clearTimeout(id) { timers.delete(id); },
        fetch(u, opts) {
            requests.push([u, opts]);
            if (u === '/api/sso/targets') return Promise.resolve({ json: async () => ({ targets }) });
            if (u === '/api/auth/logout') return logout;
            return Promise.resolve({ type: 'opaque', status: 0 });
        },
    });
    await tick();
    return { nodes, visits, requests, async timer(ms) {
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
    const closing = await run('?action=logout&next=%2Fwallet', { logout: session });
    assert.equal(closing.requests[1][1].method, 'POST');
    assert.deepEqual(closing.visits, [], 'never return while the server cookie-clear response is pending');
    done({ ok: true, json: async () => ({ ok: true }) }); await tick();
    assert.deepEqual(closing.visits, ['/wallet']);

    const blocked = await run('?action=logout&next=%2Fwallet', { logout: new Promise(() => {}) });
    await blocked.timer(3000);
    assert.match(blocked.nodes.get('note').textContent, /did not confirm sign-out/);
    assert.equal(blocked.nodes.get('skip').textContent, 'Continue');
    await blocked.timer(1600);
    assert.deepEqual(blocked.visits, ['/wallet'], 'a failed acknowledgment still has a bounded return');

    const lost = await run('?action=login&step=1&next=%2F', { targets: [my] });
    assert.match(lost.nodes.get('list').innerHTML, /OpenVibe.My · Not confirmed/);
    await lost.timer(450);
    assert.match(lost.nodes.get('note').textContent, /did not confirm the change/);
    console.log('my-fanout-completion: additive skip, accurate My status, and bounded Network logout acknowledgment');
})().catch((err) => { console.error(err); process.exitCode = 1; });
