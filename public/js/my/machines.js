/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — account hub (/my#machines, /machines): your machines (plan L34, the machines hub).
   Each machine you paired: whether it is online, what it runs, the roles it plays for you (Codes jobs, desks, your
   own models, a robot), a new name, and revoking it. "Pair a machine" shows a one-time code and the command to run,
   then watches for the machine to arrive. Pairing and roles only ever come from your own session (Network refuses an
   app's token there). Classic script, global scope: my/core.js's apiFetch and showSection; built from DOM nodes.
   ═══════════════════════════════════════════════════════════════ */
let mcRoles = null;        // the catalogue: [{ id, name, installs, shows }]
let mcWatch = 0;           // the timer that watches for a newly paired machine

function mcEl(tag, cls, kids, attrs) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    for (const k in attrs || {}) n.setAttribute(k, attrs[k]);
    (kids || []).forEach((c) => { if (c != null) n.append(c); });
    return n;
}
const mcIcon = (name) => mcEl('i', `fa-solid ${name}`, [], { 'aria-hidden': 'true' });
// A machine's system as its maker's mark (§Y.1 A3, 11-13: the cards showed blank icons). Apple, Linux, Windows and Android
// are brand glyphs, so they need fa-brands: as fa-solid they resolve to nothing. Windows has no mark on purpose (Microsoft
// asked that its marks not be redistributed; Shared's brands.js leaves them out), so it is a laptop, like anything else.
function mcOsIcon(os) {
    const o = String(os || '').toLowerCase();
    const brand = /mac|darwin|ios/.test(o) ? 'fa-apple' : /android/.test(o) ? 'fa-android' : /linux|ubuntu|debian|fedora|arch/.test(o) ? 'fa-linux' : null;
    return brand ? mcEl('i', `fa-brands ${brand}`, [], { 'aria-hidden': 'true' }) : mcIcon('fa-laptop');
}
function mcAgo(at) {
    const t = Date.parse(at);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 90) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return `${Math.round(s / 86400)} d ago`;
}
const MC_KIND = { onboard: 'This computer', bridge: 'A bridge', server: 'A server' };
const MC_ROLE_ICON = { 'codes.worker': 'fa-code', 'desks.host': 'fa-display', 'ai.host': 'fa-microchip', 'bot.robot': 'fa-robot' };
/* The words a person reads (2026-11-12, the owner: "easy to understand for layman's"). The catalogue's names (Codes
   worker, Desk host, AI host) stay the API's; the card says what each does, for whom. */
const MC_SHORT = { 'codes.worker': 'Runs my coding tasks', 'desks.host': 'Browsers for my agents', 'ai.host': 'My AI models', 'bot.robot': 'My robot' };

/* What the machine is doing right now (network.machine@1's running: Bot's count of what its Link reports), in plain
   words. Only an online machine runs anything; a kind the page does not know is left out, never shown as an id. */
const MC_NOW = {
    'codes.jobs': (n) => (n === 1 ? '1 coding task running' : `${n} coding tasks running`),
    desks: (n) => (n === 1 ? '1 agent browser open' : `${n} agent browsers open`),
    models: (n, label) => (n === 1 ? '1 AI model ready' : `${n} AI models ready`) + (label ? `: ${label}` : ''),
    robots: (n) => (n === 1 ? 'Drives 1 robot' : `Drives ${n} robots`),
};
/** At most `n` characters, never half of one (an emoji is two UTF-16 units: a cut between them shows as \uFFFD). */
const mcCut = (text, n) => Array.from(String(text).slice(0, 2 * n)).slice(0, n).join('');
function mcNowWords(m) {
    if (!m || m.online !== true || !Array.isArray(m.running)) return [];
    // Own keys only: a kind such as "toString" or "constructor" is not one the page knows.
    return m.running.filter((r) => r && Object.prototype.hasOwnProperty.call(MC_NOW, r.kind) && Number.isInteger(r.count) && r.count > 0)
        .slice(0, 4).map((r) => MC_NOW[r.kind](r.count, typeof r.label === 'string' ? mcCut(r.label, 120) : ''));
}
/** The head as the machine is now: online or not, and what it is doing. A read on return to the page redraws it too. */
function mcPaintNow(s) {
    const m = s.m, now = mcNowWords(m);
    if (s.dot) s.dot.className = `mc-dot ${m.online ? 'is-on' : ''}`;
    if (s.state) s.state.textContent = m.online ? `Online · ${now.length ? 'working' : 'idle'}` : (m.last_seen_at ? `Offline · seen ${mcAgo(m.last_seen_at)}` : 'Offline');
    // Empty when nothing runs (.mc-running:empty is not shown).
    if (s.now) s.now.replaceChildren(...now.map((t) => mcEl('li', '', [t])));
}

function mcSay(text, bad) {
    const s = document.getElementById('mc-status');
    if (!s) return;
    s.textContent = text || '';
    s.classList.toggle('is-bad', !!bad);
}

/** One machine: its state, what it runs, its roles as switches, and Rename / Revoke. */
function mcCard(read, t) {
    // The card draws the machine as its saver knows it: the read (taken at `t`), with any switch saved since kept.
    const saver = mcSaver(read, t);
    const m = saver.m;
    saver.rows = [];
    saver.draw = {};
    // Addressable (plan 8.6): a share on Connect links its machine here as #machine-<id>.
    const card = mcEl('article', 'mc-card', [], { 'data-machine': m.id, id: `machine-${m.id}` });
    // The dot, the state and what runs now are drawn by mcPaint (mcPaintNow), from the newest read of the machine.
    const dot = saver.dot = mcEl('span', 'mc-dot', [], { 'aria-hidden': 'true' });
    const name = mcEl('h4', 'mc-name', [m.name || MC_KIND[m.kind] || 'A machine']);
    const state = saver.state = mcEl('span', 'mc-state');
    const os = String(m.os || '').toLowerCase();
    const meta = mcEl('p', 'mc-meta', [mcOsIcon(os), ' ', [MC_KIND[m.kind], m.os, m.node_version ? `Node ${m.node_version}` : ''].filter(Boolean).join(' · ')]);
    const head = mcEl('div', 'mc-head', [dot, mcEl('div', 'mc-title', [name, state]), meta]);
    // What it is (Link v0.66): CPU, threads, memory, GPU and OS in one line, and the free disk when it runs low.
    if (m.specs_words) {
        const low = m.specs && Number.isFinite(m.specs.disk_free_gb) && m.specs.disk_free_gb < 20 ? ` · ${m.specs.disk_free_gb} GB free` : '';
        head.append(mcEl('p', 'mc-specs', [mcIcon('fa-microchip'), ' ', m.specs_words + low]));
    }
    card.append(head);
    saver.chips = mcEl('div', 'mc-role-chips');
    card.append(saver.chips);
    saver.now = mcEl('ul', 'mc-running', [], { 'aria-label': 'Running now' });
    card.append(saver.now);

    // What it does for you, and, kept apart, what it does for other people (2026-11-12).
    const forYou = mcForYou(card, m);
    const forOthers = mcOthersDrawn(saver, () => mcForOthers(m));
    const screen = mcScreenBlock(card, m);
    const links = mcSharesBlock(m);
    const desks = mcDesksBlock(card, m);
    const jobs = mcJobsBlock(m);
    const ready = (Array.isArray(m.fleet) ? m.fleet : []).filter((a) => a && a.installed && a.signed_in).length;
    saver.tabs = mcTabs(m.id, [
        ['you', 'For you', [forYou], 0],
        ['others', 'For others', [forOthers], 0],
        ['agents', 'Coding apps', [mcAgentsBlock(card, m), ...(m.pools || []).map((pool) => mcPoolBlock(pool))], ready],
        ['screen', 'Screen', [screen, links, desks]],
        ['jobs', 'Jobs', [jobs.block], 0, jobs.load],
    ].filter(([, , blocks]) => blocks.some(Boolean)));
    card.append(saver.tabs.wrap);
    mcPaint(saver);

    const acts = mcEl('div', 'mc-acts');
    const rename = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-pen'), ' Rename'], { type: 'button' });
    rename.addEventListener('click', () => mcRename(card, m, name));
    const revoke = mcEl('button', 'btn btn-small mc-revoke', [mcIcon('fa-link-slash'), ' Revoke'], { type: 'button' });
    revoke.addEventListener('click', () => mcConfirmRevoke(acts, m));
    acts.append(rename, revoke);
    // Rename and Revoke live in the card's head, behind one quiet button (they used to trail the whole card).
    const menu = mcEl('details', 'mc-action-menu');
    menu.append(mcEl('summary', '', [mcIcon('fa-ellipsis'), mcEl('span', 'mc-sr', ['Actions for this machine'])], { 'aria-label': 'Actions for this machine', title: 'Rename or revoke' }));
    menu.append(acts);
    head.append(menu);
    return card;
}

/* ── Coding agents (11-12, the owner: "why are all coding agents not available and interconnected with openvibe.link
   and openvibe.codes"): every agent OpenVibe.Codes can run, with what this machine says about each. Link reports them
   only from a Codes worker (its fleet probe asks the Codes runner for its logins), so a machine without the role says
   so and offers to turn it on; then each agent reads Ready, Sign in or Not installed, with its limit windows. */
const MC_AGENTS = [
    ['claude-code', 'Claude Code', 'fa-terminal'], ['codex', 'Codex', 'fa-code'], ['opencode', 'OpenCode', 'fa-code-branch'],
    ['command-code', 'Command Code', 'fa-keyboard'], ['minimax-code', 'MiniMax Code', 'fa-wand-magic-sparkles'], ['muse', 'Muse Code', 'fa-pen'],
    ['deepseek', 'DeepSeek', 'fa-water'], ['aider', 'Aider', 'fa-gear'],
];
const MC_CODES = 'https://openvibe.codes';
function mcWindowText(w) {
    const used = Number(w && w.used), limit = Number(w && w.limit);
    const pct = Number.isFinite(used) && Number.isFinite(limit) && limit > 0 ? `${Math.round((used / limit) * 100)}%` : Number.isFinite(used) ? `${Math.round(used)}%` : '';
    return [w && w.name, pct].filter(Boolean).join(' ');
}
function mcAgentsBlock(card, m) {
    const block = mcEl('div', 'mc-agents');
    const worker = (m.roles || []).includes('codes.worker');
    const fleet = Array.isArray(m.fleet) ? m.fleet : [];
    const age = m.fleet_at ? Date.now() - Date.parse(m.fleet_at) : NaN;
    const fresh = fleet.length && Number.isFinite(age) && age <= 10 * 60000;
    let lede;
    if (!m.online) lede = 'Offline: what it has is shown as last reported.';
    else if (!worker) lede = 'Turn on \u201cRun my coding tasks\u201d and this computer runs your coding tasks with the coding apps it has, and lists them here.';
    else if (!fleet.length) lede = 'Coding tasks are on. This computer has not listed its coding apps yet: they show a minute after it connects.';
    else lede = fresh ? `Reported ${mcAgo(m.fleet_at)}.` : `Last reported ${mcAgo(m.fleet_at)}.`;
    const head = mcEl('div', 'mc-agents-head', [mcEl('p', 'mc-agents-lede', [lede])]);
    if (!worker) {
        const on = mcEl('button', 'btn btn-primary btn-small', [mcIcon('fa-power-off'), ' Run my coding tasks here'], { type: 'button' });
        on.addEventListener('click', () => {
            const box = card.querySelector('input[value="codes.worker"]');
            if (box && !box.checked) { box.checked = true; box.dispatchEvent(new Event('change', { bubbles: true })); }
        });
        head.append(on);
    }
    block.append(head);
    const list = mcEl('ul', 'mc-agent-list', [], { role: 'list' });
    for (const [id, label, icon] of MC_AGENTS) {
        const a = fleet.find((x) => x && x.agent === id) || null;
        const state = !a ? (fleet.length ? 'Not found' : 'Unknown') : !a.installed ? 'Not installed' : !a.signed_in ? 'Sign in' : 'Ready';
        const tone = state === 'Ready' ? 'is-ok' : state === 'Sign in' ? 'is-warn' : 'is-off';
        const windows = a && Array.isArray(a.windows) ? a.windows.slice(0, 3).map(mcWindowText).filter(Boolean).join(' · ') : '';
        const li = mcEl('li', `mc-agent ${tone}`, [
            mcEl('span', 'mc-role-ic', [mcIcon(icon)]),
            mcEl('span', 'mc-role-t', [mcEl('b', '', [label]), mcEl('small', '', [windows || (state === 'Sign in' ? 'Installed: sign in on this machine to use it.' : state === 'Ready' ? 'Signed in on this machine.' : state === 'Not installed' ? 'Not on this machine yet.' : '')])]),
            mcEl('span', `mc-agent-state ${tone}`, [state]),
        ]);
        list.append(li);
    }
    block.append(list);
    // How an agent gets here: installed and signed in on the machine itself, then the Link told to use your own plans.
    const windows = /windows/i.test(String(m.os || ''));
    const setup = mcEl('details', 'mc-agent-setup', [mcEl('summary', '', ['Set up an agent on this machine'])]);
    setup.append(mcEl('p', '', ['Install the agent on this machine and sign in to it there (Muse Code: ', mcEl('code', '', ['muse login']), '), then run the Link installer again with ', mcEl('code', '', ['--plan-logins']), '. Jobs use your own sign-in, never a key of ours.']));
    setup.append(mcEl('p', '', ['Muse Code on this machine:']));
    setup.append(mcEl('pre', '', [mcEl('code', '', [windows ? 'irm https://dev.meta.ai/install.ps1 | iex' : 'curl -fsSL https://dev.meta.ai/install.sh | sh'])]));
    block.append(setup);
    block.append(mcEl('div', 'mc-acts', [
        mcEl('a', 'btn btn-primary btn-small', [mcIcon('fa-play'), ' Start a task here'], { href: `${MC_CODES}/conductor?machine=${encodeURIComponent(m.id)}` }),
        mcEl('a', 'btn btn-outline btn-small', [mcIcon('fa-sliders'), ' Set up agents on Codes'], { href: `${MC_CODES}/setup` }),
        mcEl('a', 'btn btn-outline btn-small', [mcIcon('fa-book'), ' Worker setup'], { href: 'https://github.com/OpenVibers/OpenVibe.Link/blob/main/docs/worker.md' }),
    ]));
    return block;
}

