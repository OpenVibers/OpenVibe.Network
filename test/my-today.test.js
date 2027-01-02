'use strict';
// The account home (plan L43; ask 152, 2027-01-01: "a short Home"). my/today.js runs here on a tiny DOM with sample
// answers from each API:
// - Live from people you follow, https only; the four actions (Go live, Messages, Ask Actor, Your files);
// - Continue: the newest history, one card per address, https only; your money from /api/coins in the top card;
// - Agents only while one runs, waits or needs a hand; with nothing at all, one kind line;
// - gone with their reads: On OpenVibe now, Your sites and Try next (they are the Apps tab), Your numbers, the chip;
// - an empty block stays out, and no API answer breaks the page.
// It also checks the page: no Quick Access grid, no email beside your name, Settings below.
//   node test/my-today.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/today.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public/my.html'), 'utf8');
const PROFILE = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/profile.js'), 'utf8');
const BOOT = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/boot.js'), 'utf8');
const TOOLS = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/tools.js'), 'utf8');

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.listeners = {}; this._text = ''; this.style = {}; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    prepend(k) { this.children.unshift(k); }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    remove() {}
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    click() { (this.listeners.click || []).forEach((fn) => fn({})); }
    scrollIntoView() { this.scrolled = true; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get href() { return this.attrs.href; }
    set href(v) { this.attrs.href = String(v); }
    get classList() { const n = this; return { add: (c) => { n.className += ` ${c}`; } }; }
    all(pred, out = []) { for (const c of this.children) { if (pred(c)) out.push(c); c.all(pred, out); } return out; }
}

function page() {
    const ids = {};
    for (const [, id] of HTML.matchAll(/id="((?:td-|me-|page-header|user-greeting|needs-you|today|coins|settings)[a-z-]*)"/g)) ids[id] = new Node('div');
    const shown = [];
    const sandbox = { setInterval: () => 1,
        document: { addEventListener: () => {}, getElementById: (id) => ids[id] || null, createElement: (t) => new Node(t), createTextNode: (t) => Object.assign(new Node('#text'), { _text: String(t) }), querySelector: () => null },
        console, Date, Number, String, Map, Set, Math, JSON, Promise,
        currentUser: { role: 'user' },
        showSection: (id) => shown.push(id),
        isAnonSession: () => false,
    };
    vm.runInNewContext(SRC, sandbox);
    return { ids, sandbox, shown };
}
const links = (n) => n.all((c) => c.tagName === 'A').map((a) => a.href);
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();

