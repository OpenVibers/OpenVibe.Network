'use strict';
// Your machines on /my#machines and /machines (plan L34). my/machines.js on a tiny DOM, with Network's machines hub
// answered by hand: each machine shows its state, what it runs and its roles as switches; a switch saves its own
// role, numbered in the order it was tapped; Rename saves on Enter; Revoke asks a second time in the page; "Pair a machine" shows the code and the command
// and watches for the machine to arrive; no machines, and signed out, each say so.
//   node test/my-machines.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/machines.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public/my.html'), 'utf8');
const CORE = fs.readFileSync(path.join(__dirname, '..', 'public/js/my/core.js'), 'utf8');
const NOT_FOUND = require('../server/not-found');
const { page } = require('./helpers/machines-page');

const flush = () => new Promise((r) => setImmediate(r));
// A call as the page made it, without the tap's number (machines.js names each tap to the hub's fence).
const bare = (c) => c && [c[0], c[1], c[2] && Object.fromEntries(Object.entries(c[2]).filter(([k]) => k !== 'intent'))];
const ROLES = [{ id: 'codes.worker', name: 'Codes worker', shows: 'Runs your coding jobs.' }, { id: 'desks.host', name: 'Desk host', shows: 'Hosts desks.' }, { id: 'ai.host', name: 'AI host', shows: 'Serves your own models.' }];
const ago = (m) => new Date(Date.now() - m * 60000).toISOString();

// ── The page: a Machines part under Connections, reached at /machines too, its script loaded ──
assert.ok(/id="sec-machines" data-my-tab="connections"/.test(HTML) && HTML.includes('class="myf-row" href="#machines" data-part="machines"'), 'a Machines part and its row');
assert.ok(HTML.indexOf('<script src="/js/my/machines.js" defer>') > 0, 'its script');
assert.match(CORE, /'\/machines': 'machines'/, 'the /machines address opens it');
assert.match(CORE, /hash === 'pair' \? 'machines'/, '#pair opens Machines');
assert.match(CORE, /if \(routeSection === 'machines' && hash === 'pair'\) setTimeout\(\(\) => mcPair\(\), 0\)/, '#pair starts pairing');
assert.match(CORE, /if \(id === 'machines' && typeof loadMachines === 'function'\) loadMachines\(\);/, 'it loads when opened');
assert.ok(NOT_FOUND.ACCOUNT_HUB_PATHS.includes('/machines'), '/machines is the account hub, not a 404');
{
    // Every hub call skips the HTTP cache (11-14): a browser kept openvibe.link's old 301 to openvibe.network for
    // /api/v1/me/nodes/*, so the machine switches read 401 long after nginx stopped sending it.
    const vm = require('node:vm');
    const fn = (name) => { const at = CORE.indexOf(`async function ${name}(`); assert.ok(at >= 0, name); let depth = 0; for (let i = CORE.indexOf(') {', at) + 2; i < CORE.length; i++) { if (CORE[i] === '{') depth++; else if (CORE[i] === '}' && --depth === 0) return CORE.slice(at, i + 1); } return ''; };
    const seen = [];
    const ctx = { API: 'https://openvibe.link', API_CREDENTIALS: 'include', getAuthToken: () => null, localStorage: { setItem() {} }, document: {}, location: { protocol: 'https:' },
        AbortController, setTimeout, clearTimeout, fetch: async (url, o) => { seen.push([url, o.cache, o.credentials]); return { ok: true, headers: { get: () => null }, json: async () => ({}) }; } };
    vm.createContext(ctx);
    vm.runInContext(`${fn('fetchWithTimeout')}\n${fn('apiFetch')}\nthis.apiFetch = apiFetch;`, ctx);
    ctx.apiFetch('/api/v1/me/nodes/lnk_x/access-settings').then(() => {
        assert.deepStrictEqual(seen[0], ['https://openvibe.link/api/v1/me/nodes/lnk_x/access-settings', 'no-store', 'include'], 'a hub call never follows a cached redirect');
    }).catch((e) => { console.error(e); process.exit(1); });
}