/* ── Tabs inside a card (11-12, the owner: "improve the layout even further"): one place at a time instead of every
   block in one long column. The choice is kept per machine for the visit; arrows move between tabs. */
function mcTabs(machineId, panes) {
    const wrap = mcEl('div', 'mc-tabs');
    const bar = mcEl('div', 'mc-tabbar', [], { role: 'tablist', 'aria-label': 'This machine' });
    const key = `mc-tab:${machineId}`;
    let want = '';
    try { want = sessionStorage.getItem(key) || ''; } catch { want = ''; }
    if (!panes.some(([id]) => id === want)) want = panes[0][0];
    const buttons = [];
    const bodies = [];
    const opened = new Set();
    const counts = new Map();
    panes.forEach(([id, label, blocks, count]) => {
        const tabId = `mc-${machineId}-tab-${id}`, paneId = `mc-${machineId}-pane-${id}`;
        const n = mcEl('span', 'mc-tab-n');
        counts.set(id, (many) => { n.textContent = many ? String(many) : ''; n.hidden = !many; });
        counts.get(id)(count);
        const b = mcEl('button', 'mc-tab', [label, n], { type: 'button', role: 'tab', id: tabId, 'aria-controls': paneId });
        const pane = mcEl('div', 'mc-pane', blocks.filter(Boolean), { role: 'tabpanel', id: paneId, 'aria-labelledby': tabId });
        buttons.push(b); bodies.push(pane);
        bar.append(b);
    });
    const show = (id, focus) => {
        panes.forEach(([pid], i) => {
            const on = pid === id;
            buttons[i].setAttribute('aria-selected', on ? 'true' : 'false');
            buttons[i].tabIndex = on ? 0 : -1;
            bodies[i].hidden = !on;
            if (on && focus) buttons[i].focus();
            // A pane that reads on demand (its fifth item, the Jobs list) reads the first time it shows.
            if (on && typeof panes[i][4] === 'function' && !opened.has(pid)) { opened.add(pid); panes[i][4](); }
        });
        try { sessionStorage.setItem(key, id); } catch { /* private mode */ }
    };
    buttons.forEach((b, i) => {
        b.addEventListener('click', () => show(panes[i][0], false));
        b.addEventListener('keydown', (e) => {
            if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
            e.preventDefault();
            const n = (i + (e.key === 'ArrowRight' ? 1 : panes.length - 1)) % panes.length;
            show(panes[n][0], true);
        });
    });
    wrap.append(bar, ...bodies);
    show(want, false);
    return { wrap, count: (id, many) => { if (counts.has(id)) counts.get(id)(many); } };
}

/* ── The owner's switches, the live screen, its links, and the machine's desks ───────────────────────────────
   Everything here answers from what Bot reports (the machine's controls) and calls the hub's routes, which call
   Bot as the person. A switch is the person's own click; an app's token cannot reach these routes (Network refuses
   it), so nothing turns on what an agent may do by itself. */

/** A labelled switch row: a checkbox, an icon, a bold label and the sentence that says what it allows. */

/** What is turned on, in a few words each, for the card's head. */
function mcOnNow(m) {
    const c = m.controls || {};
    const roles = m.roles || [];
    // In the catalogue's order, whichever was saved first; "My AI models" only when both its parts are on, and said to be
    // partly on when one is (the yes for OpenVibe AI may be on while the role is not).
    const out = Object.keys(MC_SHORT).filter((id) => roles.includes(id) && (id !== 'ai.host' || c.ai_models)).map((id) => MC_SHORT[id]);
    if (roles.includes('ai.host') !== (c.ai_models === true)) out.push('My AI models: partly on');
    if (c.agent_computer) out.push('My agents may use it');
    // A connection only for the owner's jobs lends nothing that browses, and runs only other people's tools (Bot #968).
    const own = c.network_for === 'owner';
    if (c.shared_desks && !own) out.push('Lends browsers to others');
    if (c.shared_desktops && !own) out.push('Lends desktops to others');
    if (c.shared_jobs) out.push(own ? 'Runs other people\u2019s tools' : 'Runs other people\u2019s tasks and tools');
    if (c.network_for === 'everyone') out.push('Its connection is for everybody\u2019s jobs');
    if (c.computer && c.ai && c.ai.offered) out.push('Shares its AI models');
    return out;
}
/** One switch row: a switch, its mark, what it does in a few words, and one plain sentence. */
function mcRow(id, icon, label, note, checked, onChange, opts) {
    const o = opts || {};
    const box = mcEl('input', o.roleId ? 'mc-role-input' : '', [], { type: 'checkbox', role: 'switch', id, ...(o.roleId ? { value: o.roleId } : {}) });
    box.checked = checked === true;
    if (o.disabled) box.disabled = true;
    if (onChange) box.addEventListener('change', () => onChange(box));
    const name = mcEl('b', '', [label]);
    const text = mcEl('span', 'mc-role-t', [name, mcEl('small', '', [note])]);
    if (o.hint) text.append(mcEl('small', 'mc-hint', [o.hint]));
    const row = mcEl('label', `mc-role${o.disabled ? ' is-off' : ''}`, [box, mcEl('span', 'mc-role-ic', [mcIcon(icon)]), text], { for: id });
    if (o.saves) mcSaves(o.saves, { row, box, text, name });
    return row;
}

/* ── Saving the switches (2026-12-22, the owner: "if i do a bunch at once idk seems to fail to save") ──────────────
   A tap always counts. The switch moves at once and is never locked while something else saves, and each says for
   itself whether it saved.
   Every switch saves on its own, one change of one switch per request, even a role: the hub changes that one role on the
   list as it is right then, one change after another (registry/machines.js), so a role turned on in another tab or on your
   phone stays. Each tap is an intent of its own, numbered in the order you tapped (`want`: part → { on, seq }): a newer
   tap goes after the one on its way, a refusal or a failure answers only the tap it was for, and the page names itself
   and the tap's number to the hub, which never lets an older tap of this page land after a newer one (a page closed with
   a save still on its way). A passing failure is tried again; after that the switch is not sure, and says so.
   What the server says comes in two ways: a save's answer, and a read (the list, the access switches). The page keeps a
   clock: a read takes its time when it starts, a save when it ends, and a read never undoes a save that ended after it
   started, however late its answer comes.
   A switch is made of parts: 'role:<id>', 'sw:<route>' or 'acc:<key>' (access.js); "AI models" is two. */