// ── The page: no Quick Access grid, no email next to your name, Settings below ──
assert.ok(!/Quick Access|showcase-grid|quick-access/.test(HTML), 'the Quick Access grid is gone');
assert.ok(!/buildDashboardShowcase/.test(TOOLS + BOOT), 'and its builder');
assert.match(HTML, /id="today"/);
assert.ok(HTML.indexOf('id="my-tabs"') < HTML.indexOf('id="today"') && HTML.indexOf('id="today"') < HTML.indexOf('<div class="settings"'), 'the tabs, then You, today (Home), then the other tabs\' parts');
assert.ok(!/user\.email \? ' · '/.test(PROFILE), 'the email is not beside your name (this page may be on a stream)');
assert.match(BOOT, /loadToday\(\)/, 'boot starts it');
assert.match(HTML, /id="coins"/, 'the navbar\'s OpenCoins chip (/my#coins) lands on Your money');
const CSS = fs.readFileSync(path.join(__dirname, '..', 'public/css/my.css'), 'utf8');
assert.ok(HTML.indexOf('<div class="settings"') < HTML.indexOf('class="myf-parts"') && HTML.indexOf('class="myf-parts"') < HTML.indexOf('id="sec-anon"'), 'the parts are one block: the rows, then every part');
const FRAME_CSS = fs.readFileSync(path.join(__dirname, '..', 'public/css/my-frame.css'), 'utf8');
assert.match(FRAME_CSS, /@media \(min-width: 900px\) \{[\s\S]*\.settings \{ display: grid; grid-template-columns: 280px minmax\(0, 1fr\)/, 'on a computer the rows stand beside the open part');

(async () => {
    // ── Everything at once ──
    let p = page();
    p.sandbox.currentUser = { role: 'streamer' };
    p.sandbox.renderNow({ live: [
        { username: 'goosely', name: 'Goosely', title: 'Geese at dawn', viewers: 9, thumbnail: 'https://openvibe.live/t/g.jpg', url: 'https://openvibe.live/@goosely' },
        { username: 'maticus', name: 'Maticus', title: 'LOOI', viewers: 0, thumbnail: 'javascript:alert(1)', url: 'https://openvibe.live/@maticus' },
    ], following: 14, anyone_live: 5 });
    assert.strictEqual(p.ids['td-now'].hidden, false);
    assert.deepStrictEqual(links(p.ids['td-live']), ['https://openvibe.live/@goosely', 'https://openvibe.live/@maticus']);
    assert.strictEqual(p.ids['td-live'].all((c) => c.tagName === 'IMG').length, 1, 'only an https thumbnail is shown');
    assert.strictEqual(p.ids['td-now-sub'].textContent, '2 of the 14 you follow');
    assert.ok(!/td-chips|live on OpenVibe now/.test(HTML + SRC), 'no "n live on OpenVibe now" chip (ask 152)');

    // Home's four actions (ask 152): one row, the rest is in the bar and the tabs.
    p.sandbox.renderActions();
    const acts = p.ids['me-acts'];
    assert.deepStrictEqual(acts.children.map((a) => a.children[1].textContent), ['Go live', 'Messages', 'Ask Actor', 'Your files']);
    assert.deepStrictEqual(links(acts), ['https://openvibe.live/broadcast', 'https://openvibe.chat/messages', 'https://openvibe.chat/vibe', 'https://openvibe.download/files'], 'every action is a real link first');
    p.sandbox.currentUser = { role: 'user' };
    p.sandbox.renderActions();
    assert.strictEqual(acts.children[0].children[1].textContent, 'Go live', 'anyone may go live from the browser');

    // Gone from Home with their loaders and reads (ask 152): On OpenVibe now, Your sites and Try next, Your numbers.
    for (const gone of ['td-net', 'td-nums', 'td-sites', 'td-try', 'my-recent-tools']) assert.ok(!HTML.includes(`id="${gone}"`), `no #${gone}`);
    for (const fn of ['renderNet', 'tdNowCards', 'renderSites', 'renderStuff', 'TD_TRY']) assert.ok(!SRC.includes(fn), `no ${fn}`);
    for (const read of ['/api/frame', '/api/v1/me/try-next', '/api/themes/me/sites', '/api/v1/me/nodes', '/api/notifications/unread-count']) assert.ok(!SRC.includes(read), `Home does not read ${read}`);
    assert.ok(!/loadRecentTools|renderYourTools/.test(TOOLS + PROFILE), 'nor Your tools (Apps has them)');

    p.sandbox.renderContinue({ items: [
        { title: 'Geese at dawn', url: 'https://openvibe.live/@goosely', service: 'live', service_label: 'Live', updated_at: ago(5) },
        { title: 'Geese at dawn', url: 'https://openvibe.live/@goosely', service: 'live', updated_at: ago(50) },
        { title: 'My theme', url: 'https://openvibe.design/themes/mine', service: 'design', icon: 'fa-palette', updated_at: ago(130) },
        { title: 'Odd', url: 'javascript:alert(1)', service: 'live', updated_at: ago(1) },
    ] });
    assert.deepStrictEqual(links(p.ids['td-continue-list']), ['https://openvibe.live/@goosely', 'https://openvibe.design/themes/mine'], 'one card per address, https only');
    assert.match(p.ids['td-continue-list'].textContent, /Live · 5 min ago/);
    assert.match(p.ids['td-continue-list'].textContent, /2 h ago/);

    p.sandbox.renderMoney({ balance: 1240, vibes: 30 });
    assert.deepStrictEqual([p.ids.coins.hidden, p.ids['td-coins'].textContent, p.ids['td-vibes'].textContent, p.ids['td-vibes-row'].hidden], [false, (1240).toLocaleString(), '30', false]);
    // UI note #502 (12-11): at par (vibes_scale 2) 400 hundredths are 4.00 Vibes, as the bar shows them, never "400".
    p.sandbox.renderMoney({ balance: 1240, vibes: 400, vibes_scale: 2 });
    assert.strictEqual(p.ids['td-vibes'].textContent, (4).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    // The top card (ask 152 §1): two plain numbers and Wallet, no last-transaction sentence and no Tip a creator.
    assert.ok(!/td-money-last|me-tip|Tip a creator/.test(HTML), 'no last change and no Tip a creator in the card');

    p.sandbox.renderMachineSummary({ machines: [{ name: 'Studio PC', online: true }, { name: 'Laptop', online: false }, { id: 'revoked', revoked_at: 'x', online: true }] });
    assert.strictEqual(p.ids['td-machines-count'].textContent, '2 paired');
    assert.strictEqual(p.ids['td-machines-state'].textContent, '1 online now · Studio PC');
    assert.strictEqual(p.ids['td-machines-summary'].hidden, false);
    // The list could not be read (OpenVibe.Bot slow or down: the read failed, or a 200 that was not JSON gave {}):
    // the card goes away, never "0 paired" and an offer to pair.
    for (const unread of [null, {}, { machines: 'x' }]) {
        p.sandbox.renderMachineSummary({ machines: [{ name: 'Studio PC', online: true }] });
        p.sandbox.renderMachineSummary(unread);
        assert.strictEqual(p.ids['td-machines-summary'].hidden, true, `no card for ${JSON.stringify(unread)}`);
        assert.doesNotMatch(p.ids['td-machines-count'].textContent, /0 paired/);
        assert.doesNotMatch(p.ids['td-machines-state'].textContent, /Pair a computer/);
    }
    // Truly none: the card says so and offers pairing.
    p.sandbox.renderMachineSummary({ machines: [] });
    assert.deepStrictEqual([p.ids['td-machines-summary'].hidden, p.ids['td-machines-count'].textContent], [false, '0 paired']);
    assert.match(p.ids['td-machines-state'].textContent, /Pair a computer/);

    // upstream-missing-list-is-unavailable (review of #1865): the card as the page draws it from the real route. The
    // hub's GET /api/v1/machines and its Bot client run as they do in Network; only Bot's HTTP answer is made up. A 200
    // from Bot without a list was turned into {"machines":[]} by the route, so the card said "0 paired" and offered
    // to pair: now the route answers 503 and the card stays hidden. Bot's own [] is still none, and a list still counts.
    {
        const crypto = require('crypto');
        const http = require('http');
        const express = require('express');
        const { ids, serviceAuth } = require('openvibe-contracts');
        const machines = require('../server/registry/machines');
        const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
        const issuer = 'https://openvibe.network';
        let botSays = null;   // { status, body } Bot answers to GET /api/v1/machines
        const fetchImpl = async () => new Response(typeof botSays.body === 'string' ? botSays.body : JSON.stringify(botSays.body),
            { status: botSays.status, headers: { 'content-type': 'application/json' } });
        const bot = machines.createBotClient({ baseUrl: 'http://bot.test', privateKey: keys.privateKey, issuer, fetchImpl });
        const app = express();
        app.use('/api/v1/machines', machines.routers({ bot, requireAuth: (req, res) => res.status(401).end(), publicKey: keys.publicKey, issuer }).hub);
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const person = `usr_${ids.ulid()}`;
        const token = serviceAuth.signServiceToken({ iss: issuer, sub: 'svc:codes', actor_type: 'service', aud: ['openvibe.network'],
            cap: [machines.READ], on_behalf_of: person, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, jti: `tok_${ids.ulid()}` }, keys.privateKey);
        // core.js's apiFetch, as it treats an answer: the JSON, {} for a body that is not JSON, and a throw when not ok.
        const asked = [];
        const apiFetch = async (p) => {
            if (p !== '/api/v1/machines') throw Object.assign(new Error('down'), { status: 503 });
            const res = await fetch(`http://127.0.0.1:${server.address().port}${p}`, { headers: { authorization: `Bearer ${token}` } });
            let data = {};
            try { data = await res.json(); } catch { /* */ }
            asked.push(res.status);
            if (!res.ok) throw Object.assign(new Error(data.detail || 'Request failed'), { status: res.status });
            return data;
        };
        const drawn = async (status, body) => {
            botSays = { status, body };
            const q = page();
            q.sandbox.apiFetch = apiFetch;
            await q.sandbox.loadToday();
            return q.ids;
        };
        const dev = () => `dev_${ids.ulid()}`;
        try {
            for (const body of [{}, { machines: null }, { machines: 'x' }, { machines: { a: 1 } }, { devices: [{ id: dev(), online: true }] }]) {
                const t = await drawn(200, body);
                assert.strictEqual(asked.at(-1), 503, `the route does not invent a list from ${JSON.stringify(body)}`);
                assert.strictEqual(t['td-machines-summary'].hidden, true, `no card for Bot's ${JSON.stringify(body)}`);
                assert.doesNotMatch(t['td-machines-count'].textContent, /paired/);
                assert.doesNotMatch(t['td-machines-state'].textContent, /Pair a computer/);
            }
            let t = await drawn(200, 'not json');
            assert.deepStrictEqual([asked.at(-1), t['td-machines-summary'].hidden], [503, true], 'a 200 that is not JSON is not read either');
            t = await drawn(503, { code: 'registry.bot_unavailable' });
            assert.deepStrictEqual([asked.at(-1), t['td-machines-summary'].hidden], [503, true], 'Bot down: no card');
            t = await drawn(200, { machines: [{ id: dev(), name: 'Studio PC', online: true }, { id: dev(), name: 'Laptop', online: false }] });
            assert.deepStrictEqual([asked.at(-1), t['td-machines-summary'].hidden, t['td-machines-count'].textContent, t['td-machines-state'].textContent],
                [200, false, '2 paired', '1 online now · Studio PC'], 'a list read still counts');
            t = await drawn(200, { machines: [] });
            assert.deepStrictEqual([asked.at(-1), t['td-machines-summary'].hidden, t['td-machines-count'].textContent], [200, false, '0 paired'], "Bot's own [] is none");
            assert.match(t['td-machines-state'].textContent, /Pair a computer/);
        } finally {
            await new Promise((r) => server.close(r));
        }
    }

    // ── Needs you (plan §4): the Action Center's waiting items, one button each, above the hero ──
    p = page();
    assert.ok(HTML.indexOf('id="page-header"') < HTML.indexOf('id="needs-you"'), 'the person is first');
    assert.ok(HTML.indexOf('id="needs-you"') < HTML.indexOf('id="me-acts"'), 'actions follow Needs you');
    p.sandbox.renderNeedsYou({ buckets: { waiting: [
        { service: 'network', id: 'cnf_1', kind: 'approval', title: 'Run a command', summary: 'Trip planner asks to run a command', agent: 'Trip planner', href: 'https://openvibe.network/my#approvals', actions: ['approve', 'decline', 'open'] },
        { service: 'actor', id: 'tsk_1', kind: 'agent_task', title: 'Find three cheap flights', summary: 'Read 4 pages', href: 'https://openvibe.actor/tasks/tsk_1', actions: ['open'] },
    ] } }, { confirmations: [{ id: 'cnf_1', capability: 'computer.command', details: { command: 'rm -rf /tmp/actor-gate-proof', reason: 'Clean up a test file', arguments: { raw: true } }, resources: [{ type: 'machine', name: 'devprobe' }] }] });
    assert.strictEqual(p.ids['needs-you'].hidden, false);
    assert.strictEqual(p.ids['needs-you-sub'].textContent, '2 things waiting');
    const rows = p.ids['needs-you-list'].children;
    assert.strictEqual(rows.length, 2);
    // Plan 378: a Network approval is never one tap from here; its one button is Review, named for the request.
    assert.deepStrictEqual(rows[0].all((c) => c.tagName === 'BUTTON').map((b) => b.textContent), ['Review'], 'Review, no inline approve or decline');
    assert.strictEqual(rows[0].all((c) => c.tagName === 'H3')[0].textContent, 'Run a command on devprobe');
    assert.match(rows[0].textContent, /rm -rf \/tmp\/actor-gate-proof/);
    assert.doesNotMatch(rows[0].textContent, /"arguments"|\[object Object\]/, 'structured arguments stay hidden');
    assert.match(rows[0].textContent, /Details/);
    assert.strictEqual(rows[1].all((c) => c.tagName === 'A')[0].href, 'https://openvibe.actor/tasks/tsk_1', 'an open item links its page');
    // An agent known only by its id is not shown by it; Try again stays one tap.
    p.sandbox.renderNeedsYou({ buckets: { waiting: [
        { service: 'actor', id: 'apr_1', kind: 'approval', title: 'Run a command', agent: 'agt01M6VEKFK36XWYB3CSY1RE60YN', href: 'https://openvibe.actor/me/approvals/apr_1', actions: ['approve', 'open'] },
        { service: 'actor', id: 'tsk_2', kind: 'agent_task', title: 'Summarise the inbox', href: 'https://openvibe.actor/tasks/tsk_2', actions: ['retry', 'open'] },
        // An approval of one of the new kinds (plan HO1): the kind in plain words, the agent by its name, and
        // the approval's own page. Review opens it; the hub never approves with one tap.
        { service: 'actor', id: 'apr_publish', kind: 'approval', title: 'Publish your post on openvibe.blog', summary: 'publishing for others to see · Weekly digest', agent: 'Vibe', href: 'https://openvibe.actor/me/approvals/apr_publish', actions: ['approve', 'decline', 'open'] },
    ] } });
    const two = p.ids['needs-you-list'].children;
    assert.ok(!/agt01M6/.test(two[0].textContent), 'a raw agent id is left out');
    assert.strictEqual(two[0].all((c) => c.tagName === 'A')[0].href, 'https://openvibe.actor/me/approvals/apr_1', 'Review opens the approval');
    assert.strictEqual(two[1].all((c) => c.tagName === 'BUTTON')[0].textContent, 'Try again');
    assert.match(two[2].textContent, /publishing for others to see/, 'the kind of the act is in plain words');
    assert.match(two[2].textContent, /Weekly digest/, 'the thread it came from');
    assert.match(two[2].textContent, /Vibe/, 'the agent by its name');
    assert.strictEqual(two[2].all((c) => c.tagName === 'A')[0].href, 'https://openvibe.actor/me/approvals/apr_publish');
    assert.strictEqual(two[2].all((c) => c.tagName === 'BUTTON').length, 0, 'no one-tap approve on an approval');
    p.sandbox.renderNeedsYou({ buckets: { waiting: [] } });
    assert.strictEqual(p.ids['needs-you'].hidden, true, 'an empty queue leaves the section out');

    // ── Agents (plan 61): the phone's way into the Action Center, counted from the lists it opens ──
    p = page();
    assert.ok(HTML.indexOf('id="me-acts"') < HTML.indexOf('id="me-agents"') && HTML.indexOf('id="me-agents"') < HTML.indexOf('id="today"'), 'Agents sits under the quick actions');
    assert.match(HTML, /<a class="me-agents" id="me-agents" data-my-tab="home" href="#notifications" hidden>/, 'hidden until today.js has drawn it, a real link first');
    assert.match(CSS, /\.me-agents \{[^}]*min-height: 56px/, 'a tap target taller than 44 px');
    assert.doesNotMatch(CSS, /@media[^{]*\{[^}]*\.me-agents\b[^}]*display: none/, 'no screen size hides it');
    assert.match(CSS, /\.link-hub :is\([^)]*#me-agents/, 'the Machines hub alone leaves it out');
    const agents = p.ids['me-agents'];
    agents.hidden = true;
    const task = (id) => ({ service: 'actor', id, kind: 'agent_task', title: id });
    const queue = { buckets: { running: [task('r1'), task('r2')], waiting: [task('w1')], scheduled: [], done: [task('d1'), task('d2'), task('d3')], failed: [task('f1')] },
        counts: { running: 9, waiting: 9, scheduled: 9, done: 9, failed: 9 } };
    p.sandbox.renderAgents(queue);
    assert.strictEqual(agents.hidden, false);
    assert.strictEqual(p.ids['me-agents-counts'].textContent, '2 running1 waiting for you3 done today1 needs a hand', 'each count is the length of its list, never the answer\'s counts; a zero is left out');
    assert.deepStrictEqual(p.ids['me-agents-counts'].children.map((c) => c.getAttribute('data-b')), ['running', 'waiting', 'done', 'failed'], 'each state its own chip');
    assert.strictEqual(agents.getAttribute('aria-label'), 'Agents: 2 running, 1 waiting for you, 3 done today, 1 needs a hand');
    // A tap opens the Action Center with this page's own session, read at the tap. The shared bell's openActions sends
    // the token the bell got in loadUser, and before that (a slow or failed /api/auth/me) it had none: the Action
    // Center opened signed out while this row counted the person's work.
    const turn = () => new Promise((r) => setImmediate(r));
    const opened = [];
    const bell = [];
    p.sandbox.API = 'https://openvibe.network';
    let token = 'tok-A';
    p.sandbox.getAuthToken = () => token;
    p.sandbox.OpenVibeNotifications = { openActions: (anchor) => bell.push(anchor) };   // init() not called yet
    const scripts = [];
    p.sandbox.document.head = { appendChild: (s) => scripts.push(s) };
    agents.click();
    await turn();
    assert.deepStrictEqual([scripts.length, scripts[0] && scripts[0].src, bell.length], [1, '/shared/action-center.js', 0], 'the Action Center is loaded from this host, not through a bell with no token');
    p.sandbox.OpenVibeActionCenter = { toggle: (o) => opened.push(o) };
    scripts[0].onload();
    await turn();
    assert.deepStrictEqual([opened.length, opened[0].anchor === agents, opened[0].apiBase, p.shown.length], [1, true, 'https://openvibe.network', 0], 'a tap opens the Action Center, anchored on the row');
    assert.strictEqual(await opened[0].token(), 'tok-A', 'as the person who is signed in, before the bell has a token');
    token = 'tok-A2';
    assert.strictEqual(await opened[0].token(), 'tok-A2', 'the token is read when the Action Center asks, so a renewed one is used');
    p.sandbox.renderAgents(queue);
    agents.click();
    await turn();
    assert.deepStrictEqual([opened.length, scripts.length], [2, 1], 'drawn again, one tap still opens it once, loaded once');
    {
        const q = page();
        const failed = [];
        q.sandbox.document.head = { appendChild: (s) => failed.push(s) };
        q.sandbox.renderAgents(queue);
        q.ids['me-agents'].click();
        await turn();
        failed[0].onerror();
        await turn();
        assert.deepStrictEqual(q.shown, ['notifications'], 'when the Action Center does not load, the Notifications section below');
    }
    p.sandbox.renderAgents({ buckets: { running: [], waiting: [], scheduled: [], done: [], failed: [] } });
    assert.strictEqual(p.ids['me-agents-counts'].textContent, 'Nothing running or waiting');
    assert.strictEqual(agents.hidden, true, 'ask 152: nothing runs or waits, so no Agents row');
    p.sandbox.renderAgents({ buckets: { running: [], waiting: [], scheduled: [task('s1')], done: [task('d1')], failed: [] } });
    assert.strictEqual(agents.hidden, true, 'only done or scheduled work: still no row');
    p.sandbox.renderAgents({ buckets: { running: [], waiting: [], scheduled: [], done: [], failed: [task('f1')] } });
    assert.strictEqual(agents.hidden, false, 'a task that needs a hand shows it');
    // An answer without the lists is not "nothing": apiFetch hands back {} for a 200 that was not JSON (a proxy's page).
    p.sandbox.renderAgents({});
    assert.strictEqual(p.ids['me-agents-counts'].textContent, 'See what your agents are doing', 'no lists: never "nothing running"');
    p.sandbox.renderAgents({ buckets: null, counts: { running: 0 } });
    assert.strictEqual(p.ids['me-agents-counts'].textContent, 'See what your agents are doing');
    // A slow or failing agent service is left out of the answer (partial, named in sources): its empty lists are not
    // "nothing", so the row does not say so; what did answer still counts.
    const none = { running: [], waiting: [], scheduled: [], done: [], failed: [] };
    p.sandbox.renderAgents({ buckets: none, partial: true, sources: { network: 'ok', actor: 'timeout', codes: 'unavailable', ai: 'timeout', domains: 'ok' } });
    assert.deepStrictEqual([p.ids['me-agents-counts'].textContent, agents.getAttribute('aria-label')], ['See what your agents are doing', 'Agents: See what your agents are doing'], 'a partial empty answer never reads as nothing running');
    p.sandbox.renderAgents({ buckets: { ...none, waiting: [task('w1')] }, partial: true, sources: { network: 'ok', actor: 'timeout' } });
    assert.strictEqual(p.ids['me-agents-counts'].textContent, '1 waiting for you', 'a partial answer still counts what came');
    agents.hidden = true;
    p.sandbox.renderAgents(null);
    assert.deepStrictEqual([agents.hidden, p.ids['me-agents-counts'].textContent], [true, 'See what your agents are doing'], 'no answer: no row (the ✦ beside the bell opens the queue)');
    // Approving in Needs you takes the item out of the Agents count as well.
    p.sandbox.apiFetch = () => Promise.resolve({ item: {} });
    p.sandbox.toast = () => {};
    p.sandbox.document.querySelectorAll = () => [];
    p.sandbox.renderAgents(queue);
    const retry = { service: 'actor', id: 'w1', kind: 'agent_task', title: 'w1', actions: ['retry', 'open'] };
    await p.sandbox.nyDo(retry, 'retry', Object.assign(new Node('button'), { textContent: 'Try again', closest: () => null }));
    assert.strictEqual(p.ids['me-agents-counts'].textContent, '2 running3 done today1 needs a hand');
    // loadToday draws it from the same answer the Needs you list reads.
    p = page();
    p.ids['me-agents'].hidden = true;
    p.sandbox.apiFetch = (url) => url === '/api/v1/me/actions' ? Promise.resolve(queue) : Promise.reject(new Error('down'));
    await p.sandbox.loadToday();
    assert.deepStrictEqual([p.ids['me-agents'].hidden, p.ids['me-agents-counts'].textContent], [false, '2 running1 waiting for you3 done today1 needs a hand']);

    // ── Nothing to show: each block stays out, and one kind line says where to start ──
    p = page();
    p.sandbox.renderNow({ live: [], following: 0, anyone_live: 4 });
    assert.strictEqual(p.ids['td-now'].hidden, true, 'nobody you follow is live: no Live row, and no chip about anyone else');
    p.sandbox.renderContinue(null);
    assert.strictEqual(p.ids['td-continue'].hidden, true);
    p.sandbox.renderMoney(null, null);
    assert.strictEqual(p.ids.coins.hidden, true, 'no coins answer: no money block');
    for (const id of ['needs-you', 'me-agents']) p.ids[id].hidden = true;
    p.ids['td-empty'].hidden = true;
    p.sandbox.apiFetch = (url) => Promise.resolve(url === '/api/v1/me/actions' ? { buckets: { running: [], waiting: [], scheduled: [], done: [], failed: [] } } : url === '/api/history?limit=30' ? { items: [] } : {});
    await p.sandbox.loadToday();
    assert.strictEqual(p.ids['td-empty'].hidden, false, 'with nothing at all, the kind line');
    assert.match(HTML, /id="td-empty" data-my-tab="home" hidden>Nothing waits for you\. Find a place in <a href="#apps">Apps<\/a>, or <a href="https:\/\/openvibe\.live\/broadcast">go live<\/a>\./);
    p.sandbox.renderAgents({ buckets: { running: [task('r1')], waiting: [], scheduled: [], done: [], failed: [] } });
    assert.strictEqual(p.ids['td-empty'].hidden, true, 'an agent at work: the line steps aside');

    // ── Every API down: the page still draws ──
    p = page();
    p.sandbox.apiFetch = () => Promise.reject(Object.assign(new Error('down'), { status: 503 }));
    await p.sandbox.loadToday();
    assert.ok(/td-ready/.test(p.ids.today.className), 'drawn');
    assert.ok(!/user-greeting|Good afternoon/.test(HTML + SRC), 'no greeting above your name (ask 152)');
    assert.ok(!/coins\/me\/history/.test(SRC), 'and no read for the last change it showed');
    assert.strictEqual(p.ids['me-agents'].hidden, true, 'and no Agents row without an answer');

    console.log('my today: live follows, four actions, continue, money; agents only at work; the removed blocks and their reads gone; empty blocks stay out; APIs down still draws');
})().catch((e) => { console.error(e); process.exit(1); });