(async () => {
    // ── Two machines: the online one first, its roles as switches ──
    let machines = [
        { id: 'dev_A', kind: 'onboard', online: false, name: 'Old laptop', os: 'Linux', last_seen_at: ago(120), roles: [], running: [] },
        { id: 'dev_B', kind: 'onboard', online: true, name: 'Studio PC', os: 'Windows 11', node_version: '0.31.0', roles: ['codes.worker'], running: [{ kind: 'codes.jobs', count: 2 }, { kind: 'models', count: 1, label: 'Llama 3' }, { kind: 'shell', count: 1 }], fleet: [{ agent: 'muse', installed: true, signed_in: true }], fleet_at: new Date().toISOString() },
    ];
    let p = page({ answers: (m, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'GET' && url === '/api/v1/machines') return { machines };
        const role = /^\/api\/v1\/machines\/dev_B\/roles\/(.+)$/.exec(url);
        if (m === 'POST' && role) {
            machines[1] = { ...machines[1], roles: [...machines[1].roles.filter((r) => r !== role[1]), ...(body.on ? [role[1]] : [])] };
            return { machine: machines[1] };
        }
        if (m === 'PATCH') return { machine: { ...machines[1], name: body.name } };
        if (m === 'POST' && /revoke$/.test(url)) return { machine: { ...machines[0] } };
        return {};
    } });
    await p.sandbox.loadMachines();
    const cards = p.ids['mc-list'].children;
    assert.deepStrictEqual(cards.map((c) => c.getAttribute('data-machine')), ['dev_B', 'dev_A'], 'online first');
    assert.match(cards[0].textContent, /Studio PC.*Online · working.*Windows 11 · Node 0\.31\.0/);
    // What it is doing now (network.machine@1's running), in plain words; a kind the page does not know is left out.
    const now = cards[0].all((n) => n.className === 'mc-running')[0];
    assert.ok(now && now.getAttribute('aria-label') === 'Running now', 'a list of what runs now');
    assert.deepStrictEqual(now.children.map((li) => li.textContent), ['2 coding tasks running', '1 AI model ready: Llama 3'], 'what it runs, in words');
    assert.ok(!/codes\.jobs|shell/.test(cards[0].textContent), 'never a raw kind');
    assert.ok(cards[1].all((n) => n.className === 'mc-running').every((u) => !u.children.length), 'an offline machine lists nothing running');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public/css/my.css'), 'utf8'), /\.mc-running:empty \{ display: none; \}/, 'an empty list is not shown');
    assert.deepStrictEqual([...p.sandbox.mcNowWords({ online: true, running: [{ kind: 'desks', count: 1 }, { kind: 'robots', count: 2 }] })], ['1 agent browser open', 'Drives 2 robots']);
    assert.deepStrictEqual([...p.sandbox.mcNowWords({ online: false, running: [{ kind: 'codes.jobs', count: 1 }] })], [], 'offline: nothing runs');
    assert.match(p.sandbox.mcCard({ id: 'dev_I', kind: 'onboard', online: true, name: 'Idle box', roles: [], running: [] }).textContent, /Idle box.*Online · idle/, 'online with nothing to do says idle');
    // A kind named like an object's own method is not a kind the page knows (it showed "[object Object]", "2", "false").
    assert.deepStrictEqual([...p.sandbox.mcNowWords({ online: true, running: [{ kind: 'toString', count: 1 }, { kind: 'constructor', count: 2 }, { kind: 'hasOwnProperty', count: 1 }] })], [], 'only the page\'s own kinds');
    // A label of 120 characters ending in an emoji stays whole (a cut by UTF-16 units left half of it: \uFFFD on screen).
    {
        const [said] = p.sandbox.mcNowWords({ online: true, running: [{ kind: 'models', count: 1, label: `${'a'.repeat(119)}\u{1F600}` }] });
        assert.ok(said.isWellFormed() && said.endsWith('\u{1F600}'), 'never half a character');
        const [long] = p.sandbox.mcNowWords({ online: true, running: [{ kind: 'models', count: 1, label: '\u{1F600}'.repeat(200) }] });
        assert.ok(long.isWellFormed() && Array.from(long.split(': ')[1]).length === 120, 'a long label is cut at 120 whole characters');
    }
    // Back on the page (mcReturn reads the machines again): the head says what the machine does now, not what it did
    // when the page was opened. Both ways: the work ended and it went offline; an idle one started working.
    {
        let list = [
            { id: 'dev_W', kind: 'onboard', online: true, name: 'Busy box', roles: [], running: [{ kind: 'codes.jobs', count: 2 }] },
            { id: 'dev_Z', kind: 'onboard', online: true, name: 'Quiet box', roles: [], running: [] },
        ];
        const q = page({ answers: (m, url) => (url === '/api/v1/machines/roles' ? { roles: ROLES } : m === 'GET' && url === '/api/v1/machines' ? { machines: list } : {}) });
        await q.sandbox.loadMachines();
        const head = (id) => {
            const card = q.ids['mc-list'].children.find((c) => c.getAttribute('data-machine') === id);
            return [card.all((n) => n.className.startsWith('mc-dot'))[0].className.trim(), card.all((n) => n.className === 'mc-state')[0].textContent,
                card.all((n) => n.className === 'mc-running').flatMap((u) => u.children.map((li) => li.textContent))];
        };
        assert.deepStrictEqual(head('dev_W'), ['mc-dot is-on', 'Online · working', ['2 coding tasks running']]);
        assert.deepStrictEqual(head('dev_Z'), ['mc-dot is-on', 'Online · idle', []]);
        list = [
            { id: 'dev_W', kind: 'onboard', online: false, name: 'Busy box', last_seen_at: ago(120), roles: [], running: [] },
            { id: 'dev_Z', kind: 'onboard', online: true, name: 'Quiet box', roles: [], running: [{ kind: 'desks', count: 1 }] },
        ];
        // The clock moved on past the page's 10 s between reads.
        const RealDate = Date;
        q.sandbox.Date = class extends RealDate { static now() { return RealDate.now() + 11000; } };
        await Promise.all(q.leave('visibilitychange'));
        assert.strictEqual(q.calls.filter((c) => c[0] === 'GET' && c[1] === '/api/v1/machines').length, 2, 'it read the machines again');
        assert.deepStrictEqual(head('dev_W'), ['mc-dot', 'Offline · seen 2 h ago', []], 'the work ended and it went offline');
        assert.deepStrictEqual(head('dev_Z'), ['mc-dot is-on', 'Online · working', ['1 agent browser open']], 'it started working');
    }
    // 11-12: every coding agent Codes runs, with the machine's own report of each; Muse's setup stays on the card.
    assert.match(cards[0].textContent, /Muse CodeSigned in on this machine\.Ready.*muse login.*--plan-logins.*install.ps1/, 'ready and Windows setup on its card');
    assert.match(cards[0].textContent, /Claude Code.*Codex.*OpenCode.*Command Code.*MiniMax Code.*Muse Code.*DeepSeek.*Aider/, 'every agent Codes runs');
    assert.match(cards[0].textContent, /Start a task here.*Set up agents on Codes/, 'the way to openvibe.codes');
    const noCard = { querySelector: () => null };
    assert.match(p.sandbox.mcAgentsBlock(noCard, { online: true, roles: ['codes.worker'], fleet: [{ agent: 'muse', installed: true, signed_in: false }] }).textContent, /Muse Code[^]*?Sign in/);
    assert.match(p.sandbox.mcAgentsBlock(noCard, { online: true, roles: ['codes.worker'], fleet: [{ agent: 'muse', installed: false, signed_in: false }] }).textContent, /Muse Code[^]*?Not installed/);
    assert.match(p.sandbox.mcAgentsBlock(noCard, { online: true, roles: [] }).textContent, /Run my coding tasks here/, 'a computer that does not run coding tasks offers to');
    assert.match(p.sandbox.mcAgentsBlock(noCard, { online: true, roles: ['codes.worker'] }).textContent, /has not listed its coding apps yet/);
    assert.match(p.sandbox.mcAgentsBlock(noCard, { online: true, roles: ['codes.worker'], fleet: [{ agent: 'muse', installed: true, signed_in: true }], fleet_at: ago(30) }).textContent, /Last reported 30 min ago/, 'an old reading says how old it is');
    assert.match(cards[1].textContent, /Offline · seen 2 h ago/);
    // 2026-11-12: the card in plain words, what it does for you apart from what it does for other people.
    assert.match(cards[0].textContent, /For you.*For others/, 'two separate tabs');
    assert.match(cards[0].textContent, /Run my coding tasks.*Give my agents a browser here.*Use the AI models on this computer/);
    assert.ok(!/Desk host|Codes worker|AI host/.test(cards[0].textContent), 'no catalogue jargon on the card');
    const boxes = cards[0].querySelectorAll('.mc-role-input');
    assert.deepStrictEqual(boxes.map((b) => [b.value, b.checked]), [['codes.worker', true], ['desks.host', false]], 'a switch per role, the machine\'s own on');

    // A role switch saves its own role, onto the list as the hub has it then, with the tap's number.
    boxes[1].checked = true; boxes[1].fire('change');
    await flush();
    const desks = p.calls.find((c) => c[0] === 'POST' && /\/roles\//.test(c[1]));
    assert.deepStrictEqual(bare(desks), ['POST', '/api/v1/machines/dev_B/roles/desks.host', { on: true }]);
    assert.ok(/^[A-Za-z0-9_-]{8,64}$/.test(desks[2].intent.view) && desks[2].intent.seq >= 1, 'the page and the tap, for the hub\'s fence');
    assert.match(p.ids['mc-status'].textContent, /picks this up within a minute/);
    // "Use the AI models on this computer" is the role and the owner's yes, saved together.
    const ai = cards[0].all((n) => n.tagName === 'INPUT' && /-ai$/.test(n.getAttribute('id') || ''))[0];
    ai.checked = true; ai.fire('change');
    await flush(); await flush();
    assert.deepStrictEqual(bare(p.calls.find((c) => /\/roles\/ai\.host$/.test(c[1]))), ['POST', '/api/v1/machines/dev_B/roles/ai.host', { on: true }], 'the role');
    assert.deepStrictEqual(bare(p.calls.find((c) => /\/ai-models$/.test(c[1]))), ['POST', '/api/v1/machines/dev_B/ai-models', { on: true }], 'and the owner\'s yes');

    // Rename on Enter.
    const rename = cards[0].all((n) => n.tagName === 'BUTTON' && /Rename/.test(n.textContent))[0];
    rename.fire('click');
    const input = cards[0].all((n) => n.className === 'mc-rename')[0];
    input.value = 'Edit bay'; input.fire('keydown', { key: 'Enter' });
    await flush();
    assert.deepStrictEqual(p.calls.find((c) => c[0] === 'PATCH'), ['PATCH', '/api/v1/machines/dev_B', { name: 'Edit bay' }]);

    // Revoke asks again, in the page; "Keep it" puts things back; "Revoke for good" revokes.
    const acts = cards[1].all((n) => n.className === 'mc-acts')[0];
    acts.children.find((n) => /Revoke/.test(n.textContent)).fire('click');
    assert.match(acts.textContent, /stops working for you at once/);
    acts.children.find((n) => /Keep it/.test(n.textContent)).fire('click');
    assert.ok(!p.calls.some((c) => /revoke$/.test(c[1])), 'nothing revoked on the first press');
    acts.children.find((n) => /Revoke/.test(n.textContent)).fire('click');
    acts.children.find((n) => /for good/.test(n.textContent)).fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'POST' && c[1] === '/api/v1/machines/dev_A/revoke'), 'revoked on the second');

    // ── The owner's controls (the removed page's): two switches that read Bot's state, the live screen, its
    // links, and the machine's desks. Each is a call to Network's hub route, which calls Bot as the person. ──
    const switchMachine = {
        id: 'dev_C', kind: 'onboard', online: true, name: 'Desk PC', roles: [], running: [],
        controls: {
            computer: true, agent_computer: true, watch_probe: false, level: 'ask', probe: true,
            screen: { available: true, live: false },
            desk: { available: true, screen: true, named: true, running: 1, max: 2, kinds: ['browser'] },
        },
    };
    p = page({ answers: (m, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'GET' && url === '/api/v1/machines') return { machines: [switchMachine] };
        if (m === 'POST' && /\/agent-computer$/.test(url)) { switchMachine.controls.agent_computer = body.on; return { machine: switchMachine }; }
        if (m === 'POST' && /\/watch-probe$/.test(url)) { switchMachine.controls.watch_probe = body.on; return { machine: switchMachine }; }
        if (m === 'POST' && /\/screen$/.test(url)) return { machine_id: 'dev_C', streaming: true, seconds: 600, desk: body.desk };
        if (m === 'GET' && /\/screen$/.test(url)) return { machine_id: 'dev_C', live: false, state: 'off', online: true };
        if (m === 'DELETE' && /\/screen$/.test(url)) return { stopped: true };
        if (m === 'GET' && /\/shares$/.test(url)) return { machine_id: 'dev_C', shares: [{ id: 'shr_abc', label: 'Staff room', control: false, desk: 'main' }] };
        if (m === 'DELETE' && /\/shares\/shr_abc$/.test(url)) return { revoked: true };
        if (m === 'GET' && /\/desks$/.test(url)) return { machine_id: 'dev_C', desks: [{ desk: 'desk-a', kind: 'browser', width: 1280, height: 720 }], max_desks: 2 };
        if (m === 'POST' && /\/desks\/desk-a\/stop$/.test(url)) return { stopped: 'desk-a' };
        if (m === 'POST' && /\/desks\/desk-a\/live$/.test(url)) return { machine_id: 'dev_C', desk: 'desk-a', seconds: 1800, channel_url: 'https://openvibe.live/@ana' };
        return {};
    } });
    await p.sandbox.loadMachines();
    const card = p.ids['mc-list'].children[0];
    assert.match(card.textContent, /Let my agents use this computer/);
    assert.match(card.textContent, /Let my watches check things from here/);
    // For other people: lending browsers needs a locked box for each; this computer has none, so it cannot.
    const lend = card.all((n) => n.tagName === 'INPUT' && /-lend$/.test(n.getAttribute('id') || ''))[0];
    assert.ok(lend && lend.disabled === true, 'no sandbox, no lending');
    assert.match(card.textContent, /cannot lend them.*--desk-host --shared/);
    const switches = card.all((n) => n.tagName === 'INPUT' && /-(agent|watch)$/.test(n.getAttribute('id') || ''));
    assert.deepStrictEqual(switches.map((b) => b.checked), [true, false], 'the switches start from Bot\'s own state');
    switches[0].checked = false; switches[0].fire('change');
    await flush();
    assert.deepStrictEqual(bare(p.calls.find((c) => /\/agent-computer$/.test(c[1]))), ['POST', '/api/v1/machines/dev_C/agent-computer', { on: false }], 'the agent switch saves on the person\'s click');

    const button = (text) => card.all((n) => n.tagName === 'BUTTON' && new RegExp(text).test(n.textContent))[0];
    button('Show my screen').fire('click');
    await flush();
    assert.deepStrictEqual(p.calls.find((c) => c[0] === 'POST' && /\/screen$/.test(c[1])), ['POST', '/api/v1/machines/dev_C/screen', { desk: 'main' }], 'ten minutes by the server\'s default');
    assert.ok(p.calls.some((c) => c[0] === 'GET' && /\/screen$/.test(c[1])), 'the picture waits for the machine to publish');
    button('Stop showing my screen').fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'DELETE' && /\/screen$/.test(c[1])), 'Stop reaches the machine');

    button('Screen links').fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'GET' && /\/shares$/.test(c[1])));
    assert.match(card.textContent, /Staff room/);
    const shareRevoke = card.all((n) => n.tagName === 'BUTTON' && n.parent && n.parent.className === 'mc-share-row')[0];
    shareRevoke.fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'DELETE' && c[1] === '/api/v1/machines/dev_C/shares/shr_abc'), 'revoking one link');

    button('See its desks').fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'GET' && /\/desks$/.test(c[1])));
    assert.match(card.textContent, /desk-a.*browser.*1280×720/);
    card.all((n) => n.tagName === 'BUTTON' && n.textContent === 'Stop')[0].fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'POST' && c[1] === '/api/v1/machines/dev_C/desks/desk-a/stop'), 'a desk stops from here');
    button('Go live with this desk').fire('click');
    await flush();
    assert.ok(p.calls.some((c) => c[0] === 'POST' && c[1] === '/api/v1/machines/dev_C/desks/desk-a/live'), 'the Live channel takes the desk with its warning first');
    assert.match(card.textContent, /openvibe\.live\/@ana/);
    // UI note #655 (12-13): a desk host's Screen tab starts a computer there; this one has no desks.host role yet.
    const startLinks = (c) => c.all((n) => n.tagName === 'A' && /Start a computer here/.test(n.textContent));
    assert.equal(startLinks(card).length, 0, 'not a desk host: no Start');
    {
        const hostMachine = { ...switchMachine, roles: ['desks.host'] };
        const hp = page({ answers: (m, url) => (url === '/api/v1/machines/roles' ? { roles: ROLES } : m === 'GET' && url === '/api/v1/machines' ? { machines: [hostMachine] } : {}) });
        await hp.sandbox.loadMachines();
        const start = startLinks(hp.ids['mc-list'].children[0])[0];
        assert.ok(start, 'a desk host: Start a computer here');
        assert.equal(start.getAttribute('href'), 'https://openvibe.computer/?where=dev_C#start', 'Computer opens with this machine chosen');
    }

    // ── What it is (Link v0.66): one line under the name, and the free disk when it runs low ──
    {
        const spec = { id: 'dev_S', kind: 'server', online: true, name: 'tower', roles: [], running: [], specs_words: 'Intel Core i7-7700 · 8 threads · 16 GB · Ubuntu 26.04', specs: { disk_free_gb: 9.5 } };
        const sp = page({ answers: (m, url) => (url === '/api/v1/machines/roles' ? { roles: ROLES } : m === 'GET' && url === '/api/v1/machines' ? { machines: [spec] } : {}) });
        await sp.sandbox.loadMachines();
        assert.match(sp.ids['mc-list'].children[0].textContent, /Intel Core i7-7700 · 8 threads · 16 GB · Ubuntu 26\.04 · 9\.5 GB free/);
    }

    // ── For other people: a shared desk host lends its browsers on the owner's click ──
    const lender = { id: 'dev_D', kind: 'server', online: true, name: 'ov-node-01', roles: ['desks.host'], running: [],
        controls: { computer: true, agent_computer: false, watch_probe: false, shared_desks: false, ai_models: false, level: 'trusted', probe: false,
            screen: { available: false, live: false }, desk: { available: true, sandboxed: true, max: 7 }, ai: { available: true, models: 2, offered: true } } };
    p = page({ answers: (m, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'GET' && url === '/api/v1/machines') return { machines: [lender] };
        if (m === 'POST' && /\/shared-desks$/.test(url)) { lender.controls.shared_desks = body.on; return { machine: lender }; }
        return {};
    } });
    await p.sandbox.loadMachines();
    const lcard = p.ids['mc-list'].children[0];
    assert.match(lcard.textContent, /Lend browsers to other people\u2019s agents.*Up to 7 browsers at once/);
    assert.match(lcard.textContent, /Its AI models also answer other people who chose community computers/);
    const lendBox = lcard.all((n) => n.tagName === 'INPUT' && /-lend$/.test(n.getAttribute('id') || ''))[0];
    assert.ok(lendBox.disabled !== true, 'a sandboxed computer may lend');
    lendBox.checked = true; lendBox.fire('change');
    await flush();
    assert.deepStrictEqual(bare(p.calls.find((c) => /\/shared-desks$/.test(c[1]))), ['POST', '/api/v1/machines/dev_D/shared-desks', { on: true }]);
    assert.match(p.ids['mc-status'].textContent, /lends browsers to other people\u2019s agents/);

    // ── For other people (2026-11-14): whole desktops and other people's coding tasks and agents, each only where the
    // machine can keep that work in a locked box; elsewhere the switch is off and says how to set the machine up ──
    const giver = { id: 'dev_G', kind: 'server', online: true, name: 'ov-node-01', roles: ['codes.worker', 'desks.host'], running: [],
        controls: { computer: true, shared_desks: true, shared_desktops: false, shared_jobs: false, level: 'trusted', probe: false,
            screen: { available: false, live: false }, desk: { available: true, sandboxed: true, max: 7, kinds: ['browser', 'desktop'] },
            ai: { available: false }, worker: { classes: ['code'], serve_others: true } } };
    const plainWorker = { id: 'dev_W', kind: 'server', online: true, name: 'tower', roles: ['codes.worker'], running: [],
        controls: { computer: true, shared_desks: false, level: 'trusted', screen: { available: false }, desk: { available: true, sandboxed: true, max: 2, kinds: ['browser'] },
            ai: { available: false }, worker: { classes: ['code'], serve_others: false } } };
    p = page({ answers: (m, url, body) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'GET' && url === '/api/v1/machines') return { machines: [giver, plainWorker] };
        if (m === 'POST' && /\/dev_G\/shared-desktops$/.test(url)) { giver.controls.shared_desktops = body.on; return { machine: giver }; }
        if (m === 'POST' && /\/dev_G\/shared-jobs$/.test(url)) { giver.controls.shared_jobs = body.on; return { machine: giver }; }
        return {};
    } });
    await p.sandbox.loadMachines();
    const [gcard, wcard] = p.ids['mc-list'].children;
    const box = (card, suffix) => card.all((n) => n.tagName === 'INPUT' && new RegExp(`-${suffix}$`).test(n.getAttribute('id') || ''))[0];
    assert.match(gcard.textContent, /Lend desktops to other people\u2019s agents.*A desktop counts as a whole desk: up to 7 at once/);
    assert.match(gcard.textContent, /Run other people\u2019s coding tasks, agents and tools.*never get your files, your sign-ins or your keys/);
    const flip = async (suffix, route, said) => {
        const b = box(gcard, suffix);
        assert.ok(b && b.disabled !== true, `${suffix}: a machine that can, may`);
        b.checked = true; b.fire('change');
        await flush();
        assert.deepStrictEqual(bare(p.calls.find((c) => c[1].endsWith(`/${route}`))), ['POST', `/api/v1/machines/dev_G/${route}`, { on: true }]);
        assert.match(p.ids['mc-status'].textContent, said);
    };
    await flip('lend-desktops', 'shared-desktops', /lends desktops to other people\u2019s agents/);
    await flip('jobs', 'shared-jobs', /runs other people\u2019s coding tasks, agents and tools/);
    assert.strictEqual(box(wcard, 'lend-desktops').disabled, true, 'a host that lends no desktops cannot');
    assert.match(wcard.textContent, /openvibe-link install --desk-host --shared --desktops/);
    assert.strictEqual(box(wcard, 'jobs').disabled, true, 'a worker that serves only its owner cannot');
    assert.match(wcard.textContent, /openvibe-link install --worker --serve-others/);

    // ── Pairing: the code and the command, then the machine arriving ──
    machines = [];
    p = page({ answers: (m, url) => {
        if (url === '/api/v1/machines/roles') return { roles: ROLES };
        if (m === 'POST' && url === '/api/v1/machines/pairings') return { pairing: { code: 'K7Q-4PX', installer: 'curl -fsSL https://openvibe.network/node/install | sh -s -- K7Q-4PX', expires_at: new Date(Date.now() + 600000).toISOString() } };
        if (m === 'GET' && url === '/api/v1/machines') return { machines };
        return {};
    } });
    await p.sandbox.loadMachines();
    assert.match(p.ids['mc-list'].textContent, /No machines yet\./, 'none yet: what pairing is for');
    await p.sandbox.mcPair();
    assert.strictEqual(p.ids['mc-pair'].hidden, false);
    assert.match(p.ids['mc-pair'].textContent, /K7Q-4PX/);
    assert.match(p.ids['mc-pair'].textContent, /curl -fsSL/);
    assert.match(p.ids['mc-pair'].textContent, /Waiting for your machine/);
    machines = [{ id: 'dev_N', kind: 'onboard', online: true, name: 'New box', roles: [], running: [] }];
    await p.tick(); await flush();
    assert.strictEqual(p.ids['mc-pair'].hidden, true, 'it arrived');
    assert.match(p.ids['mc-status'].textContent, /New box is paired/);

    // ── Signed out ──
    p = page({ answers: (m, url) => (url === '/api/v1/machines/roles' ? { roles: [] } : Object.assign(new Error('sign in'), { status: 401 })) });
    await p.sandbox.loadMachines();
    assert.match(p.ids['mc-list'].textContent, /Sign in to see your machines/);

    // ── A list that was not read (apiFetch gives {} for a 200 that was not JSON): it says so, never "No machines yet" ──
    p = page({ answers: (m, url) => (url === '/api/v1/machines/roles' ? { roles: [] } : {}) });
    await p.sandbox.loadMachines();
    assert.match(p.ids['mc-list'].textContent, /Your machines could not be read just now/);
    assert.doesNotMatch(p.ids['mc-list'].textContent, /No machines yet/);

    // §Y.1 A3 (11-13): a machine's system shows its maker's mark. Apple, Linux, Windows and Android are brand glyphs
    // (fa-brands): written as fa-solid they resolved to nothing and the cards showed a blank.
    {
        const { sandbox } = page({ answers: {} });
        const cls = (os) => sandbox.mcOsIcon(os).className;
        assert.strictEqual(cls('macOS 15.2'), 'fa-brands fa-apple');
        assert.strictEqual(cls('darwin'), 'fa-brands fa-apple', 'darwin is a Mac');
        assert.strictEqual(cls('Ubuntu 24.04 (linux)'), 'fa-brands fa-linux');
        assert.strictEqual(cls('Windows 11'), 'fa-solid fa-laptop', 'Windows has no mark on purpose: a laptop');
        assert.strictEqual(cls('Android 16'), 'fa-brands fa-android');
        assert.strictEqual(cls(''), 'fa-solid fa-laptop', 'an unknown system is a laptop');
        assert.ok(!/fa-solid fa-(apple|linux|windows|android)/.test(SRC), 'no brand mark is ever written as fa-solid');
    }
    // The pairing panel stays closed until "Pair a machine" (its own display:grid outranked the hidden attribute).
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'public/css/my.css'), 'utf8'), /\.mc-pair\[hidden\] \{ display: none; \}/);
    console.log('my machines: state, running, roles as switches saved whole, rename, a second press to revoke, pairing that watches for the machine, empty and signed out');
})().catch((e) => { console.error(e); process.exit(1); });