const MC_FIELD = { 'agent-computer': 'agent_computer', 'watch-probe': 'watch_probe', 'ai-models': 'ai_models', 'shared-desks': 'shared_desks', 'shared-desktops': 'shared_desktops', 'shared-jobs': 'shared_jobs', 'network-for': 'network_for' };
// A switch whose value is a word rather than true or false: [on, off]. Whose jobs may use the internet connection.
const MC_WORDS = { 'network-for': ['everyone', 'owner'] };
const MC_PASSING = new Set([408, 425, 429, 500, 502, 503, 504]);
const MC_TRIES = 6;            // about 20 seconds of trying again
const mcSavers = new Map();    // machine id → its saver: a card drawn again keeps what is still saving
// This page to the hub's fence (registry/switch-intents.js), and the number of its latest tap.
const MC_VIEW = `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
let mcSeq = 0;
let mcClock = 0;
const mcTick = () => ++mcClock;

/** The machine's saver; `t`, when the card was drawn from a read, is that read's time (see mcTake). */
function mcSaver(m, t) {
    let s = mcSavers.get(m.id);
    if (!s) {
        mcSavers.set(m.id, s = { want: new Map(), busy: new Set(), again: new Set(), why: new Map(), unsure: new Map(), at: new Map(), read: new Map(), flying: new Map(), rows: [], draw: {}, m: { ...m, access: m.access || null } });
        if (t !== undefined) mcTake(s, m, t);
    } else if (t !== undefined) mcTake(s, m, t);
    return s;
}
const mcPartId = (part) => part.slice(part.indexOf(':') + 1);
/** What the server last said about a part. */
function mcHas(s, part) {
    const id = mcPartId(part);
    if (part.startsWith('role:')) return (s.m.roles || []).includes(id);
    if (part.startsWith('acc:')) return (s.m.access || {})[id] === true;
    const v = (s.m.controls || {})[MC_FIELD[id]];
    return MC_WORDS[id] ? v === MC_WORDS[id][0] : v === true;
}
/** A part as a save's answer said it. */
function mcSet(s, part, on) {
    const id = mcPartId(part);
    if (part.startsWith('role:')) s.m.roles = [...(s.m.roles || []).filter((r) => r !== id), ...(on ? [id] : [])];
    else if (part.startsWith('acc:')) s.m.access = { ...s.m.access, [id]: on };
    else s.m.controls = { ...s.m.controls, [MC_FIELD[id]]: MC_WORDS[id] ? MC_WORDS[id][on ? 0 : 1] : on };
}
/** A part as asked, or else as the server said. */
const mcWants = (s, part) => (s.want.has(part) ? s.want.get(part).on : mcHas(s, part));
/** Ask for parts on or off, and save each. */
function mcAsk(s, parts, on) {
    for (const p of parts) { s.want.set(p, { on, seq: ++mcSeq }); s.why.delete(p); }
    mcPaint(s);
    for (const p of parts) mcSavePart(s, p);
}
/**
 * A read that started at `t` (a machine from the list, or { access } from its access switches) into the card. A part
 * whose save ended after `t` keeps what that save said; a part that was not sure becomes sure when the read started after.
 * A read that started before one already shown changes nothing it says: two reads can answer in either order (a card
 * drawn again and the page coming back), and the older one would paint switches back as they were (review of #1609).
 */
function mcTake(s, snap, t) {
    const old = s.m;
    const newer = (p) => (s.at.get(p) || 0) > t;
    const fresh = (what) => {
        if ((s.read.get(what) || 0) > t) return false;
        s.read.set(what, t);
        return true;
    };
    const { roles, controls, access, ...rest } = snap;
    const m = { ...old };
    if (Object.keys(rest).length && fresh('machine')) Object.assign(m, rest);
    if (Array.isArray(roles) && fresh('roles')) {
        m.roles = roles.slice();
        for (const p of s.at.keys()) {
            if (!p.startsWith('role:') || !newer(p)) continue;
            const id = mcPartId(p);
            m.roles = m.roles.filter((r) => r !== id).concat((old.roles || []).includes(id) ? [id] : []);
        }
    }
    if (controls && fresh('controls')) {
        m.controls = { ...controls };
        for (const [route, field] of Object.entries(MC_FIELD)) if (newer(`sw:${route}`)) m.controls[field] = (old.controls || {})[field];
    }
    if (access) {
        m.access = { ...old.access };
        for (const k of Object.keys(access)) if (fresh(`acc:${k}`) && !newer(`acc:${k}`)) m.access[k] = access[k];
    }
    s.m = m;
    const said = (p) => (p.startsWith('role:') ? Array.isArray(snap.roles) : p.startsWith('acc:') ? !!snap.access && mcPartId(p) in snap.access : !!snap.controls);
    for (const [p, when] of s.unsure) if (when < t && said(p)) { s.unsure.delete(p); s.why.delete(p); }
}

/**
 * A row that saves: { m, parts, side: 'you' | 'others', said: (on) => the sentence once it is saved, names?, labels?,
 * needs? }. `labels` is [off, on]: the bold words as the switch stands. `needs` is { part, note, offer? }: another switch
 * this one works only with. While that one is off, an On row says `note`; with `offer`, turning the row on first asks
 * in the page (`row.mcOffer`, for the caller to place after the row) and turns both on in one press.
 */
function mcSaves({ m, parts, side, said, names, labels, needs }, { row, box, text, name }) {
    const s = mcSaver(m);
    const line = mcEl('span', 'mc-save', [], { 'aria-hidden': 'true' });
    row.append(line);
    const r = { row, box, text, name, line, parts, side, said, names: names || {}, labels: labels || null, needs: needs || null, asked: false };
    s.rows.push(r);
    if (r.needs && r.needs.offer) {
        const id = `${box.getAttribute('id')}-offer`;
        const yes = mcEl('button', 'btn btn-primary btn-small', ['Turn on both'], { type: 'button', id: `${id}-yes` });
        const no = mcEl('button', 'btn btn-outline btn-small', ['Not now'], { type: 'button', id: `${id}-no` });
        r.offer = row.mcOffer = mcEl('div', 'mc-offer', [mcEl('p', '', [r.needs.offer], { id }), mcEl('div', 'mc-acts', [yes, no])], { role: 'group', 'aria-describedby': id });
        r.offer.hidden = true;
        r.offerYes = yes;
        r.offerNo = no;
        yes.addEventListener('click', () => { r.offer.hidden = true; mcAsk(s, [...parts, r.needs.part], true); box.focus(); });
        no.addEventListener('click', () => { r.offer.hidden = true; box.focus(); });
    }
    mcShow(s, r);
    box.addEventListener('change', () => {
        // A row that is partly on, or not sure, shows on: so the one tap it takes is Off, for every part (privacy first).
        const on = box.checked;
        if (on && r.offer && !mcWants(s, r.needs.part)) {
            mcShow(s, r);
            r.offer.hidden = false;
            r.offerYes.focus();
            return;
        }
        if (r.offer) r.offer.hidden = true;
        mcAsk(s, parts, on);
    });
}

/** What a row shows: each part as asked, or as the server said; on when all are, partly when some are, or not sure. */
function mcRowState(s, r) {
    const on = r.parts.map((p) => (s.want.has(p) ? s.want.get(p).on : mcHas(s, p)));
    const unsure = r.parts.filter((p) => !s.want.has(p) && s.unsure.has(p));
    const all = on.every(Boolean), some = on.some(Boolean);
    return { on, all, mixed: some && !all, unsure, checked: some || unsure.length > 0 };
}
function mcShow(s, r) {
    const st = mcRowState(s, r);
    r.box.checked = st.checked;
    r.box.indeterminate = st.mixed || st.unsure.length > 0;
    if (r.labels) r.name.textContent = r.labels[st.checked ? 1 : 0];
    return st;
}

/** Whether Bot says whose jobs may use the machine's connection: only then has "For others" its switch (mcForOthers). */
const mcNetSaid = (m) => typeof ((m && m.controls) || {}).network_for === 'string';
/** "For others" as drawn by `draw`, remembered with its rows and what it was drawn for, so a read can draw it again. */
function mcOthersDrawn(s, draw) {
    const from = s.rows.length;
    const field = draw();
    s.others = { field, net: mcNetSaid(s.m), rows: s.rows.slice(from) };
    return field;
}
/**
 * A read that adds or takes away Bot's word on the connection (a Bot updated, or rolled back, while the page was away)
 * changes what "For others" holds: its switch, and whether lending asks first. So it is drawn again from the saver:
 * taps still saving stay asked (they live in the saver, not the rows), a row that was saving still says when it saved,
 * and the focus stays on the same switch (a button of an offer that is gone hands it to that offer's switch).
 */
function mcRedrawOthers(s) {
    const was = s.others;
    if (!was || mcNetSaid(s.m) === was.net) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const focusId = active && active !== was.field && was.field.contains(active) ? active.getAttribute('id') || '' : null;
    const old = new Map(was.rows.map((r) => [r.box.getAttribute('id'), r]));
    s.rows = s.rows.filter((r) => !was.rows.includes(r));
    const field = mcOthersDrawn(s, () => mcForOthers(s.m));
    for (const r of s.others.rows) {
        const o = old.get(r.box.getAttribute('id'));
        if (!o) continue;
        r.asked = o.asked;
        // A "Saved" still shown goes when it would have on the row it replaces: its expiry moves over with it (review of
        // #1965 on 43c287ba: the old row's timer cleared only the row no longer on the page).
        if (o.state === 'saved' && o.saved) { r.state = 'saved'; r.saved = o.saved; r.timer = o.timer; o.saved = null; }
    }
    was.field.replaceWith(field);
    if (focusId === null) return;
    const places = s.others.rows.flatMap((r) => [r.box, r.offerYes, r.offerNo]).filter(Boolean);
    const at = (id) => places.find((n) => n.getAttribute('id') === id);
    const to = at(focusId) || at(focusId.replace(/-offer-(yes|no)$/, '')) || (s.others.rows[0] && s.others.rows[0].box);
    if (!to) return;
    // An access switch drawn again waits for the answer already read (access.js) before it can take the focus.
    if (to.disabled && s.draw.access) s.draw.access.then(() => to.focus(), () => {});
    else to.focus();
}

/** The card as it is now: each switch, how its save goes, the words at the top and the numbers on the tabs. */
function mcPaint(s) {
    mcRedrawOthers(s);
    for (const r of s.rows) {
        const st = mcShow(s, r);
        const why = r.parts.map((p) => s.why.get(p)).find(Boolean) || '';
        let state = '';
        if (r.parts.some((p) => s.want.has(p))) { r.asked = true; state = r.parts.some((p) => s.again.has(p)) ? 'again' : 'saving'; }
        else if (st.unsure.length) { r.asked = false; state = 'unsure'; }
        else if (why) { r.asked = false; state = 'failed'; }
        else if (r.asked) { r.asked = false; state = 'saved'; mcSay(r.said(st.all)); mcSavedFor(s, r); }
        else if (r.state === 'saved') state = 'saved';
        mcMark(r, null, state);
        if (st.mixed && !r.parts.some((p) => s.want.has(p))) r.row.setAttribute('data-mixed', '');
        else r.row.removeAttribute('data-mixed');
        if (r.why) { r.why.remove(); r.why = null; }
        const notes = [];
        if (st.unsure.length) notes.push(`Not sure it saved${why ? ` (${why.replace(/\.$/, '')})` : ''}: it may be on. Tap to turn it off.`);
        else if (why) notes.push(`Not saved: ${why}`);
        if (state !== 'saving' && state !== 'again' && st.mixed) {
            const name = (i) => r.names[r.parts[i]] || r.parts[i];
            const onNames = r.parts.map((p, i) => (st.on[i] ? name(i) : null)).filter(Boolean);
            const offNames = r.parts.map((p, i) => (st.on[i] ? null : name(i))).filter(Boolean);
            notes.push(`Only partly on: ${onNames.join(' and ')} on, ${offNames.join(' and ')} off. Tap to turn it all off.`);
        }
        if (notes.length) r.text.append(r.why = mcEl('small', 'mc-why', [notes.join(' ')]));
        if (r.wait) { r.wait.remove(); r.wait = null; }
        if (r.offer && mcWants(s, r.needs.part)) r.offer.hidden = true;   // turned on some other way meanwhile
        if (r.needs && st.checked && !mcWants(s, r.needs.part)) r.text.append(r.wait = mcEl('small', 'mc-hint mc-wait', [r.needs.note]));
    }
    mcPaintNow(s);
    const on = mcOnNow(s.m);
    if (s.chips) s.chips.replaceChildren(...(on.length ? on.map((t) => mcEl('span', 'mc-role-chip', [t])) : [mcEl('span', 'mc-role-chip is-empty', ['Nothing turned on yet'])]));
    if (s.tabs) for (const side of ['you', 'others']) s.tabs.count(side, s.rows.filter((r) => r.side === side && r.box.checked).length + (side === 'others' && ((s.m.controls || {}).ai || {}).offered ? 1 : 0));
}
/** "Saved" beside a row for 2.6 s; it clears the row that holds it by then, which a redraw may have replaced. */
function mcSavedFor(s, r) {
    clearTimeout(r.timer);
    const mark = r.saved = {};
    r.timer = setTimeout(() => {
        const now = s.rows.find((x) => x.saved === mark);
        if (!now) return;
        now.saved = null;
        mcMark(now, 'saved', '');
    }, 2600);
}
/** How one row's save goes, beside its switch (only from the state `from`, when one is given). */
function mcMark(r, from, state) {
    if (from !== null && r.state !== from) return;
    r.state = state;
    r.row.setAttribute('data-save', state);
    r.line.textContent = { saving: 'Saving', again: 'Retrying', saved: 'Saved', unsure: 'Not sure' }[state] || '';
}

/** Save one part until no tap on it is left; a part already saving picks the newest tap up itself. */
async function mcSavePart(s, part) {
    if (s.busy.has(part)) return;
    s.busy.add(part);
    // `maybe`: a try since the last answer that saved may have arrived (a passing failure), so a refusal after it (signed
    // out in another tab, say) cannot say the switch is as it was: it stays not sure until a save or a later read says.
    let tries = 0, tried = null, maybe = false;
    for (let intent = s.want.get(part); intent; intent = s.want.get(part)) {
        // Each tap has tries of its own: one tapped while an older tap waited to be tried again starts from none (it was
        // sent once and given up on, as "Not sure", review of #1609 on 56c8b085).
        if (intent !== tried) { tried = intent; tries = 0; s.again.delete(part); }
        try {
            s.flying.set(part, intent);
            const on = await mcSend(s, part, intent).finally(() => s.flying.delete(part));
            s.at.set(part, mcTick());
            mcSet(s, part, on);
            s.unsure.delete(part);
            // A newer tap on the same switch stays asked, and goes next.
            if (s.want.get(part) === intent) s.want.delete(part);
            tries = 0;
            maybe = false;
            s.again.delete(part);
        } catch (e) {
            const newer = s.want.get(part) !== intent;
            const passing = !!(e && (e.network || MC_PASSING.has(e.status)));
            if (passing) maybe = true;
            if (passing && !newer && ++tries < MC_TRIES) {
                s.again.add(part);
                mcPaint(s);
                await new Promise((go) => setTimeout(go, 350 * 2 ** tries));
                continue;
            }
            tries = 0;
            s.again.delete(part);
            // A tap that a newer one has replaced: its refusal says nothing about what you want now, which goes next.
            if (newer) continue;
            s.want.delete(part);
            const why = (e && e.message) || 'it could not be saved.';
            s.why.set(part, why);
            // A save given up on may still have arrived: not sure until a read that starts after now says.
            if (maybe) s.unsure.set(part, mcTick());
            mcSay(why, true);
        }
        mcPaint(s);
    }
    s.busy.delete(part);
    mcPaint(s);
}

/** One tap of one part, to the hub. → the part as the server has it now. */
async function mcSend(s, part, intent) {
    const at = `/api/v1/machines/${encodeURIComponent(s.m.id)}`, id = mcPartId(part);
    // keepalive: a save on its way arrives even when the page is closed right after the tap. The intent lets the hub keep
    // only this page's newest tap of the part, whatever order the requests arrive in.
    const send = (method, path, body) => apiFetch(path, { method, body: JSON.stringify({ ...body, intent: { view: MC_VIEW, seq: intent.seq } }), keepalive: true });
    const said = (v) => (typeof v === 'boolean' ? v : intent.on);
    if (part.startsWith('role:')) {
        const out = await send('POST', `${at}/roles/${encodeURIComponent(id)}`, { on: intent.on });
        const roles = out && out.machine && out.machine.roles;
        return Array.isArray(roles) ? roles.includes(id) : intent.on;
    }
    if (part.startsWith('acc:')) {
        const out = await send('PUT', `/api/v1/me/nodes/${encodeURIComponent(s.m.principal_id)}/access-settings`, { [id]: intent.on });
        return said(((out && out.settings) || {})[id]);
    }
    const words = MC_WORDS[id];
    const out = await send('POST', `${at}/${id}`, words ? { network_for: words[intent.on ? 0 : 1] } : { on: intent.on });
    const v = ((out && out.machine && out.machine.controls) || {})[MC_FIELD[id]];
    return said(words && words.includes(v) ? v === words[0] : v);
}

/** The access switches of a machine (access.js), read now; their rows follow when the answer comes. */
function mcReadAccess(s) {
    if (!s.m.principal_id) return Promise.resolve(null);
    const t = mcTick();
    return apiFetch(`/api/v1/me/nodes/${encodeURIComponent(s.m.principal_id)}/access-settings`).then((out) => {
        mcTake(s, { access: { ...((out && out.settings) || {}) } }, t);
        mcPaint(s);
        return out;
    });
}

/* The page left with taps still waiting their turn: each goes now, numbered, so it lands after the one on its way. The
   one on its way is not sent again (it is keepalive, and arrives without the page): a second copy arriving after another
   tab's newer tap would undo it. */
function mcLeave() {
    for (const s of mcSavers.values()) {
        for (const [part, intent] of s.want) if (s.flying.get(part) !== intent) mcSend(s, part, intent).catch(() => {});
    }
}
/* Back on the page: another tab or your phone may have changed a switch since, the access switches too. A switch saved
   after the read started keeps what its save said. */
let mcReadAt = 0;
async function mcReturn() {
    if (document.hidden || !mcSavers.size || Date.now() - mcReadAt < 10000) return;
    mcReadAt = Date.now();
    const t = mcTick();
    const out = await apiFetch('/api/v1/machines').catch(() => null);
    for (const m of (out && out.machines) || []) {
        const s = mcSavers.get(m.id);
        if (!s) continue;
        mcTake(s, m, t);
        mcPaint(s);
    }
    await Promise.all([...mcSavers.values()].filter((s) => s.rows.some((r) => r.parts.some((p) => p.startsWith('acc:'))))
        .map((s) => mcReadAccess(s).catch(() => null)));
}
if (typeof window !== 'undefined' && window.addEventListener) {
    window.addEventListener('pagehide', mcLeave);
    document.addEventListener('visibilitychange', mcReturn);
}

/** For you: what this computer does for you and your own agents. */
function mcForYou(card, m) {
    const c = m.controls || {};
    const known = (id) => !mcRoles || !mcRoles.length || mcRoles.some((r) => r.id === id);
    const field = mcEl('fieldset', 'mc-roles mc-role-set', [mcEl('legend', '', ['For you and your agents'])]);
    field.append(mcEl('p', 'mc-lede', ['Only you, and agents you run, use what you turn on here.']));
    const name = m.name || 'This computer';
    const saves = (parts, said) => ({ m, parts, side: 'you', said });
    const picksUp = () => `Saved. ${m.name || 'The computer'} picks this up within a minute.`;
    if (known('codes.worker')) {
        field.append(mcRow(`mc-${m.id}-codes`, 'fa-code', 'Run my coding tasks',
            'Coding tasks you start on openvibe.codes run on this computer, with the coding apps it has (see Coding apps).',
            false, null, { roleId: 'codes.worker', saves: saves(['role:codes.worker'], picksUp) }));
    }
    if (known('desks.host')) {
        const desk = c.desk || {};
        field.append(mcRow(`mc-${m.id}-desks`, 'fa-display', 'Give my agents a browser here',
            'Your agents get their own private browser on this computer, to look things up and fill in websites for you. Watch them on the Screen tab.',
            false, null,
            { roleId: 'desks.host', saves: saves(['role:desks.host'], picksUp), hint: c.computer && desk.available === false ? 'This computer was set up without browsers for agents. Set it up again with: openvibe-link install --desk-host' : (desk.max ? `Up to ${desk.max} at once.` : '') }));
    }
    if (c.computer) {
        field.append(mcRow(`mc-${m.id}-agent`, 'fa-robot', 'Let my agents use this computer',
            `Your agents may open files and look at the screen here, as far as this computer allows${c.level ? ` (it is set to “${c.level}”)` : ''}.`,
            false, null, { saves: saves(['sw:agent-computer'], (on) => `Saved. Your agents may ${on ? '' : 'no longer '}use ${name}.`) }));
    }
    if (known('ai.host')) {
        const ai = c.ai || {};
        field.append(mcRow(`mc-${m.id}-ai`, 'fa-microchip', 'Use the AI models on this computer',
            'OpenVibe AI may answer you with the models installed here: free, and your words stay on your own computer.',
            // Two settings that only work together: the role, and the owner's yes.
            false, null,
            { saves: { ...saves(['role:ai.host', 'sw:ai-models'], (on) => `Saved. OpenVibe AI ${on ? 'may use' : 'no longer uses'} the models on ${m.name || 'this computer'}.`),
                names: { 'role:ai.host': 'the AI role on this computer', 'sw:ai-models': 'your yes for OpenVibe AI to use its models' } },
                hint: ai.available ? (ai.models ? `${ai.models} model${ai.models === 1 ? '' : 's'} installed.` : 'No models installed yet: add one with Ollama or LM Studio.') : (c.computer ? 'No model app found here. Install Ollama or LM Studio, then set it up again with: openvibe-link install --ai' : '') }));
    }
    if (c.computer && c.probe) {
        field.append(mcRow(`mc-${m.id}-watch`, 'fa-tower-broadcast', 'Let my watches check things from here',
            'Your watches on openvibe.watch can check websites and devices that only this computer’s network can reach.',
            false, null, { saves: saves(['sw:watch-probe'], (on) => `Saved. Your watches ${on ? 'may check' : 'no longer check'} from here.`) }));
    }
    if (known('bot.robot') && ((m.roles || []).includes('bot.robot') || m.kind === 'onboard')) {
        field.append(mcRow(`mc-${m.id}-robot`, 'fa-robot', 'Drive my robot from here',
            'A robot is plugged into this computer, and OpenVibe passes it your commands.',
            false, null, { roleId: 'bot.robot', saves: saves(['role:bot.robot'], picksUp) }));
    }
    // My own machines and agents (my/access.js): the rows about you.
    if (typeof mcAccessSwitches === 'function') field.append(...[mcAccessSwitches(m, 'you')].filter(Boolean));
    return field;
}

/** For other people: what this computer lends to people other than you. Off unless turned on. */
function mcForOthers(m) {
    const c = m.controls || {};
    const saves = (route, yes, no) => ({ m, parts: [`sw:${route}`], side: 'others', said: (on) => `Saved. ${m.name || 'This computer'} ${on ? (typeof yes === 'function' ? yes() : yes) : no}` });
    const field = mcEl('fieldset', 'mc-roles mc-switches mc-others', [mcEl('legend', '', ['For other people'])]);
    // 12-12 (the owner: "make sure we're clear, transparent"): each switch says what it shares, the connection included.
    field.append(mcEl('p', 'mc-lede', ['Everything here is off until you turn it on, and each needs its setup on this computer first. Other people never see your files, your screen, your programs or your sign-ins. ',
        mcEl('a', '', ['How sharing works'], { href: 'https://openvibe.network/how-it-works' })]));
    const put = (row) => field.append(row, ...(row.mcOffer ? [row.mcOffer] : []));
    // Whose jobs may use its internet connection (Bot #968), shown only where Bot says: a lent browser or desktop browses
    // through it, so lending one needs it, and the switch to lend offers both in one press.
    const net = typeof c.network_for === 'string';
    const needs = (note, offer) => (net ? { needs: { part: 'sw:network-for', note, ...(offer ? { offer } : {}) } } : {});
    if (net) {
        const name = m.name || 'This computer';
        const said = (on) => {
            if (on) return `Saved. Everybody\u2019s jobs on ${name} may use its internet connection.`;
            const now = mcSaver(m).m.controls || {};
            const lent = [now.shared_desks && 'browsers', now.shared_desktops && 'desktops'].filter(Boolean);
            return [`Saved. Only your own jobs use the internet connection of ${name}.`,
                lent.length ? `Other people\u2019s agents no longer borrow ${lent.join(' or ')} here.` : '',
                now.shared_jobs ? 'Other people\u2019s coding tasks and agents no longer run here; their tools, which have no network, still do.' : ''].filter(Boolean).join(' ');
        };
        put(mcRow(`mc-${m.id}-net`, 'fa-globe', 'Its internet connection: only for your own jobs', 'Sites they open see this connection\u2019s address.',
            false, null, { saves: { m, parts: ['sw:network-for'], side: 'others', said,
                labels: ['Its internet connection: only for your own jobs', 'Its internet connection: for everybody\u2019s jobs'] } }));
    }
    const waits = 'Nobody borrows one now: its internet connection is only for your own jobs.';
    // Lending saved while the connection is (or is being turned) only for your own jobs says it waits, as its note does.
    const lends = (what) => () => `lends ${what} to other people\u2019s agents${net && !mcWants(mcSaver(m), 'sw:network-for') ? ' once its internet connection is for everybody\u2019s jobs' : ''}.`;
    const asks = (what) => `Lending ${what} needs its internet connection for everybody\u2019s jobs too: their visits go out through it, and sites they open see its address.`;
    if (c.computer) {
        const desk = c.desk || {};
        const can = desk.available === true && desk.sandboxed === true;
        put(mcRow(`mc-${m.id}-lend`, 'fa-people-arrows', 'Lend browsers to other people’s agents',
            'Agents that other people run may borrow a browser here, each one locked in its own box that reaches only the public internet, never your home network. Their visits go out through this computer\u2019s internet connection, so the websites they open see its address.',
            false, null,
            { saves: { ...saves('shared-desks', lends('browsers'), 'no longer lends browsers.'), ...needs(waits, asks('browsers')) }, disabled: !can && !c.shared_desks, hint: can ? (desk.max ? `Up to ${desk.max} browsers at once, yours and theirs together.` : '') : 'This computer keeps no locked box for each browser, so it cannot lend them. Set it up again with: openvibe-link install --desk-host --shared' }));
        // A whole desktop (2026-11-14, Link v0.65.0): a screen, a browser and a terminal, for agents that work a computer.
        const canDesktop = can && Array.isArray(desk.kinds) && desk.kinds.includes('desktop');
        put(mcRow(`mc-${m.id}-lend-desktops`, 'fa-tv', 'Lend desktops to other people\u2019s agents',
            'Agents that other people run may borrow a whole desktop here (a screen, a browser and a terminal), each locked in its own box that reaches only the public internet, never your home network. Their visits go out through this computer\u2019s internet connection, so the websites they open see its address.',
            false, null,
            { saves: { ...saves('shared-desktops', lends('desktops'), 'no longer lends desktops.'), ...needs(waits, asks('desktops')) }, disabled: !canDesktop && !c.shared_desktops, hint: canDesktop ? (desk.max ? `A desktop counts as a whole desk: up to ${desk.max} at once.` : '') : 'This computer lends no desktops yet. Set it up again with: openvibe-link install --desk-host --shared --desktops' }));
        const ai = c.ai || {};
        if (ai.available) {
            field.append(mcEl('p', `mc-status-line${ai.offered ? ' is-on' : ''}`, [mcIcon(ai.offered ? 'fa-circle-check' : 'fa-circle'), ' ',
                ai.offered ? 'Its AI models also answer other people who chose community computers (set on the computer itself): it sees their prompts, nothing of yours, and each answer is marked Community.' : 'Its AI models answer only you. Offering them to others is off until you set it on the computer itself.']));
        }
    }
    // Other people's coding tasks and agents (2026-11-14, Link v0.65.0): jobs OpenVibe places here for anyone, in the
    // same sandbox as yours, never with your sign-ins. Shown wherever the machine has a job worker or could have one.
    const w = c.worker || null;
    if (w || (m.roles || []).includes('codes.worker')) {
        // As its note says: while the connection is only for your own jobs, only their tools (with no network) run.
        const jobsYes = () => ((mcSaver(m).m.controls || {}).network_for === 'owner'
            ? 'runs other people\u2019s tools, with no network. Their coding tasks and agents run here once its internet connection is for everybody\u2019s jobs.'
            : 'runs other people\u2019s coding tasks, agents and tools.');
        const canJobs = !!(w && w.serve_others && w.classes && w.classes.length);
        field.append(mcRow(`mc-${m.id}-jobs`, 'fa-people-group', 'Run other people\u2019s coding tasks, agents and tools',
            'Coding tasks, agents and the tools people make on openvibe.tools may run here, each in its own locked box: tasks and agents with only the public internet (through this computer\u2019s connection), tools with no network at all. They never get your files, your sign-ins or your keys.',
            false, null,
            { saves: { ...saves('shared-jobs', jobsYes, 'runs only yours.'), ...needs('Only their tools run now, with no network: its internet connection is only for your own jobs.') }, disabled: !canJobs && !c.shared_jobs, hint: canJobs ? '' : 'This computer runs only your own tasks. Set it up again with: openvibe-link install --worker --serve-others' }));
    }
    if (typeof mcAccessSwitches === 'function') field.append(...[mcAccessSwitches(m, 'others')].filter(Boolean));
    // Routes (plan routes R5, route-sharing.js): other people's OpenVibe connections through it, off until you say.
    if (typeof mcRouteSwitch === 'function') field.append(...[mcRouteSwitch(m)].filter(Boolean));
    return field;
}

/** The live screen: Show/Stop, ten minutes by Bot's default, the picture, and Take over. */
function mcScreenBlock(card, m) {
    const c = m.controls || null;
    const screen = c && c.screen;
    if (!screen || !screen.available) return null;
    // Offline with nothing showing: there is no picture to start; the links below can still be revoked.
    if (!m.online && !screen.live) return null;
    const block = mcEl('div', 'mc-screen-block', [], { 'data-screen-block': m.id });
    const acts = mcEl('div', 'mc-acts');
    const show = mcEl('button', 'btn btn-primary btn-small', [mcIcon('fa-display'), screen.live ? ' Watch my screen' : ' Show my screen'], { type: 'button' });
    show.addEventListener('click', async () => {
        show.disabled = true;
        try {
            await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen`, { method: 'POST', body: JSON.stringify({ desk: 'main' }) });
            // The list was drawn again while the start was on its way: the card is gone, and so is its picture.
            if (!mcMountPlayer(card, block, m, 'main', true)) return;
            mcSay('Showing the screen: the picture appears in a few seconds.');
            show.hidden = true;
        } catch (e) { mcSay(e.message || 'The screen could not be shown.', true); }
        finally { show.disabled = false; }
    });
    const stop = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-stop'), ' Stop showing my screen'], { type: 'button' });
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        try {
            await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen`, { method: 'DELETE' });
            mcUnmountPlayer(card);
            mcSay('Your screen is no longer shown.');
            show.hidden = false;
        } catch (e) { mcSay(e.message || 'The screen could not be stopped.', true); }
        finally { stop.disabled = false; }
    });
    acts.append(show, stop);
    block.append(acts, mcEl('p', 'mc-confirm', ['Live to you only, for 10 minutes. Nothing is recorded, and the computer says on its desktop that its screen is live.']));
    // A screen already showing when the card was drawn: connect without starting a second one.
    if (screen.live && m.online) mcMountPlayer(card, block, m, 'main', false);
    return block;
}

/** The links made for this machine's screen: list them, and revoke one for good. */
function mcSharesBlock(m) {
    const c = m.controls || {};
    if (!c.computer || !((c.screen && c.screen.available) || (c.desk && c.desk.available))) return null;
    const block = mcEl('div', 'mc-shares');
    const button = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-link'), ' Screen links'], { type: 'button' });
    const list = mcEl('div', 'mc-shares-list');
    list.hidden = true;
    const draw = (shares) => {
        if (!shares.length) {
            list.replaceChildren(mcEl('p', 'mc-confirm', ['No screen links. Your agent makes one when it shows you a desk.']));
            return;
        }
        list.replaceChildren(...shares.map((s) => {
            const meta = ` · ${s.control ? 'watch and use' : 'watch only'}${s.desk && s.desk !== 'main' ? ` · ${s.desk}` : ''}${s.expires_at ? ` · until ${new Date(s.expires_at).toLocaleString()}` : ''}`;
            const row = mcEl('div', 'mc-share-row', [mcEl('span', '', [mcEl('b', '', [s.label || 'A screen link']), mcEl('small', '', [meta])])]);
            const revoke = mcEl('button', 'btn btn-small mc-revoke', ['Revoke'], { type: 'button' });
            revoke.addEventListener('click', async () => {
                revoke.disabled = true;
                try {
                    await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/shares/${encodeURIComponent(s.id)}`, { method: 'DELETE' });
                    mcSay('The screen link is revoked.');
                    row.remove();
                } catch (e) { mcSay(e.message || 'The link could not be revoked.', true); revoke.disabled = false; }
            });
            row.append(revoke);
            return row;
        }));
    };
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            const out = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/shares`);
            draw((out && out.shares) || []);
            list.hidden = false;
        } catch (e) { mcSay(e.message || 'The screen links could not be read.', true); }
        finally { button.disabled = false; }
    });
    block.append(button, list);
    return block;
}

/* The jobs that ran on this machine (plan 8.2, Codex's Link hub walk 12-09: the hub had no job history): your own of
   the last 30 days from Bot, newest first, and how many of other people's ran here (never who or what). Read the first
   time the tab opens. */
const MC_JOB_WORDS = { queued: 'Waiting', placed: 'Starting', running: 'Running', succeeded: 'Done', failed: 'Failed', cancelled: 'Cancelled', expired: 'Expired' };
function mcDuration(ms) {
    if (!Number.isFinite(ms)) return '';
    const s = Math.round(ms / 1000);
    return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}
/** One job: how it went, then (on the box of all machines) where, its class, when, how long, and a failure's exit code. */
function mcJobRow(j, where) {
    const word = MC_JOB_WORDS[j.state] || j.state;
    const bits = [where, j.class, j.created_at ? mcAgo(j.created_at) : '', mcDuration(j.wall_ms), j.state === 'failed' && j.exit_code != null ? `exit ${j.exit_code}` : ''].filter(Boolean);
    return mcEl('li', `mc-job is-${j.state}`, [mcEl('b', '', [word]), mcEl('small', '', [bits.join(' · ')])]);
}
function mcJobsBlock(m) {
    const block = mcEl('div', 'mc-jobs');
    const list = mcEl('ul', 'mc-jobs-list');
    const note = mcEl('p', 'mc-confirm', ['Reading the jobs…']);
    block.append(list, note);
    async function load() {
        try {
            const out = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/jobs`);
            const jobs = (out && out.jobs) || [];
            const others = Number(out && out.others) || 0;
            list.replaceChildren(...jobs.map((j) => mcJobRow(j)));
            const days = Number(out && out.days) || 30;
            const words = [];
            if (!jobs.length) words.push(`No jobs of yours ran here in the last ${days} days.`);
            if (others) words.push(`${jobs.length ? 'Also ' : ''}${others} ${others === 1 ? 'job' : 'jobs'} for other people ran here in the last ${days} days.`);
            note.textContent = words.join(' ');
            note.hidden = !words.length;
        } catch (e) {
            note.textContent = e.message || 'The jobs could not be read.';
            note.hidden = false;
        }
    }
    return { block, load };
}

/* Jobs on all your machines (plan 286, the Link strip's Jobs): every machine's Jobs tab in one list, newest first, each
   job with the machine it ran on. openvibe.link/jobs lands on the hub as ?jobs=1, read here before the page writes its
   section into the address (boot.js runs after this script). A machine whose jobs could not be read is named, never
   counted as one with no jobs. Each read is numbered: an older read's late answer draws nothing over a newer one. */
const mcJobsWanted = typeof location !== 'undefined' && /(?:^|[?&])jobs=1(?:&|$)/.test(String(location.search || ''));
let mcJobsRead = 0;
let mcJobsShown = false;
async function loadMachineJobs() {
    const box = document.getElementById('mc-jobs-all');
    if (!box) return;
    const run = ++mcJobsRead;
    const again = mcEl('button', 'btn btn-outline btn-small', ['Refresh'], { type: 'button' });
    again.addEventListener('click', () => { loadMachineJobs(); });
    const head = mcEl('div', 'mc-jobs-top', [mcEl('h3', 'ma-h', [mcEl('span', 'icon', [mcIcon('fa-list-check')]), ' Jobs on all your machines']), again]);
    let out;
    try { out = (await apiFetch('/api/v1/machines/jobs')) || {}; } catch (e) {
        if (run !== mcJobsRead) return;
        box.replaceChildren(head, mcEl('p', 'mc-confirm is-bad', [e.status === 401 ? 'Sign in again to see your jobs.' : 'Your jobs could not be read just now. Try Refresh.']));
        box.hidden = false;
        return;
    }
    if (run !== mcJobsRead) return;
    const name = (m) => m.name || 'A machine';
    const names = new Map((out.machines || []).map((m) => [m.id, name(m)]));
    const jobs = Array.isArray(out.jobs) ? out.jobs : [];
    const unread = Array.isArray(out.unread) ? out.unread : [];
    const days = Number(out.days) || 30;
    const others = (out.machines || []).reduce((n, m) => n + (Number(m.others) || 0), 0);
    // Machines past the first ones were not asked about: then nothing here speaks for all of them, only for those read.
    const more = Math.max(0, Math.floor(Number(out.more) || 0));
    const shown = (out.machines || []).length;
    const where = more ? `the ${shown} ${shown === 1 ? 'machine' : 'machines'} in this list` : 'your machines';
    const notes = [];
    if (!jobs.length && !unread.length) notes.push(mcEl('p', 'mc-confirm', [`No jobs of yours ran on ${where} in the last ${days} days.`]));
    if (unread.length) notes.push(mcEl('p', 'mc-confirm is-bad', [`The jobs on ${unread.map(name).join(', ')} could not be read just now. Try Refresh.`]));
    if (others) notes.push(mcEl('p', 'mc-confirm', [`${others} ${others === 1 ? 'job' : 'jobs'} for other people ran on ${where} in the last ${days} days.`]));
    if (more) notes.push(mcEl('p', 'mc-confirm', [more === 1 ? '1 more machine was not read: open its card for its jobs.' : `${more} more machines were not read: open their cards for their jobs.`]));
    const list = mcEl('ul', 'mc-jobs-list', jobs.map((j) => mcJobRow(j, names.get(j.machine_id) || 'A machine')));
    box.replaceChildren(head, mcEl('p', 'muted ma-note', [`Your own jobs of the last ${days} days, newest first. Each machine's card has its own too.`]), ...(jobs.length ? [list] : []), ...notes);
    box.hidden = false;
    if (mcJobsWanted && !mcJobsShown) { mcJobsShown = true; if (box.scrollIntoView) box.scrollIntoView({ block: 'start' }); }
}

/** The desks running on this machine: watched/taken over, stopped, or put on the owner's Live channel. */
function mcDesksBlock(card, m) {
    const d = m.controls && m.controls.desk;
    if (!d || !d.available || !m.online) return null;
    const block = mcEl('div', 'mc-desks');
    const button = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-display'), ' See its desks'], { type: 'button' });
    const list = mcEl('div', 'mc-desks-list');
    list.hidden = true;
    const draw = (desks, maxDesks) => {
        if (!desks.length) {
            list.replaceChildren(mcEl('p', 'mc-confirm', ['No desks are running. An agent\'s task starts a desk of its own here, and stops it when it is done.']));
            return;
        }
        list.replaceChildren(...desks.map((desk) => {
            const meta = ` · ${desk.kind || 'desk'}${Number.isInteger(desk.width) ? ` · ${desk.width}×${desk.height}` : ''}`;
            const row = mcEl('div', 'mc-desk-row', [mcEl('span', '', [mcEl('b', '', [desk.desk]), mcEl('small', '', [meta])])]);
            const acts = mcEl('div', 'mc-acts');
            const watch = mcEl('button', 'btn btn-small', ['Watch and take over'], { type: 'button' });
            watch.addEventListener('click', async () => {
                watch.disabled = true;
                try {
                    await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen`, { method: 'POST', body: JSON.stringify({ desk: desk.desk }) });
                    if (!mcMountPlayer(card, block, m, desk.desk, true)) return;
                    mcSay(`Showing ${desk.desk}.`);
                } catch (e) { mcSay(e.message || 'The desk could not be shown.', true); }
                finally { watch.disabled = false; }
            });
            const stop = mcEl('button', 'btn btn-outline btn-small', ['Stop'], { type: 'button' });
            stop.addEventListener('click', async () => {
                stop.disabled = true;
                try {
                    await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/desks/${encodeURIComponent(desk.desk)}/stop`, { method: 'POST', body: '{}' });
                    mcSay(`${desk.desk} is stopped.`);
                } catch (e) { mcSay(e.message || 'The desk could not be stopped.', true); stop.disabled = false; }
            });
            const live = mcEl('details', 'mc-desk-live', [mcEl('summary', 'btn btn-outline btn-small', ['Show live on my channel']),
                mcEl('p', 'mc-confirm', ['Everyone can watch this desk on your OpenVibe Live channel for up to 30 minutes: what your agent does and every page it opens, signed-in pages included.']),
                (() => {
                    const go = mcEl('button', 'btn btn-small mc-revoke', ['Go live with this desk'], { type: 'button' });
                    go.addEventListener('click', async () => {
                        go.disabled = true;
                        try {
                            const out = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/desks/${encodeURIComponent(desk.desk)}/live`, { method: 'POST', body: '{}' });
                            mcSay(out && out.channel_url ? `Live on ${out.channel_url} for up to 30 minutes.` : `${desk.desk} is live on your OpenVibe Live channel for up to 30 minutes.`);
                            if (out && out.channel_url) list.append(mcEl('p', 'mc-confirm', [mcEl('a', '', [out.channel_url], { href: out.channel_url })]));
                        } catch (e) { mcSay(e.message || 'The desk could not go live.', true); go.disabled = false; }
                    });
                    return go;
                })()]);
            acts.append(watch, stop, live);
            row.append(acts);
            return row;
        }).concat(maxDesks ? [mcEl('p', 'mc-confirm', [`At most ${maxDesks} whole ${maxDesks === 1 ? 'desk' : 'desks'} at once here; a browser desk counts as half.`])] : []));
    };
    button.addEventListener('click', async () => {
        button.disabled = true;
        try {
            const out = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/desks`);
            draw((out && out.desks) || [], out && out.max_desks);
            list.hidden = false;
        } catch (e) { mcSay(e.message || 'The machine\'s desks could not be read.', true); }
        finally { button.disabled = false; }
    });
    // UI note #655 (12-13): a fresh computer of yours on this machine, chosen already on openvibe.computer. Only a desk
    // host (the role Computer places on) offers it.
    if ((m.roles || []).includes('desks.host')) {
        block.append(mcEl('a', 'btn btn-small', [mcIcon('fa-display'), ' Start a computer here'], { href: `https://openvibe.computer/?where=${encodeURIComponent(m.id)}#start` }));
    }
    block.append(button, list);
    return block;
}

/* ── The picture: OpenRestream's viewer signaling, the same mediasoup flow the Bot page used ───────────────── */

const MC_MEDIASOUP_URL = 'https://esm.sh/mediasoup-client@3.18.7';
let mcMediasoup = null;
const mcLoadMediasoup = () => (mcMediasoup ||= import(MC_MEDIASOUP_URL).then(
    (m) => m.Device || (m.default && m.default.Device),
    (e) => { mcMediasoup = null; throw e; }));

function mcViewerWait(ws, type, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(new Error('the screen signaling socket closed'));
        let timer;
        const done = (finish) => { clearTimeout(timer); ws.removeEventListener('message', onMessage); ws.removeEventListener('close', onClose); finish(); };
        const onMessage = (e) => {
            let m; try { m = JSON.parse(e.data); } catch { return; }
            if (m.type === type) done(() => resolve(m));
            else if (m.type === 'watch-queued') done(() => reject(new Error('nothing is publishing yet')));
            else if (m.type === 'sfu-error' || m.type === 'sfu-viewer-error') done(() => reject(new Error(m.error || m.type)));
        };
        const onClose = () => done(() => reject(new Error('the screen signaling socket closed')));
        timer = setTimeout(() => done(() => reject(new Error(`no ${type} from the screen`))), timeoutMs);
        ws.addEventListener('message', onMessage);
        ws.addEventListener('close', onClose);
    });
}

/** Play a live screen's viewer URL (the mediasoup sfu-viewer flow) in `video`; stop() ends it for good. */
function mcPlayStream(video, url, say) {
    let current = null, timer = null, attempt = 0, stopped = false;
    function teardown() {
        const session = current; current = null;
        video.srcObject = null;
        if (!session) return;
        for (const c of session.consumers) { try { c.close(); } catch { /* gone */ } }
        if (session.transport) { try { session.transport.close(); } catch { /* gone */ } }
        if (session.ws) { try { session.ws.close(); } catch { /* gone */ } }
    }
    function retry() {
        if (timer || stopped) return;
        video.hidden = true; teardown();
        timer = setTimeout(() => { timer = null; connect(); }, Math.min(10000, 500 * 2 ** attempt++));
    }
    async function connect() {
        const session = { ws: null, transport: null, consumers: [] };
        const stale = () => current !== session;
        current = session;
        try {
            const ws = new WebSocket(url);
            session.ws = ws;
            await new Promise((open, fail) => { ws.addEventListener('open', open, { once: true }); ws.addEventListener('close', () => fail(new Error('the screen signaling socket closed')), { once: true }); });
            if (stale()) return;
            ws.send(JSON.stringify({ type: 'watch' }));
            const ready = await mcViewerWait(ws, 'sfu-viewer-ready');
            if (stale()) return;
            if (!ready.producers || !ready.producers.length) throw new Error('the screen has no live track yet');
            const Device = await mcLoadMediasoup();
            if (stale()) return;
            const device = new Device();
            await device.load({ routerRtpCapabilities: ready.rtpCapabilities });
            if (stale()) return;
            ws.send(JSON.stringify({ type: 'sfu-viewer-create-transport' }));
            const created = await mcViewerWait(ws, 'sfu-viewer-transport-created');
            if (stale()) return;
            const transport = device.createRecvTransport({ id: created.id, iceParameters: created.iceParameters, iceCandidates: created.iceCandidates, dtlsParameters: created.dtlsParameters, iceServers: created.iceServers || [] });
            session.transport = transport;
            transport.on('connect', ({ dtlsParameters }, cb, errb) => {
                if (stale()) return errb(new Error('the screen session is gone'));
                ws.send(JSON.stringify({ type: 'sfu-viewer-connect-transport', transportId: transport.id, dtlsParameters }));
                mcViewerWait(ws, 'sfu-viewer-transport-connected').then(() => cb(), () => errb(new Error('the screen transport did not connect')));
            });
            const media = new MediaStream();
            for (const producer of ready.producers) {
                ws.send(JSON.stringify({ type: 'sfu-viewer-consume', transportId: transport.id, producerId: producer.id, rtpCapabilities: device.rtpCapabilities }));
                const consumed = await mcViewerWait(ws, 'sfu-viewer-consumed');
                if (stale()) return;
                const consumer = await transport.consume({ id: consumed.id, producerId: consumed.producerId, kind: consumed.kind, rtpParameters: consumed.rtpParameters });
                session.consumers.push(consumer);
                media.addTrack(consumer.track);
            }
            if (stale()) return;
            video.srcObject = media;
            video.hidden = false;
            say('Live.');
            attempt = 0;
            await video.play().catch(() => { /* autoplay holds the track anyway */ });
            ws.addEventListener('close', () => { if (!stale()) retry(); });
        } catch (e) { if (!stale()) retry(); }
    }
    connect();
    return { stop() { stopped = true; if (timer) { clearTimeout(timer); timer = null; } teardown(); video.hidden = true; } };
}

/**
 * Mount one player on the card (stopping any other) and poll the screen's state for its viewer URL. A card a redraw
 * took away (mcRedrawList) gets none: a start that answers late would otherwise poll and stream off the page. Null then.
 */
function mcMountPlayer(card, block, m, desk, takeOver) {
    if (!card || card._mcGone) return null;
    mcUnmountPlayer(card);
    const figure = mcEl('figure', 'mc-screen', [], { tabindex: '0', 'data-desk': desk });
    const video = mcEl('video', '', [], { muted: '', autoplay: '', playsinline: '' });
    video.hidden = true;
    const status = mcEl('p', 'mc-confirm', ['Waiting for the machine…'], { role: 'status' });
    const use = mcEl('input', '', [], { type: 'checkbox', id: `mc-${m.id}-${desk.replace(/\W/g, '-')}-use` });
    const useRow = mcEl('label', 'mc-role mc-takeover', [use, mcEl('span', 'mc-role-ic', [mcIcon('fa-keyboard')]),
        mcEl('span', 'mc-role-t', [mcEl('b', '', ['Use the mouse and keyboard']), mcEl('small', '', [desk === 'main' ? 'Clicks and keys on the picture go to the computer.' : 'While you use it, the agent waits on this desk.'])])], { for: use.getAttribute('id') });
    const stop = mcEl('button', 'btn btn-outline btn-small', ['Stop showing it'], { type: 'button' });
    let player = null, timer = null, stopped = false;
    const say = (t) => { status.textContent = t || ''; };
    const poll = async () => {
        if (stopped) return;
        let s = null;
        try { s = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen`); } catch (e) { say(e.message || 'The screen could not be read.'); }
        // Stopped while the read was on its way (the card was redrawn, or Stop): start no picture for it.
        if (stopped) return;
        if (s && s.live && s.signaling_url && !player) { say('Connecting to the screen…'); player = mcPlayStream(video, s.signaling_url, say); }
        else if (player && s && s.state === 'off') { player.stop(); player = null; say('The screen is no longer shown.'); }
        else if (!player) say(s && s.online === false ? 'The machine is offline.' : 'Waiting for the machine…');
        if (!stopped) timer = setTimeout(poll, player ? 5000 : 1500);
    };
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        try {
            await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen`, { method: 'DELETE' });
            say('Stopped.');
        } catch (e) { say(e.message || 'The screen could not be stopped.'); }
        stopped = true; clearTimeout(timer);
        if (player) { player.stop(); player = null; }
        stop.disabled = false;
    });
    mcAttachTakeOver(figure, video, m, use);
    figure.append(video, status, useRow, stop);
    block.append(figure);
    card._mcPlayer = { stop() { stopped = true; clearTimeout(timer); if (player) player.stop(); }, figure, use };
    poll();
    if (takeOver) figure.focus();
    return card._mcPlayer;
}

function mcUnmountPlayer(card) {
    const p = card && card._mcPlayer;
    if (!p) return;
    p.stop();
    if (p.figure) p.figure.remove();
    card._mcPlayer = null;
}

/** Draw the machines list anew: every card's live screen stops first, so a card that is gone streams and polls no more. */
function mcRedrawList(list, kids) {
    for (const card of list.querySelectorAll('[data-machine]')) { card._mcGone = true; mcUnmountPlayer(card); }
    list.replaceChildren(...kids);
}

/** The owner's mouse and keyboard on the picture, as the removed page's "Take over": positions in picture pixels. */
function mcAttachTakeOver(figure, video, m, use) {
    const send = (value) => apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/screen/input`, { method: 'POST', body: JSON.stringify(value) }).catch((e) => mcSay(e.message || 'The computer did not do it.', true));
    const at = (ev) => {
        if (!video.videoWidth) return null;
        const r = video.getBoundingClientRect();
        const scale = Math.min(r.width / video.videoWidth, r.height / video.videoHeight);
        const ox = (r.width - video.videoWidth * scale) / 2, oy = (r.height - video.videoHeight * scale) / 2;
        const x = Math.round((ev.clientX - r.left - ox) / scale), y = Math.round((ev.clientY - r.top - oy) / scale);
        return x < 0 || y < 0 || x > video.videoWidth || y > video.videoHeight ? null : { x, y, width: video.videoWidth, height: video.videoHeight };
    };
    const on = () => !!(use && use.checked);
    let clickTimer = null;
    figure.addEventListener('click', (ev) => { if (!on()) return; const p = at(ev); if (!p) return; ev.preventDefault(); clearTimeout(clickTimer); clickTimer = setTimeout(() => send({ action: 'click', ...p }), 220); });
    figure.addEventListener('dblclick', (ev) => { if (!on()) return; const p = at(ev); if (!p) return; ev.preventDefault(); clearTimeout(clickTimer); send({ action: 'double_click', ...p }); });
    figure.addEventListener('contextmenu', (ev) => { if (!on()) return; const p = at(ev); if (!p) return; ev.preventDefault(); send({ action: 'right_click', ...p }); });
    let wheel = 0, wheelAt = null, wheelTimer = null;
    figure.addEventListener('wheel', (ev) => {
        if (!on()) return; const p = at(ev); if (!p) return; ev.preventDefault();
        wheel += ev.deltaY; wheelAt = p; clearTimeout(wheelTimer);
        wheelTimer = setTimeout(() => { const dy = Math.max(-20, Math.min(20, Math.round(wheel / 60))); wheel = 0; if (dy) send({ action: 'scroll', ...wheelAt, dy }); }, 150);
    }, { passive: false });
    const NAMES = { Enter: 'Return', Backspace: 'BackSpace', Tab: 'Tab', Escape: 'Escape', Delete: 'Delete', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Home: 'Home', End: 'End', PageUp: 'Prior', PageDown: 'Next', Insert: 'Insert', ' ': 'space' };
    let text = '', textTimer = null;
    const flush = () => { if (text) { const t = text; text = ''; send({ action: 'type', text: t }); } };
    figure.addEventListener('keydown', (ev) => {
        if (!on()) return;
        const mods = [ev.ctrlKey && 'ctrl', ev.altKey && 'alt', ev.metaKey && 'super'].filter(Boolean);
        if (['Control', 'Alt', 'Shift', 'Meta'].includes(ev.key)) return;
        ev.preventDefault();
        if (!mods.length && ev.key.length === 1) { text += ev.key; clearTimeout(textTimer); textTimer = setTimeout(flush, 120); return; }
        flush();
        const name = NAMES[ev.key] || (/^F\d{1,2}$/.test(ev.key) ? ev.key : (ev.key.length === 1 ? ev.key.toLowerCase() : null));
        if (!name || !/^[A-Za-z0-9_]+$/.test(name)) return;
        if (ev.shiftKey && mods.length) mods.push('shift');
        send({ action: 'key', keys: [...mods, name].join('+') });
    });
}

function mcRename(card, m, nameEl) {
    const input = mcEl('input', 'mc-rename', [], { type: 'text', maxlength: '80', 'aria-label': 'New name' });
    input.value = m.name || '';
    const save = async () => {
        const v = input.value.trim();
        if (!v || v === m.name) { input.replaceWith(nameEl); return; }
        try {
            const out = await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: JSON.stringify({ name: v }) });
            m.name = (out && out.machine && out.machine.name) || v;
            nameEl.textContent = m.name;
            mcSay('Renamed.');
        } catch (e) { mcSay(e.message || 'The name could not be saved.', true); }
        input.replaceWith(nameEl);
    };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') save(); if (ev.key === 'Escape') input.replaceWith(nameEl); });
    input.addEventListener('blur', save);
    nameEl.replaceWith(input);
    input.focus(); input.select();
}

/** Revoking is for good: a second, explicit press, in the page. */
function mcConfirmRevoke(acts, m) {
    const keep = [...acts.childNodes];
    const sure = mcEl('button', 'btn btn-small mc-revoke is-sure', ['Revoke for good'], { type: 'button' });
    const back = mcEl('button', 'btn btn-outline btn-small', ['Keep it'], { type: 'button' });
    const note = mcEl('span', 'mc-confirm', ['It stops working for you at once; pairing it again needs a new code.']);
    back.addEventListener('click', () => acts.replaceChildren(...keep));
    sure.addEventListener('click', async () => {
        sure.disabled = true;
        try {
            await apiFetch(`/api/v1/machines/${encodeURIComponent(m.id)}/revoke`, { method: 'POST', body: '{}' });
            mcSay(`${m.name || 'The machine'} is revoked.`);
            loadMachines();
        } catch (e) { mcSay(e.message || 'It could not be revoked.', true); sure.disabled = false; }
    });
    acts.replaceChildren(note, sure, back);
    back.focus();
}

/**
 * What pairing a computer means (change list 13), in Network's words (server/registry/pairing-words.js, which OpenVibe
 * Link reads too): the line, with each phrase linked to the switch it names. A switch of a machine not paired yet would
 * only reload this page, so it stays plain words until the machine arrives; then it jumps to that machine's tab here.
 */
function mcPairWords(words) {
    if (!words || typeof words.text !== 'string' || !words.text) return null;
    const line = mcEl('p', 'mc-pair-means');
    let rest = words.text;
    for (const l of Array.isArray(words.links) ? words.links : []) {
        const at = l && typeof l.text === 'string' && l.text ? rest.indexOf(l.text) : -1;
        if (at < 0) continue;
        if (at) line.append(rest.slice(0, at));
        line.append(mcPairLink(l));
        rest = rest.slice(at + l.text.length);
    }
    if (rest) line.append(rest);
    return line;
}
function mcPairLink(l) {
    const href = String(l.href || '');
    const hub = /^https:\/\/openvibe\.link\/machines(#machine-[A-Za-z0-9_]{1,80}-(?:you|others))?$/.exec(href);
    if (hub) {
        if (!hub[1]) return l.text;
        const a = mcEl('a', '', [l.text], { href: hub[1] });
        a.addEventListener('click', (e) => { if ((location.hash || '') === hub[1]) { e.preventDefault(); mcGoToTab(hub[1]); } });
        return a;
    }
    // Elsewhere (your browsing switch): a new tab, so the code and the wait stay here.
    return /^https:\/\/[^\s"<>]+$/.test(href) ? mcEl('a', '', [l.text], { href, target: '_blank', rel: 'noopener' }) : l.text;
}
/** #machine-<id>-you or -others: that machine's card, on that tab. → whether the card was there. */
function mcGoToTab(hash) {
    const m = /^#machine-([A-Za-z0-9_]{1,80})-(you|others)$/.exec(hash || '');
    const card = m && document.getElementById(`machine-${m[1]}`);
    if (!card) return false;
    const tab = document.getElementById(`mc-${m[1]}-tab-${m[2]}`);
    if (tab && tab.click) tab.click();
    if (card.scrollIntoView) card.scrollIntoView({ block: 'start' });
    card.classList.toggle('is-linked', true);
    return true;
}
if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('hashchange', () => mcGoToTab(location.hash));

let mcPairRun = 0;         // the newest pairing step on screen: an older one's late answers draw nothing
let mcPairAsk = 0;         // the newest request for a code: an older request's late answer draws nothing

/** A one-time code and the command to run, then watch for the machine to arrive. */
async function mcPair() {
    const box = document.getElementById('mc-pair');
    const btn = document.getElementById('mc-pair-btn');
    if (!box) return;
    btn.disabled = true;
    const ask = ++mcPairAsk;
    try {
        const before = new Set([...document.querySelectorAll('[data-machine]')].map((c) => c.getAttribute('data-machine')));
        const out = await apiFetch('/api/v1/machines/pairings', { method: 'POST', body: '{}' });
        if (ask !== mcPairAsk) return;
        // Only a new code on screen makes the step before it old: a request that failed leaves that code, and its
        // watch for the machine, as they were (the code still works).
        const run = ++mcPairRun;
        const p = (out && out.pairing) || {};
        const code = mcEl('p', 'mc-code', [String(p.code || '')]);
        code.setAttribute('aria-label', 'Pairing code');
        const copyCode = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-copy'), ' Copy code'], { type: 'button' });
        copyCode.addEventListener('click', () => navigator.clipboard.writeText(String(p.code || '')).then(() => mcSay('Code copied.')));
        const qr = p.qr_data ? mcEl('img', 'mc-qr', [], { src: p.qr_data, alt: 'Scan this QR code to read the pairing code' }) : null;
        const cmd = mcEl('pre', 'mc-cmd', [mcEl('code', '', [String(p.installer || '')])]);
        const copy = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-copy'), ' Copy the command'], { type: 'button' });
        copy.addEventListener('click', () => navigator.clipboard.writeText(String(p.installer || '')).then(() => mcSay('Copied. Run it on the machine.')));
        const until = p.expires_at ? mcEl('span', 'mc-until', [`The code works until ${new Date(p.expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.`]) : null;
        const wait = mcEl('p', 'mc-wait', [mcEl('span', 'mc-wait-dot', [], { 'aria-hidden': 'true' }), 'Waiting for your machine…'], { role: 'status' });
        const pairContent = [mcEl('h4', '', ['Pair your computer']), mcPairWords(out && out.words), mcEl('ol', 'mc-steps', [mcEl('li', '', ['Open OpenVibe Link on the computer.']), mcEl('li', '', ['Enter this code or scan the QR code.']), mcEl('li', '', ['Give it a name when it connects.'])]), mcEl('div', 'mc-pair-code-row', [code, copyCode])];
        if (qr) pairContent.push(qr);
        pairContent.push(mcEl('p', 'muted', ['Or install Link with this command:']), cmd, mcEl('div', 'mc-pair-acts', [copy, until]), wait);
        box.replaceChildren(...pairContent.filter(Boolean));
        box.hidden = false;
        clearInterval(mcWatch);
        const t0 = Date.now();
        let arrived = false;
        mcWatch = setInterval(async () => {
            if (Date.now() - t0 > 15 * 60000) { clearInterval(mcWatch); wait.textContent = 'No machine yet. Pair again for a new code.'; return; }
            const list = await apiFetch('/api/v1/machines').catch(() => null);
            const fresh = ((list && list.machines) || []).find((m) => !before.has(m.id));
            if (!fresh || run !== mcPairRun || arrived) return;
            arrived = true;   // a slow read and the next tick both finding it draw it once
            clearInterval(mcWatch);
            const returnTo = new URLSearchParams(location.search).get('return_to');
            if (returnTo) {
                const done = new URL('https://openvibe.link/add-computer/complete');
                done.searchParams.set('return_to', returnTo);
                done.searchParams.set('machine', fresh.id);
                location.assign(done.toString());
                return;
            }
            mcSay(`${fresh.name || 'Your machine'} is paired. Choose what it does for you below.`);
            // The same line, now with this machine's own switches linked (its card is drawn first, so the links land).
            // Words that cannot be read keep the line without them: what pairing means is never left out.
            const [mine] = await Promise.all([
                apiFetch(`/api/v1/machines/pairing-words?machine=${encodeURIComponent(fresh.id)}`).catch(() => null),
                loadMachines(),
            ]);
            if (run !== mcPairRun) return;
            const words = mcPairWords(mine && mine.machine === fresh.id ? mine : out && out.words);
            box.replaceChildren(...[mcEl('h4', '', [`${fresh.name || 'Your machine'} is paired`]), words].filter(Boolean));
            box.hidden = !words;
        }, 5000);
    } catch (e) {
        mcSay(e.message || 'A code could not be made.', true);
    } finally { btn.disabled = false; }
}

/**
 * Machines that run your work (12-13, the owner: official versus community). Official machines are OpenVibe's own and the
 * companies it rents from; community machines are other people's computers lent through Link. Everyone starts on
 * official only; this switch is the person's own (Run keeps it, GET / PUT /api/v1/me/placement through Network).
 */
async function mcPlacementBlock() {
    let choice = null;
    try { choice = await apiFetch('/api/v1/me/placement'); } catch { choice = null; }
    const block = mcEl('section', 'mc-placement', [], { id: 'mc-placement', 'aria-labelledby': 'mc-placement-h' });
    block.append(mcEl('h3', '', [mcIcon('fa-shield-halved'), ' Machines that run your work'], { id: 'mc-placement-h' }));
    if (!choice) { block.append(mcEl('p', 'muted', ['Your choice of machines could not be read just now. Your work runs on official machines until it can.'])); return block; }
    const note = mcEl('p', 'mc-placement-now', []);
    const said = (on) => note.replaceChildren(on
        ? mcEl('span', '', [mcEl('b', '', ['Official and community machines. ']), 'Community machines are other people\'s computers: each job runs in its own sandbox, but their owner could look inside it. Use them for work where that would not matter to you.'])
        : mcEl('span', '', [mcEl('b', '', ['Official machines only. ']), 'Your work runs on OpenVibe\'s own machines and the companies it rents from, never on someone else\'s computer.']));
    said(choice.community);
    const row = mcRow('mc-community', 'fa-people-group', 'Use community machines too', 'More room when OpenVibe\'s machines are busy. Off by default.', choice.community, async (box) => {
        box.disabled = true;
        try {
            const out = await apiFetch('/api/v1/me/placement', { method: 'PUT', body: JSON.stringify({ community: box.checked }) });
            box.checked = !!out.community; said(out.community);
            mcSay(out.community ? 'Community machines can run your work now.' : 'Your work runs on official machines only.');
        } catch (e) { box.checked = !box.checked; mcSay(e.message || 'That did not save. Try again.', true); }
        box.disabled = false;
    });
    block.append(note, row, mcEl('p', 'mc-placement-more', [mcEl('a', '', ['Which machines are official, live'], { href: 'https://openvibe.network/how-it-works#s3' })]));
    return block;
}

async function loadMachines() {
    // The choice of machines sits above the list, once.
    if (!document.getElementById('mc-placement')) {
        const listEl = document.getElementById('mc-list');
        if (listEl) mcPlacementBlock().then((b) => { if (!document.getElementById('mc-placement')) listEl.before(b); }).catch(() => {});
    }
    const list = document.getElementById('mc-list');
    if (!list) return;
    const count = document.getElementById('mc-count');
    try {
        if (!mcRoles) mcRoles = ((await apiFetch('/api/v1/machines/roles').catch(() => null)) || {}).roles || [];
        const t = mcTick();
        const out = await apiFetch('/api/v1/machines');
        mcReadAt = Date.now();
        // apiFetch hands back {} for a 200 that was not JSON: that is a list not read, never "No machines yet".
        if (!out || !Array.isArray(out.machines)) throw new Error('the machine list could not be read');
        const machines = out.machines;
        machines.sort((a, b) => (b.online === true) - (a.online === true));
        if (count) count.textContent = `${machines.length} paired · ${machines.filter((m) => m.online).length} online now`;
        if (typeof myRowState === 'function') myRowState('machines', machines.length ? `${machines.length} paired, ${machines.filter((m) => m.online).length} online` : 'None paired yet');
        if (!machines.length) {
            const jobsBox = document.getElementById('mc-jobs-all');
            if (jobsBox) { mcJobsRead++; jobsBox.replaceChildren(); jobsBox.hidden = true; }
            mcRedrawList(list, [mcEl('div', 'mc-empty', [mcIcon('fa-laptop'), mcEl('p', '', [mcEl('b', '', ['No machines yet.']), ' Pair a computer: you get one command to run on it, and it shows up here.'])])]);
            return;
        }
        // Pools are an extra: when they cannot be read, the machines still show.
        const pools = (await apiFetch('/api/v1/machine-pools').catch(() => null)) || { pools: [], candidates: [] };
        mcNames = new Map(machines.map((m) => [m.id, m.name || MC_KIND[m.kind] || 'A machine']));
        for (const m of machines) m.pools = (pools.pools || []).filter((p) => p.machines.some((x) => x.id === m.id));
        mcRedrawList(list, [...machines.map((m) => mcCard(m, t)), ...mcPoolPickers(pools.candidates || [])]);
        // A link to one machine (#machine-<id>, from a share on Connect): the cards arrive after the page, so go to it now.
        const wanted = /^#machine-[A-Za-z0-9_-]{1,80}$/.test(location.hash) ? document.getElementById(location.hash.slice(1)) : null;
        // #machine-<id>-you or -others (pairing's line, here or in OpenVibe Link): that card, on that tab.
        if (!mcEl._wentTo && mcGoToTab(location.hash)) mcEl._wentTo = true;
        if (wanted && !mcEl._wentTo) { mcEl._wentTo = true; wanted.scrollIntoView({ block: 'start' }); wanted.classList.add('is-linked'); }
        loadMachineJobs().catch(() => {});
        if (typeof loadMachineAccess === 'function') loadMachineAccess().catch(() => {});
    } catch (e) {
        if (count) count.textContent = '';
        const jobsBox = document.getElementById('mc-jobs-all');
        if (jobsBox) { mcJobsRead++; jobsBox.replaceChildren(); jobsBox.hidden = true; }
        mcRedrawList(list, [mcEl('p', 'muted', [e.status === 401 ? 'Sign in to see your machines.' : 'Your machines could not be read just now.'])]);
    }
}

/* ── Pooled machines (bot.machine-pool@1): several of your machines on one local network serving one model together.
   The page proposes and stops a pool; each machine approves it on itself (in Node), never from here. ── */
let mcNames = new Map();     // machine id → the name its card shows
const mcName = (id) => mcNames.get(id) || 'A machine';
const mcGB = (mb) => `${(Number(mb) / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB`;

/** A pool on a member's card: who is the head, who has approved on itself, each machine's share, and Stop pool. */
function mcPoolBlock(pool) {
    const ready = pool.machines.every((x) => x.approved && x.ready);
    const waiting = pool.machines.filter((x) => !x.approved).length;
    const block = mcEl('fieldset', 'mc-roles mc-pool', [mcEl('legend', '', [`Pool of ${pool.machines.length} machines`])]);
    for (const x of pool.machines) {
        const state = !x.approved ? 'Waiting for approval on that machine' : x.ready ? 'Approved · ready' : 'Approved · paused or offline';
        block.append(mcEl('div', 'mc-role', [
            mcEl('span', 'mc-role-ic', [mcIcon(x.id === pool.head ? 'fa-crown' : 'fa-microchip')]),
            mcEl('span', 'mc-role-t', [mcEl('b', '', [mcName(x.id) + (x.id === pool.head ? ' (head)' : '')]),
                mcEl('small', '', [`${state} · ${Math.round(x.vram_share * 100)}% of the pool's VRAM and credits`])]),
        ]));
    }
    const note = waiting
        ? `${waiting} machine${waiting === 1 ? '' : 's'} still to approve this pool on itself, in Node (pool ${pool.id}).`
        : ready ? 'Serving as one offer. The head sees prompts; the others only receive tensors.' : 'Paused: a machine is in use, offline or outside its hours.';
    const stop = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-stop'), ' Stop pool'], { type: 'button' });
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        try {
            await apiFetch(`/api/v1/machine-pools/${encodeURIComponent(pool.id)}/revoke`, { method: 'POST', body: '{}' });
            mcSay('The pool is stopped. Each machine drops its private link and key at its next check.');
            loadMachines();
        } catch (e) { mcSay(e.message || 'The pool could not be stopped.', true); stop.disabled = false; }
    });
    block.append(mcEl('p', 'mc-confirm', [note]), mcEl('div', 'mc-acts', [stop]));
    return block;
}

/** "Pool these machines": one picker per local network with two or more of your machines that checked in lately. */
function mcPoolPickers(candidates) {
    const groups = new Map();
    for (const c of candidates) {
        if (!c.network) continue;
        if (!groups.has(c.network)) groups.set(c.network, []);
        groups.get(c.network).push(c);
    }
    return [...groups.values()].filter((g) => g.length >= 2).map((group) => {
        const panel = mcEl('fieldset', 'mc-roles mc-pool mc-card', [mcEl('legend', '', ['Pool these machines'])]);
        const boxes = group.map((c) => {
            const id = `mc-pool-${c.id}`;
            const box = mcEl('input', '', [], { type: 'checkbox', id, value: c.id });
            panel.append(mcEl('label', 'mc-role', [box, mcEl('span', 'mc-role-ic', [mcIcon('fa-microchip')]), mcEl('span', 'mc-role-t', [
                mcEl('b', '', [mcName(c.id)]), mcEl('small', '', [`${mcGB(c.free_vram)} free VRAM · ${mcGB(c.free_ram)} free RAM · ${c.hardware}`])])], { for: id }));
            return box;
        });
        const head = mcEl('select', 'mc-rename', [mcEl('option', '', ['Head: the most free VRAM'], { value: '' })], { 'aria-label': 'Which machine is the head' });
        group.forEach((c) => head.append(mcEl('option', '', [`Head: ${mcName(c.id)}`], { value: c.id })));
        const create = mcEl('button', 'btn btn-outline btn-small', [mcIcon('fa-layer-group'), ' Pool them'], { type: 'button' });
        create.addEventListener('click', async () => {
            const machines = boxes.filter((b) => b.checked).map((b) => b.value);
            if (machines.length < 2) { mcSay('Choose at least two machines.', true); return; }
            create.disabled = true;
            try {
                await apiFetch('/api/v1/machine-pools', { method: 'POST', body: JSON.stringify({ machines, ...(head.value ? { head: head.value } : {}) }) });
                mcSay('Pool proposed. Approve it on each machine; Node measures the links before it serves.');
                loadMachines();
            } catch (e) { mcSay(e.message || 'The pool could not be made.', true); create.disabled = false; }
        });
        panel.append(mcEl('p', 'mc-confirm', ['These machines checked in from the same local network. The head runs the model and sees prompts; the others lend their memory and only receive tensors. One price for the pool, and credits split by the VRAM each machine serves.']),
            mcEl('div', 'mc-acts', [head, create]));
        return panel;
    });
}
