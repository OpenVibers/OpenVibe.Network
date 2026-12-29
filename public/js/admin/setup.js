/* ═══════════════════════════════════════════════════════════════
   OpenVibe.Network — admin panel (/admin): the owner's Setup tab (/admin#setup).
   One checklist of everything only the owner can give the network (OWNER-SETUP-AND-ADMIN-CLARITY-DESIGN, 2026-11-07,
   section 1). The rows come from GET /api/admin/setup (server/admin/setup.js); saving, removing and testing a key go
   through the owner settings proxy (/api/admin/ai/config, server/admin/ai-config-proxy.js), with its fresh sign-in,
   vault, audit and alerts. A key is only ever written: its input is built as a DOM node, cleared and removed after
   saving, and never filled from anything the server sends.
   Classic script, global scope: it relies on admin/core.js (api, esc, toast, timeAgo, currentUser), glossary.js
   (glossaryLink) and ai.js (paiConfirm, paiUsd, paiParseUsd). No ES modules.
   ═══════════════════════════════════════════════════════════════ */
const SETUP = { data: null, loading: false, seq: 0, drawn: 0 };
// The checklist with the rows a service that does not answer now gave last time (kept_at): this page says they are old.
const SETUP_URL = '/api/admin/setup?kept=1';

/**
 * Take read number `mine` (from ++SETUP.seq when it was asked) unless a newer read is already on the page: an older
 * answer that lands later is dropped, but one that is still the newest drawn is not lost because a newer read failed or
 * is still on its way (two "Try again" at once, a reload after a save then a failed "Try again").
 */
function setupTake(mine, data) {
    if (mine < SETUP.drawn) return false;
    SETUP.drawn = mine;
    SETUP.data = data;
    return true;
}
const SETUP_STATE = {
    needed: { label: 'Needed', tone: 'bad' },
    provider: { label: 'Provider problem', tone: 'warn' },
    not_working: { label: 'Not working', tone: 'warn' },
    // Saved, but no test has passed for it yet (plan 332): not counted as connected.
    untested: { label: 'Not tested', tone: 'warn' },
    connected: { label: 'Connected', tone: 'ok' },
    optional: { label: 'Optional', tone: 'muted' },
};
const SETUP_SIGN_IN = '/login?reauth=1&return=%2Fadmin%23setup';
// Prepare, then confirm (12-06, the owner: "Confirm it's you" is his alone). A save the server refuses for want of a fresh
// sign-in waits here, in this page's memory only (never stored, never sent anywhere else), until the owner confirms once
// in a small sign-in window: then every waiting row is saved in one pass. An agent fills rows and presses Save; the owner
// presses one button. Reloading the page drops what waits (a key is never kept past the page).
const SETUP_QUEUE = new Map();
const SETUP_CONFIRM_URL = '/login?reauth=1&return=%2Fadmin%23reauth-done';
// The sign-in window comes back to /admin#reauth-done: tell the page that opened it, and close.
if (location.hash === '#reauth-done' && window.opener && window.opener !== window) {
    try { window.opener.postMessage({ type: 'ov-reauth-done' }, location.origin); } catch { /* the opener went away */ }
    window.close();
}

function setupPlural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }

/**
 * How many things wait on the owner's input: a dependent step counts once, with the row it follows (plan new 381). A
 * Not working row is an error, said apart ("N not working"), never one of these; the guide counts the same.
 */
function setupActions(c) { return typeof c.actions === 'number' ? c.actions : c.needed; }

/** "6 things need you · 2 not working · 3 not tested · 31 connected · 4 optional" */
function setupSummary(c) {
    const n = setupActions(c);
    const parts = [
        (n === 1 ? '1 thing needs you' : n + ' things need you') + (n < c.needed && !c.unknown ? ' (' + c.needed + ' steps)' : ''),
        c.not_working + ' not working',
    ];
    if (c.untested) parts.push(c.untested + ' not tested');
    parts.push(c.connected + ' connected');
    if (c.provider) parts.splice(1, 0, c.provider + ' waiting on the provider');
    // the provider notes could not be read: these rows may wait on the provider, so they are not said to need you
    if (c.unknown) parts.splice(1, 0, c.unknown + ' not known (provider notes could not be read)');
    if (c.optional) parts.push(c.optional + ' optional');
    return parts.join(' · ');
}

/** "Card payments" → "card payments", "GPUs" stays: the feature after "Needed for". */
function setupFor(text) {
    const t = String(text || '');
    return /^[A-Z][a-z]/.test(t) ? t.charAt(0).toLowerCase() + t.slice(1) : t;
}

function setupWhen(iso) {
    if (!iso) return '';
    try { return timeAgo(iso); } catch { return ''; }
}

/** "2026-12-06" → "Dec 6" (this year) or "Dec 6, 2025". */
function setupDay(d) {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d || ''));
    if (!m) return String(d || '');
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][+m[2] - 1];
    return mon + ' ' + (+m[3]) + (+m[1] === new Date().getFullYear() ? '' : ', ' + m[1]);
}

/** "https://developers.facebook.com/apps/" → "developers.facebook.com" */
function setupHost(url) {
    try { return new URL(url).host.replace(/^www\./, ''); } catch { return 'the provider'; }
}

/**
 * A provider problem in words (plan new 381): what the owner noted, since when, and that retrying is not the answer.
 * An old note (30 days or more) asks the owner to look again instead: old evidence is not current.
 */
function setupProblemLine(row) {
    const p = row.problem;
    const when = setupDay(p.since) + (p.days ? ', ' + setupPlural(p.days, 'day', 'days') + ' ago' : ', today');
    const note = p.note ? ' Your note: ' + p.note : '';
    if (p.stale) return 'You noted "' + p.label + '" on ' + when + '. Look whether it still holds, then note it again or clear it.' + note;
    const what = p.kind === 'issuance_discontinued' ? 'There is nothing to get there now: pick another option, or leave it.'
        : p.kind === 'captcha_broken' ? 'The provider has to fix it: trying again does not help.'
            : 'You asked; the provider decides. Nothing to do here until it answers.';
    return p.label + ' (noted ' + when + '). ' + what + note;
}

/** The state line in words: what waits, what failed, what is set, and a provider problem noted on it. */
function setupStateLine(row) {
    if (row.problem && row.problem.unknown) {
        const rest = setupStateBase(row);
        return 'Its provider note could not be read just now, so it may wait on the provider, not on you. Reload Setup before you act on it.' + (rest ? ' ' + rest : '');
    }
    if (row.problem && row.state === 'provider') return setupProblemLine(row);
    const base = setupStateBase(row);
    return row.problem && row.problem.stale ? (base ? base + ' ' : '') + setupProblemLine(row) : base;
}

function setupStateBase(row) {
    if (row.after && row.state === 'needed') {
        // a dependent step (plan new 381): it is done with, or after, the row above, never as an action of its own
        if (row.after.why === 'first') return 'Waits on "' + row.after.title + '" above: do that first.';
        // the same owner sign-in at the provider as the row above (plan new 381): one sign-in, then both apps
        if (row.after.why === 'same_sign_in') return 'Needs the same sign-in at ' + setupHost(row.get_it_at) + ' as "' + row.after.title + '" above: sign in there once for both.';
        // the same provider account another service asks for (plan new 381): one sign-up, counted there
        if (row.after.why === 'same_account') return 'Same account as "' + row.after.title + '" (' + row.after.service_name + '): sign up once there, then make this key too.';
        return 'Comes with "' + row.after.title + '" above: the same sign-up gives it.';
    }
    if (row.kind === 'prerequisite') return setupAccessLine(row);
    if (row.kind === 'task') {
        if (row.done) return 'Done' + (row.done.at ? ' on ' + row.done.at : '') + (row.done.by ? ' by @' + row.done.by : '') + '.'
            + (row.done.proof_missing ? ' No proof yet: add a link or a note.' : '');
        const then = row.unblocks && row.unblocks.length ? ' Then: ' + row.unblocks.map((u) => u.title).join(', ') + '.' : '';
        return (row.required_for ? 'Needed for ' + setupFor(row.required_for) + '.' : 'Nothing waits on it; do it when you can.') + then;
    }
    if (row.state === 'needed') {
        // one option of a group stands for all of them (12-06): any one of the others does the same job
        const or = row.alternatives ? ' Or any one of the ' + (row.alternatives === 1 ? 'other option' : row.alternatives + ' other options') + ' in this group.' : '';
        const one = row.steps > 1 ? ' One sign-up: ' + row.steps + ' keys, listed together.' : '';
        const sign = row.sign_in_steps > 1 ? ' One sign-in at ' + setupHost(row.get_it_at) + ' for ' + row.sign_in_steps + ' apps, listed together.' : '';
        const known = row.known_account ? ' You have this account already: "' + row.known_account.title + '" (' + row.known_account.service_name + ') is set.' : '';
        const also = row.shares && row.shares.length ? ' The same account also gives: ' + row.shares.map((x) => x.title + ' (' + x.service_name + ')').join(', ') + '.' : '';
        return 'Needed for ' + setupFor(row.required_for) + '.' + or + one + sign + known + also;
    }
    // an app nothing waits on, made at the same console as a Needed one above: the one sign-in makes it too (plan new 381)
    if (row.state === 'optional' && row.after && row.after.why === 'same_sign_in') return 'Nothing waits on it. If you want it too, the same sign-in at ' + setupHost(row.get_it_at) + ' as "' + row.after.title + '" above makes it.';
    if (row.state === 'optional') return '';   // the Optional chip says it (12-05: "Not set. Nothing waits on it." on 120 rows)
    const parts = [];
    if (row.pinned) parts.push('From the server\'s settings file' + (row.pin_env ? ' (' + row.pin_env + ')' : ''));
    else if (row.secret) parts.push((row.hint ? '••••' + row.hint : 'Locked') + (row.set_at ? ' · set ' + setupDay(row.set_at) : ''));
    else if (typeof row.value === 'boolean') parts.push(row.value ? 'On' : 'Off');
    else if (row.value !== null && row.value !== undefined) parts.push('Set to ' + (row.unit === 'nano_usd' ? '$' + paiUsd(row.value) : String(row.value)));
    else parts.push('Set');
    if (row.state === 'not_working' && row.last_test) parts.push('test failed ' + setupWhen(row.last_test.at) + ': ' + row.last_test.message);
    else if (row.last_test && row.last_test.passed) parts.push('test passed ' + setupWhen(row.last_test.at));
    // A test that could not tell (the provider did not answer in time) decides nothing: the row stays Not tested.
    else if (row.last_test && row.last_test.unverified) parts.push('the test ' + setupWhen(row.last_test.at) + ' could not tell: ' + row.last_test.message + ' · press Test again');
    else if (row.testable) parts.push(row.state === 'untested' ? 'saved, not tested yet: press Test' : 'not tested yet');
    return parts.join(' · ');
}

// Registrar access (plan new 381): the three answers, and the one thing to do next. A test (sandbox) key is never capacity.
const SETUP_ACCESS = [
    ['key', 'Key', { real: 'Real key', sandbox: 'Test (sandbox) key', unknown: 'Not answered' }],
    ['funded', 'Money on the account', { yes: 'Yes, or it needs none', no: 'No', unknown: 'Not answered' }],
    ['eligible', 'Allowed for real domains', { yes: 'Yes', no: 'No, or still waiting', unknown: 'Not answered' }],
];
function setupAccessLine(row) {
    const c = row.checks || {};
    const name = String(row.registrar || 'The registrar').replace(/ domains$/, '');
    const said = SETUP_ACCESS.map(([k, label, words]) => label + ': ' + (words[c[k]] || words.unknown).toLowerCase()).join(' · ');
    if (row.capacity) return name + ' can run real domains. ' + said + (row.answered && row.answered.at ? ' (answered ' + setupDay(row.answered.at) + ')' : '') + '.';
    const next = row.untested ? 'Test the ' + name + ' key above first: until it passes it is not known to work.'
        : c.key === 'sandbox' ? 'A test key runs no real domain: make a real key at ' + name + ' and save it above.'
        : c.key !== 'real' ? 'Say if the ' + name + ' key is a real one or a test (sandbox) key.'
        : c.funded === 'no' ? 'Add the money ' + name + ' asks for before its API renews or buys.'
        : c.funded !== 'yes' ? 'Say if the ' + name + ' account has the money it needs.'
        : c.eligible === 'no' ? 'Ask ' + name + ' to allow API access for real domains on this account.'
        : 'Say if ' + name + ' allows this account to run real domains.';
    return (row.old_answers ? 'Your earlier answers were for other keys. ' : '') + next + ' Not counted as working until all three are yes. ' + said + '.';
}

async function setupAccessSave(li, row, form, button) {
    const body = { registrar: row.registrar, basis: row.basis };
    for (const [k] of SETUP_ACCESS) body[k] = form.elements[k].value;
    button.disabled = true;
    try {
        await api('/api/admin/setup/registrar', { method: 'POST', body });
        toast('Registrar access saved', 'success');
        await loadSetup();
    } catch (err) {
        setupShowResult(li, (err && err.message) || 'It was not saved.', 'bad');
        button.disabled = false;
        if (err && err.body && err.body.code === 'setup.registrar_changed') await loadSetup();
    }
}

async function loadSetup() {
    const root = document.getElementById('setup-content');
    if (!root) return;
    if (!currentUser || !currentUser.is_owner) { root.innerHTML = ''; return; }
    if (SETUP.loading) return;
    SETUP.loading = true;
    const mine = ++SETUP.seq;
    if (!SETUP.data) root.innerHTML = '<div class="loading">Asking every service what it needs from you…</div>';
    try {
        const data = await api(SETUP_URL);
        if (!setupTake(mine, data)) return;   // a newer read (a "Try again") already drew the page
        setupRender(root);
        // The guided setup draws these rows too: it reads again when one changes (js/admin/guide.js).
        document.dispatchEvent(new CustomEvent('ov-setup-changed'));
    } catch (err) {
        // the rows already on screen stay usable; only a first read with nothing to show says it failed in their place
        if (mine < SETUP.drawn) return;
        if (SETUP.data) toast('Setup could not be read again: ' + (err.message || 'the request failed'), 'error');
        else root.innerHTML = setupHead('') + '<p class="pai-error">Setup could not be read: ' + esc(err.message || 'the request failed') + '</p>';
    } finally {
        SETUP.loading = false;
    }
}

/**
 * Try one service again (setup-v2-plan.md:53): it alone gets its full time, the rest of the page stays as it is meanwhile,
 * and a slower answer that comes after a newer read is dropped.
 */
async function setupRetry(button, service) {
    const s = ((SETUP.data && SETUP.data.services) || []).find((x) => x.service === service);
    const name = s ? s.name : service;
    button.disabled = true;
    button.textContent = 'Trying…';
    const mine = ++SETUP.seq;
    try {
        const data = await api(SETUP_URL + '&service=' + encodeURIComponent(service));
        if (!setupTake(mine, data)) return;
        setupRender(document.getElementById('setup-content'));
        document.dispatchEvent(new CustomEvent('ov-setup-changed'));
        const now = (data.services || []).find((x) => x.service === service);
        const named = (now && now.name) || name;
        toast(now && now.answered ? named + ' answered' : named + ' still does not answer', now && now.answered ? 'success' : 'error');
    } catch (err) {
        if (mine < SETUP.drawn || !button.isConnected) return;
        button.disabled = false;
        button.textContent = 'Try again';
        toast(name + ' could not be asked: ' + (err.message || 'the request failed'), 'error');
    }
}

/** The services that did not answer just now, each with its own "Try again"; empty when every one answered. */
function setupDownHtml(services) {
    const down = (services || []).filter((s) => !s.answered && s.retry);
    if (!down.length) return '';
    return '<section class="setup-down" aria-label="Services not answering"><p><strong>Not answering now</strong> · the rest of Setup works.</p><ul>'
        + down.map((s) => '<li><span>' + esc(s.why || s.name + ' did not answer.')
            + (s.kept_at ? ' Its rows below are from ' + esc(setupWhen(s.kept_at) || 'earlier') + '.' : '') + '</span> '
            + '<button type="button" class="btn pai-quiet" data-act="retry" data-service="' + esc(s.service) + '"><i class="fa-solid fa-rotate" aria-hidden="true"></i> Try again</button></li>').join('')
        + '</ul></section>';
}

/**
 * What the owner typed and has not saved yet, by row, so drawing the page again (a "Try again", another row saved)
 * never wipes it. Values move from the old input node to the new one: never through HTML, never stored.
 */
function setupTyped(root) {
    const out = new Map();
    for (const input of root.querySelectorAll('[data-setup-row] [data-setup-input]')) {
        const li = input.closest('[data-setup-row]');
        const dirty = input.type === 'checkbox' ? input.checked !== input.defaultChecked : input.value !== input.defaultValue;
        if (li && dirty) out.set(li.dataset.id, { value: input.value, checked: input.checked, focus: document.activeElement === input });
    }
    return out;
}

function setupRestoreTyped(root, typed) {
    for (const [id, t] of typed) {
        const input = root.querySelector('[data-setup-row][data-id="' + CSS.escape(id) + '"] [data-setup-input]');
        if (!input) continue;
        if (input.type === 'checkbox') input.checked = t.checked; else input.value = t.value;
        if (t.focus) input.focus();
    }
}

/**
 * What is left on each AI provider account (plan §AB.21: "the gift credits on all the providers need to be detectable"),
 * read live by OpenVibe.AI with your keys: a line under the head, "DeepSeek $12.50 (gift $10.00) · OpenRouter $12.75 ·
 * Moonshot (Kimi): no key yet". Read once a page; nothing is shown when AI does not answer.
 */
async function setupBalances(root) {
    let box = root.querySelector('#setup-balances');
    if (!box) {
        box = document.createElement('p');
        box.id = 'setup-balances'; box.className = 'setup-balances muted';
        const head = root.querySelector('.setup-head');
        if (!head) return;
        head.appendChild(box);
    }
    try {
        if (!SETUP.balances) SETUP.balances = await api('/api/admin/ai/config/balances');
    } catch { box.remove(); return; }
    const rows = (SETUP.balances && SETUP.balances.providers) || [];
    if (!rows.length) { box.remove(); return; }
    const money = (n, cur) => { try { return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur || 'USD' }).format(n); } catch { return '$' + Number(n).toFixed(2); } };
    box.textContent = '';
    const lead = document.createElement('strong'); lead.textContent = 'Left on your accounts: '; box.appendChild(lead);
    const basisOf = (r) => (['verified', 'estimated', 'unread'].includes(r.basis) ? r.basis : (r.state === 'read' ? 'verified' : 'unread'));
    const groups = [['verified', 'Verified'], ['estimated', 'Estimated'], ['unread', 'Unread']];
    let groupsShown = 0;
    groups.forEach(([basis, label]) => {
        const groupRows = rows.filter((r) => basisOf(r) === basis);
        if (!groupRows.length) return;
        if (groupsShown++) box.appendChild(document.createTextNode(' · '));
        const group = document.createElement('span');
        group.className = 'setup-bal-group'; group.setAttribute('data-basis', basis);
        const title = document.createElement('span'); title.className = 'setup-bal-basis'; title.textContent = label + ': '; group.appendChild(title);
        groupRows.forEach((r, i) => {
            if (i) group.appendChild(document.createTextNode(' · '));
            const s = document.createElement('span');
            s.className = 'setup-bal is-' + (r.state === 'read' ? (r.balance != null && r.balance < 1 ? 'low' : 'ok') : 'none') + ' basis-' + basis;
            s.textContent = r.state === 'read' && r.balance != null
                ? r.name + ' ' + money(r.balance, r.currency) + (r.gift ? ' (gift ' + money(r.gift, r.currency) + ')' : '')
                : r.name + ': ' + String(r.note || 'not read').replace(/^./, (c) => c.toLowerCase());
            if (r.note && r.state === 'read') s.title = r.note;
            group.appendChild(s);
        });
        box.appendChild(group);
    });
}

function setupHead(summary) {
    return '<header class="setup-head">'
        + '<h2><i class="fa-solid fa-list-check" aria-hidden="true"></i> Setup</h2>'
        + '<p class="muted">Everything only you can give OpenVibe: keys, accounts, limits and a few registrations, from every part of the network. Come here when something says it needs you, or when you change a key or an account.</p>'
        + (summary ? '<p class="setup-summary" role="status">' + summary + '</p>' : '')
        + '<p class="setup-help muted">Keys are written once and locked; nothing here can show one again. ' + glossaryLink('setup-states', 'What do Needed, Provider problem, Not working, Not tested, Connected and Optional mean?') + '</p>'
        + '<div id="setup-fresh" class="pai-fresh" hidden><i class="fa-solid fa-lock" aria-hidden="true"></i> <span>Confirm it\'s you to change keys and money settings.</span> <a class="btn btn-primary" href="' + SETUP_SIGN_IN + '">Sign in again</a> ' + glossaryLink('fresh-sign-in') + '</div>'
        + '</header>';
}

function setupRender(root) {
    const d = SETUP.data;
    const c = d.counts;
    const head = setupSummary(c).split(' · ');
    const summary = '<strong>' + esc(head[0]) + '</strong> · ' + esc(head.slice(1).join(' · '));
    const groups = d.groups.map((g) => {
        const counts = [];
        const acts = setupActions(g.counts);
        if (acts) counts.push('<span class="setup-count is-bad">' + setupPlural(acts, 'needs you', 'need you') + '</span>');
        if (g.counts.not_working) counts.push('<span class="setup-count is-warn">' + g.counts.not_working + ' not working</span>');
        if (g.counts.untested) counts.push('<span class="setup-count is-warn">' + g.counts.untested + ' not tested</span>');
        if (g.counts.provider) counts.push('<span class="setup-count is-muted">' + g.counts.provider + ' waiting on the provider</span>');
        if (g.counts.unknown) counts.push('<span class="setup-count is-muted">' + g.counts.unknown + ' not known</span>');
        return '<section class="setup-group" id="setup-group-' + esc(g.id) + '" aria-labelledby="setup-group-h-' + esc(g.id) + '">'
            + '<h3 id="setup-group-h-' + esc(g.id) + '">' + esc(g.label) + ' ' + counts.join(' ') + '</h3>'
            + (g.id === 'sign-in-apps' ? setupSigninCheckHtml() : '')
            + '<ol class="setup-rows">' + g.rows.map(setupRowHtml).join('') + '</ol></section>';
    }).join('');
    const empty = d.empty_groups && d.empty_groups.length
        ? '<p class="setup-empty muted">Nothing listed yet for ' + esc(d.empty_groups.map((g) => g.label).join(', ')) + ': the services that hold these have not published their settings yet.</p>'
        : '';
    const quiet = (d.services || []).filter((s) => s.note && !(!s.answered && s.retry));
    const reach = quiet.length
        ? '<details class="pai-more setup-services"><summary>Services that ask nothing yet (' + quiet.length + ')</summary><ul>' + quiet.map((s) => '<li>' + esc(s.note) + '</li>').join('') + '</ul></details>'
        : '';
    const typed = setupTyped(root);
    root.innerHTML = setupHead(summary)
        + setupDownHtml(d.services)
        + (d.rows.length ? groups : '<p class="muted">No service asks anything of you yet. When one publishes its settings, its keys appear here.</p>')
        + setupLimitsHtml(d.email_limits)
        + empty + reach
        + '<p class="setup-foot muted">Network\'s own email and Discord keys are on the <a href="/admin/settings">Settings</a> tab; the AI providers\' keys are also on the <a href="/admin/ai">AI</a> tab.</p>';
    for (const li of root.querySelectorAll('[data-setup-row]')) setupAttachControls(li);
    setupRestoreTyped(root, typed);
    setupBalances(root);
    root.onclick = setupClick;
    setupQueueShow(false);
    for (const id of SETUP_QUEUE.keys()) {
        const li = root.querySelector('[data-setup-row][data-id="' + CSS.escape(id) + '"]');
        if (li) setupShowResult(li, 'Ready. It saves when you confirm it\'s you (the bar at the top).', 'muted');
    }
    if (window.OVForms && window.OVForms.enhance) window.OVForms.enhance(root);
}

// "Check all now" under Sign-in apps (plan new 31): the sign-in key watch's check, right away, one line per app that is
// switched on (POST /api/admin/setup/sign-in-check). The server keeps each answer as that app's last test, so the rows
// are read again after it and their Connected or Not working follows. An app that works has its open watch alert closed,
// and its line says so; no switch or key changes. The last answer stays on screen until the page reloads.
function setupSigninCheckHtml() {
    return '<div class="setup-signin-check">'
        + '<button type="button" class="btn pai-quiet" data-act="signin-check"><i class="fa-solid fa-flask" aria-hidden="true"></i> Check all now</button>'
        + '<span class="muted">Tests every sign-in app that is switched on, the way the login page uses it.</span>'
        + '<div class="setup-result is-muted" data-signin-results role="status"' + (SETUP.signinCheck ? '>' + setupSigninResultsHtml(SETUP.signinCheck) : ' hidden>') + '</div>'
        + '</div>';
}

function setupSigninResultsHtml(r) {
    if (!r) return '';
    if (r.master_on === false) return '<p>Sign-in apps are all switched off, so none was checked.</p>';
    const apps = Array.isArray(r.apps) ? r.apps : [];
    if (!apps.length) return '<p>No sign-in app is switched on yet, so none was checked.</p>';
    // An unknown answer (testProvider `unknown`) confirms nothing: it is neither Works nor Not working.
    const toneOf = (a) => (a.unknown ? 'is-warn' : a.ok ? 'is-ok' : 'is-bad');
    const labelOf = (a) => (a.unknown ? 'Not known' : a.ok ? 'Works' : 'Not working');
    const bad = apps.filter((a) => !a.ok && !a.unknown).length;
    const unknown = apps.filter((a) => a.unknown).length;
    const parts = [];
    if (bad) parts.push(bad + ' not working');
    if (unknown) parts.push(unknown + ' not known');
    const head = 'Checked ' + setupPlural(apps.length, 'app', 'apps') + ': ' + (parts.length ? parts.join(', ') + '.' : 'all working.');
    return '<p><strong>' + esc(head) + '</strong></p><ul class="setup-signin-list">'
        + apps.map((a) => '<li class="' + toneOf(a) + '"><strong>' + esc(a.name) + '</strong> '
            + '<span class="setup-state ' + toneOf(a) + '">' + labelOf(a) + '</span> '
            + '<span>' + esc(a.message) + '</span>'
            + (a.ok && a.alert_closed ? ' <span class="setup-signin-closed">Its alert is closed.</span>' : '') + '</li>').join('')
        + '</ul>'
        + (r.not_recorded ? '<p>The rows below still show the last test before this one: ' + esc(r.not_recorded) + '. Press Check all now again.</p>' : '')
        + (r.alerts_not_closed ? '<p>An open alert could not be closed now. The next scheduled check closes it.</p>' : '');
}

// Only the latest press may draw its answer: an earlier one that answers late (a key was saved and the rows drawn
// again in between) is about keys that may be gone. The box is found again when the answer comes, as the rows may
// have been drawn again while it waited.
let setupSigninSeq = 0;
async function setupSigninCheck(button) {
    const seq = ++setupSigninSeq;
    const boxNow = () => document.querySelector('[data-signin-results]');
    let box = boxNow();
    button.disabled = true;
    button.innerHTML = '<i class="fa-solid fa-flask" aria-hidden="true"></i> Checking…';
    if (box) { box.className = 'setup-result is-muted'; box.textContent = 'Asking each sign-in app\'s provider…'; box.hidden = false; }
    try {
        const r = await api('/api/admin/setup/sign-in-check', { method: 'POST', body: {} });
        if (seq !== setupSigninSeq) return;
        SETUP.signinCheck = r;
        box = boxNow();
        if (box) { box.className = 'setup-result is-muted'; box.innerHTML = setupSigninResultsHtml(r); box.hidden = false; }
        if (Array.isArray(r.apps) && r.apps.some((a) => a.recorded)) loadSetup();
    } catch (err) {
        if (seq !== setupSigninSeq) return;
        box = boxNow();
        if (box) { box.className = 'setup-result is-bad'; box.textContent = err.message || 'The check did not run.'; box.hidden = false; }
    } finally {
        button.disabled = false;
        button.innerHTML = '<i class="fa-solid fa-flask" aria-hidden="true"></i> Check all now';
    }
}

/**
 * Which email limit applies (plan new 332): Network's three daily email limits as the senders read them, read only.
 * A saved 0 or a word falls back to the default, so the saved number and the one that applies can differ; for one
 * person the lower of the person and total limits wins. Changing a limit stays on the Settings tab.
 */
function setupLimitsHtml(e) {
    if (!e || !Array.isArray(e.limits) || !e.limits.length) return '';
    const n = (v) => Number(v).toLocaleString('en-US');
    const words = (l) => {
        const now = l.applies < 1 ? 'Applies: none are sent' : 'Applies: ' + n(l.applies) + ' a day';
        if (l.source === 'saved') return now + ' (saved on Settings).';
        if (l.source === 'ignored') return now + ' (the default: the saved "' + l.saved + '" does not count).';
        return now + ' (the default; nothing is saved).';
    };
    const chip = { saved: ['Saved', 'ok'], ignored: ['Default', 'warn'], unset: ['Default', 'muted'] };
    const rows = e.limits.map((l) => {
        const [word, tone] = chip[l.source] || chip.unset;
        const sent = l.key === 'email_daily_cap' && typeof e.sent_24h === 'number' ? ' ' + n(e.sent_24h) + ' sent in the last 24 hours.' : '';
        return '<li class="setup-row is-limit is-' + (l.source === 'ignored' ? 'not_working' : 'connected') + '" data-limit="' + esc(l.key) + '">'
            + '<div class="setup-row-main"><div class="setup-row-title"><strong>' + esc(l.title) + '</strong> <span class="setup-state is-' + tone + '">' + esc(word) + '</span></div>'
            + '<p class="setup-purpose">' + esc(l.what) + '</p>'
            + '<p class="setup-state-line is-' + tone + '">' + esc(words(l) + sent) + '</p>'
            + '<p class="setup-from"><code>' + esc(l.key) + '</code></p></div></li>';
    }).join('');
    const lead = e.per_person < 1 ? 'No notification emails are sent: a limit is below 1.'
        : 'For one person the lower limit wins: at most ' + n(e.per_person) + ' notification emails a day.';
    return '<section class="setup-group setup-limits" id="setup-email-limits" aria-labelledby="setup-limits-h">'
        + '<h3 id="setup-limits-h">Email limits <span class="setup-state is-muted">Read only</span></h3>'
        + '<p class="setup-limits-lead" role="note"><strong>' + esc(lead) + '</strong> The first two hold back only notification and digest emails; sign-in and password emails always go.</p>'
        + '<ol class="setup-rows">' + rows + '</ol>'
        + '<p class="setup-limits-change"><a class="btn btn-secondary btn-sm" href="/admin/settings">Change on Settings</a></p></section>';
}

function setupRowHtml(row) {
    const st = SETUP_STATE[row.state] || SETUP_STATE.optional;
    // A task is Done; a key or account is Connected; a plain setting (a switch, a cap, an id) is only Set: a switch
    // that is Off is not "connected" to anything.
    const step = row.after && row.state === 'needed';
    // A legal to-do marked done before proof was asked for (plan new 332) is not called plain Done.
    const noProof = row.kind === 'task' && row.done && row.done.proof_missing;
    // its provider note could not be read: not called Needed, since it may wait on the provider
    const unknown = !!(row.problem && row.problem.unknown);
    const stateLabel = unknown ? 'Not known' : step ? (row.after.why === 'first' ? 'Waits' : row.after.why === 'same_sign_in' ? 'Same sign-in' : row.after.why === 'same_account' ? 'Same account' : 'Same step') : noProof ? 'No proof' : row.state !== 'connected' ? st.label : row.kind === 'task' ? 'Done' : row.kind === 'prerequisite' ? 'Ready' : row.secret ? st.label : 'Set';
    const tone = unknown ? 'warn' : step ? 'muted' : noProof ? 'warn' : st.tone;
    // 12-05, the owner: "improve the formatting and wording". One line of purpose under the title, a short status, the
    // way to get it only while it is missing, and the long description and the ids folded under "More".
    // A to-do marked done is not unset, even a legal one counted Needed until its proof is added (plan new 332).
    const unset = row.kind === 'task' ? !row.done : row.state === 'needed' || row.state === 'optional';
    const host = (() => { try { return new URL(row.get_it_at).host.replace(/^www\./, ''); } catch { return ''; } })();
    const getIt = row.get_it_at
        ? '<a class="setup-get" href="' + esc(row.get_it_at) + '" target="_blank" rel="noopener noreferrer">' + (row.kind === 'task' ? 'Do it at ' : 'Get it at ') + esc(host || 'the site') + ' <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a>'
        : '';
    const how = row.get_it_how ? '<span class="setup-how">' + esc(row.get_it_how) + '</span>' : '';
    const purpose = row.unlocks || row.description || '';
    const about = row.unlocks && row.description && row.description !== row.unlocks ? row.description : '';
    const ids = row.kind === 'task' || row.kind === 'prerequisite' ? 'Kept by OpenVibe.Network'
        : esc(row.service_name) + ' <code>' + esc(row.namespace) + '</code> <code>' + esc(row.key) + '</code>';
    const line = setupStateLine(row);
    const more = (about || (!unset && (getIt || how)) || ids)
        ? '<details class="setup-more"><summary>More</summary>'
            + (about ? '<p class="setup-what">' + esc(about) + '</p>' : '')
            + (!unset && (getIt || how) ? '<p class="setup-where">' + getIt + how + '</p>' : '')
            + '<p class="setup-from">' + ids + '</p></details>'
        : '';
    return '<li class="setup-row is-' + esc(row.state) + (step ? ' is-step' : '') + '" data-setup-row data-id="' + esc(row.id) + '">'
        + '<div class="setup-row-main">'
        + '<div class="setup-row-title"><strong>' + esc(row.title) + '</strong> <span class="setup-state is-' + tone + '">' + esc(stateLabel) + '</span>'
        + (row.danger ? ' <span class="pai-chip-danger">Money</span>' : '') + '</div>'
        + (purpose ? '<p class="setup-purpose">' + esc(purpose) + '</p>' : '')
        + (line ? '<p class="setup-state-line is-' + tone + '">' + esc(line) + '</p>' : '')
        + (row.kept_at ? '<p class="setup-kept muted">As ' + esc(row.service_name) + ' said ' + esc(setupWhen(row.kept_at) || 'earlier') + '; it is not answering now.</p>' : '')
        + setupProofHtml(row)
        + (unset && (getIt || how) ? '<p class="setup-where">' + getIt + how + '</p>' : '')
        + more
        + '</div>'
        + '<div class="setup-row-actions" data-setup-actions></div>'
        + '<p class="setup-result" data-setup-result role="status" hidden></p>'
        + '</li>';
}

/** A done to-do's proof: a link (https only) or the note, every value escaped. */
function setupProofHtml(row) {
    const ev = row.kind === 'task' && row.done && row.done.evidence;
    if (!ev) return '';
    if (ev.link && /^https:\/\//.test(ev.link)) {
        const host = (() => { try { return new URL(ev.link).host.replace(/^www\./, ''); } catch { return 'the link'; } })();
        return '<p class="setup-proof">Proof: <a href="' + esc(ev.link) + '" target="_blank" rel="noopener noreferrer">' + esc(host) + ' <i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i></a></p>';
    }
    return ev.note ? '<p class="setup-proof">Proof: ' + esc(ev.note) + '</p>' : '';
}

/** Rows drawn into a list somewhere else (the guided setup's key steps, js/admin/guide.js); every value escaped. */
function setupRowsInto(list, rows) {
    list.innerHTML = rows.map(setupRowHtml).join('');
}

function setupRowOf(el) {
    const li = el.closest('[data-setup-row]');
    const row = li && SETUP.data ? SETUP.data.rows.find((r) => r.id === li.dataset.id) : null;
    return { li, row };
}

/** The icon each action wears (plan §Z.1.4: every action in the admin panel wears one). */
const SETUP_BUTTON_ICONS = { 'The provider has a problem': 'fa-triangle-exclamation', 'Change the note': 'fa-pen', 'It works again': 'fa-rotate', 'Save the note': 'fa-floppy-disk', 'Cancel': 'fa-xmark', 'Let my agent do it': 'fa-wand-magic-sparkles', 'Mark done': 'fa-check', 'Add proof': 'fa-check', 'Mark not done': 'fa-rotate', 'Test': 'fa-flask', 'Save': 'fa-floppy-disk', 'Remove': 'fa-trash' };

function setupButton(text, act, cls) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn ' + (cls || 'pai-quiet');
    b.dataset.act = act;
    const icon = SETUP_BUTTON_ICONS[text];
    b.innerHTML = (icon ? '<i class="fa-solid ' + icon + '"></i> ' : '') + text;
    return b;
}

/** The input and buttons of one row, as DOM nodes: a key's input is never part of an HTML string. */
function setupAttachControls(li) {
    const { row } = setupRowOf(li);
    const box = li.querySelector('[data-setup-actions]');
    if (!row || !box) return;
    box.textContent = '';
    if (row.kind === 'task') {
        // A legal to-do is done with its proof (plan new 332): the person who checked it says how they know.
        if (row.proof_needed && (!row.done || row.done.proof_missing)) {
            const form = document.createElement('form');
            form.className = 'setup-input';
            const label = document.createElement('label');
            const input = document.createElement('input');
            input.id = 'setup-proof-' + row.id.replace(/[^a-z0-9]/gi, '-');
            label.htmlFor = input.id;
            label.className = 'setup-input-label';
            label.textContent = 'Proof: a link or a note';
            input.type = 'text';
            input.maxLength = 500;
            input.required = true;
            input.autocomplete = 'off';
            input.placeholder = 'The confirmation link, or what shows it is done';
            const go = setupButton(row.done ? 'Add proof' : 'Mark done', 'proof', 'btn-primary');
            go.type = 'submit';
            form.append(label, input, go);
            form.addEventListener('submit', (ev) => { ev.preventDefault(); setupTask(li, row, go, true, input.value.trim()); });
            box.append(form);
            if (row.done) box.append(setupButton('Mark not done', 'undo'));
            setupProblemButtons(box, row);
            return;
        }
        box.append(row.done ? setupButton('Mark not done', 'undo') : setupButton('Mark done', 'done', 'btn-primary'));
        setupProblemButtons(box, row);
        return;
    }
    if (row.kind === 'prerequisite') {
        if (!row.basis) return;   // nothing to answer yet: it waits on the registrar row above
        const form = document.createElement('form');
        form.className = 'setup-access';
        for (const [k, label, words] of SETUP_ACCESS) {
            const l = document.createElement('label');
            const sel = document.createElement('select');
            sel.name = k;
            for (const [v, w] of Object.entries(words)) sel.append(new Option(w, v, false, (row.checks || {})[k] === v));
            l.append(label, sel);
            form.append(l);
        }
        const save = setupButton('Save', 'save', 'btn-primary');
        save.type = 'submit';
        form.append(save);
        form.addEventListener('submit', (ev) => { ev.preventDefault(); setupAccessSave(li, row, form, save); });
        box.append(form);
        // the registrar still deciding its yes is the provider's to answer (plan new 381): it can be noted like any row
        setupProblemButtons(box, row);
        return;
    }
    if (row.pinned) {
        const note = document.createElement('p');
        note.className = 'setup-pinned muted';
        note.textContent = 'Change it in the server\'s settings file.';
        box.append(note);
        if (row.testable && row.set) box.append(setupButton('Test', 'test'));
        return;
    }
    const form = document.createElement('form');
    form.className = 'setup-input';
    form.dataset.setupForm = '1';
    const label = document.createElement('label');
    const inputId = 'setup-in-' + row.id.replace(/[^a-z0-9]/gi, '-');
    label.htmlFor = inputId;
    label.className = 'setup-input-label';
    const input = document.createElement('input');
    input.id = inputId;
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (row.secret) {
        input.type = 'password';
        label.textContent = row.set ? 'Replace' : 'Paste it here';
        input.placeholder = row.set ? 'A new value replaces the old one' : 'Locked once saved, never shown again';
    } else if (row.type === 'boolean') {
        input.type = 'checkbox';
        input.checked = row.value === true;
        label.textContent = 'On';
    } else if (row.unit === 'nano_usd') {
        input.type = 'text';
        input.inputMode = 'decimal';
        label.textContent = 'Amount in dollars';
        input.value = row.value != null ? paiUsd(row.value) : '';
        input.placeholder = '0.00';
    } else if (row.type === 'integer' || row.type === 'number') {
        input.type = 'number';
        input.step = row.type === 'integer' ? '1' : 'any';
        label.textContent = 'Value' + (row.unit ? ' (' + ({ ms: 'milliseconds', seconds: 'seconds', bps: 'bits per second' }[row.unit] || row.unit) + ')' : '');
        input.value = row.value != null ? String(row.value) : '';
    } else {
        input.type = 'text';
        label.textContent = row.set ? 'Change it' : 'Enter it here';
        input.value = row.value != null ? String(row.value) : '';
        if (row.example != null) input.placeholder = String(row.example);
    }
    input.dataset.setupInput = '1';
    const save = setupButton(row.set ? 'Save' : 'Save', 'save', 'btn-primary');
    save.type = 'submit';
    form.append(label, input, save);
    form.addEventListener('submit', (ev) => { ev.preventDefault(); setupSave(li, row, input, save); });
    box.append(form);
    const more = document.createElement('div');
    more.className = 'setup-more-actions';
    if (row.testable && row.set) more.append(setupButton('Test', 'test'));
    if (row.set) more.append(setupButton('Remove', 'remove', 'pai-quiet pai-quiet-danger'));
    // Plan §AB.44: your own agent opens the provider's page on a desk, hands it to you to sign in, makes the key and
    // saves it here (a one-time grant for this row; the key never reaches the agent's words).
    if (setupAgentProvider(row)) more.append(setupButton('Let my agent do it', 'agent'));
    if (more.childNodes.length) box.append(more);
    setupProblemButtons(box, row);
}

/** A Needed, Not working or Provider row can carry the owner's dated note of a provider problem (plan new 381). */
function setupProblemButtons(box, row) {
    // A to-do marked done waits on the owner's proof, never on the provider (plan new 332): it takes no note.
    // Another app at the same console (same_sign_in) is its own app: its approval can wait on the provider alone, so it
    // keeps its own note (12-28 review). A key of one sign-up (same_setup) is noted on its sign-up's lead.
    const folded = row.after && row.state === 'needed' && row.after.why !== 'same_sign_in';
    if (!['needed', 'not_working', 'provider'].includes(row.state) || folded || (row.kind === 'task' && row.done)) return;
    // its note could not be read: neither "none noted" nor one to change or clear is known, so the page offers neither
    if (row.problem && row.problem.unknown) return;
    const p = document.createElement('div');
    p.className = 'setup-more-actions';
    if (row.problem) p.append(setupButton('It works again', 'problem-clear'), setupButton('Change the note', 'problem'));
    else p.append(setupButton('The provider has a problem', 'problem'));
    box.append(p);
}

/** The note's form, built as DOM nodes: what the problem is and a short note, never an account number. */
function setupProblemForm(li, row) {
    const box = li.querySelector('[data-setup-actions]');
    if (!box || box.querySelector('.setup-problem')) return;
    const kinds = (SETUP.data && SETUP.data.problem_kinds) || {};
    const form = document.createElement('form');
    form.className = 'setup-problem';
    const id = 'setup-pb-' + row.id.replace(/[^a-z0-9]/gi, '-');
    const l1 = document.createElement('label'); l1.htmlFor = id; l1.className = 'setup-input-label'; l1.textContent = 'What is wrong at the provider';
    const sel = document.createElement('select'); sel.id = id;
    for (const [k, words] of Object.entries(kinds)) { const o = document.createElement('option'); o.value = k; o.textContent = words; sel.append(o); }
    if (row.problem && kinds[row.problem.kind]) sel.value = row.problem.kind;
    const l2 = document.createElement('label'); l2.htmlFor = id + '-n'; l2.className = 'setup-input-label'; l2.textContent = 'Note (optional, no account numbers)';
    const note = document.createElement('input'); note.id = id + '-n'; note.type = 'text'; note.maxLength = 160; note.autocomplete = 'off';
    note.value = row.problem && row.problem.note ? row.problem.note : '';
    const save = setupButton('Save the note', 'problem-save', 'btn-primary'); save.type = 'submit';
    const cancel = setupButton('Cancel', 'problem-cancel');
    cancel.addEventListener('click', () => form.remove());
    const acts = document.createElement('div'); acts.className = 'setup-more-actions'; acts.append(save, cancel);
    form.append(l1, sel, l2, note, acts);
    form.addEventListener('submit', (ev) => { ev.preventDefault(); setupProblemSave(li, row, sel.value, note.value, save); });
    box.append(form);
    sel.focus();
}

async function setupProblemSave(li, row, kind, note, button) {
    button.disabled = true;
    try {
        await api('/api/admin/setup/problems', { method: 'POST', body: { id: row.id, kind, note: kind ? note : '' } });
        toast(row.title + (kind ? ': provider problem noted' : ': note cleared'), 'success');
        await loadSetup();
    } catch (err) {
        setupShowResult(li, err.message || 'The note was not saved.', 'bad');
        button.disabled = false;
    }
}

// The providers whose new keys OpenVibe.Actor can read from their page (Network server/admin/setup-grants.js).
const SETUP_AGENT_PROVIDERS = ['openai', 'anthropic', 'deepseek', 'openrouter', 'groq', 'gemini', 'kimi', 'xai', 'fireworks', 'resend', 'stripe'];
const SETUP_AGENT_ALIASES = { moonshot: 'kimi', 'google ai': 'gemini', claude: 'anthropic', grok: 'xai' };
/** The provider a key row is for, when the agent can make its key; else null. */
function setupAgentProvider(row) {
    if (!row || !row.secret || !row.get_it_at || row.pinned || row.kind === 'task') return null;
    const hay = (String(row.key || '') + ' ' + String(row.namespace || '') + ' ' + String(row.title || '')).toLowerCase();
    for (const p of SETUP_AGENT_PROVIDERS) if (hay.includes(p)) return p;
    for (const [a, p] of Object.entries(SETUP_AGENT_ALIASES)) if (hay.includes(a)) return p;
    return null;
}

async function setupAgent(li, row, button) {
    button.disabled = true;
    try {
        const out = await api('/api/admin/setup/grants', { method: 'POST', body: {
            service: row.service, namespace: row.namespace, keys: [row.key], provider: setupAgentProvider(row), label: row.title, get_it_at: row.get_it_at, start: true,
        } });
        setupAgentNotice(li, row, out.grant);
    } catch (err) {
        button.disabled = false;
        if (setupFresh(err)) return;
        setupShowResult(li, (err && err.message) || 'Your agent could not start. Paste the key yourself.', 'bad');
    }
}

/** The row while the agent works: what it does, where to watch it, Stop; it turns Connected when the key is saved. */
function setupAgentNotice(li, row, grant) {
    const box = li.querySelector('[data-setup-actions]');
    if (!box || !grant) return;
    const note = document.createElement('div');
    note.className = 'setup-agent';
    note.setAttribute('role', 'status');
    const text = document.createElement('p');
    text.textContent = 'Your agent is making the key. When the page asks you to sign in or confirm, it hands you its screen: take it, then give it back.';
    // Its screen opens beside the step (plan §AB.44); its own page stays one tap away for taking over.
    const watch = document.createElement('button');
    watch.type = 'button';
    watch.className = 'btn btn-primary btn-sm';
    watch.innerHTML = '<i class="fa-solid fa-eye"></i> Watch it work';
    watch.addEventListener('click', () => setupDeskOpen(row, grant));
    const stop = document.createElement('button');
    stop.type = 'button'; stop.className = 'btn btn-secondary btn-sm';
    stop.innerHTML = '<i class="fa-solid fa-xmark"></i> Stop';
    let timer = 0;
    const until = Date.now() + 30 * 60 * 1000;
    const end = (words, tone) => { clearInterval(timer); note.remove(); setupDeskClose(); setupShowResult(li, words, tone); };
    // Stop says what really happened (11-14 review): it used to say "Stopped" even when the request failed.
    stop.addEventListener('click', async () => {
        stop.disabled = true;
        const task = grant.task && grant.task.id ? '?task=' + encodeURIComponent(grant.task.id) : '';
        let out;
        try { out = await api('/api/admin/setup/grants/' + encodeURIComponent(grant.ref) + task, { method: 'DELETE' }); } catch (err) {
            stop.disabled = false;
            setupShowResult(li, 'It could not be stopped' + (err && err.message ? ': ' + err.message : '') + '. Try again.', 'bad');
            return;
        }
        // 11-15: "saved" only once the key is written, and "stopped" only once Actor says the task ended.
        const taskWords = !task ? '' : out && out.task_state === 'stopping' ? ' Its task is stopping: it finishes the step it is on.'
            : out && out.task_stopped === false ? ' Its task did not stop from here: open it and stop it there.' : ' Its task is stopped.';
        if (out && (out.state === 'spent' || out.state === 'saving')) {
            end((out.state === 'spent' ? 'Your agent had already saved the key. It stays in Setup: remove it there if you do not want it.'
                : 'Your agent is saving the key right now. Look at Setup in a moment: remove it there if you do not want it.') + taskWords, 'muted');
            const mine = ++SETUP.seq;
            try { if (setupTake(mine, await api(SETUP_URL))) setupRender(document.getElementById('setup-content')); } catch { /* the next load shows it */ }
            return;
        }
        if (out && out.state === 'save_failed') {
            end('Your agent tried to save the key and the save failed, so nothing new is in Setup.' + taskWords, 'muted');
            return;
        }
        end('Stopped: your agent can no longer save this key.' + taskWords, 'muted');
    });
    const actions = document.createElement('p');
    actions.className = 'setup-agent-actions';
    actions.append(watch, stop);
    note.append(text, actions);
    box.prepend(note);
    // Saved only on the grant's own receipt (plan 332): a row that was set already (a key being replaced) is set before
    // the agent saves anything, so the row's state alone would say "saved" too early.
    timer = setInterval(async () => {
        if (!li.isConnected || Date.now() > until) { clearInterval(timer); return; }
        try {
            const receipt = await api('/api/admin/setup/grants/' + encodeURIComponent(grant.ref));
            const state = receipt && receipt.state;
            if (state !== 'spent') {
                const out = setupAgentOutcome(state, null);
                if (out) end(out.text, out.tone);
                return;
            }
            const mine = ++SETUP.seq;
            const data = await api(SETUP_URL);
            const now = (data.rows || []).find((r) => r.id === row.id);
            const out = setupAgentOutcome(state, now);
            if (!out) return;
            const take = setupTake(mine, data);
            end(out.text, out.tone);
            if (take) setupRender(document.getElementById('setup-content'));
        } catch { /* try again */ }
    }, 10000);
}

/**
 * What the agent's grant receipt means for its row (plan 332): null while it may still save; "saved" only once the grant
 * is spent and the row is set; Connected only when a test of the value set now passed, else the row asks for a test.
 */
function setupAgentOutcome(state, row) {
    if (state === 'save_failed') return { text: 'Your agent tried to save the key and the save failed, so nothing new is in Setup.', tone: 'bad' };
    if (state === 'revoked' || state === 'expired') return { text: 'Your agent did not save the key before its permission ended. Paste it yourself, or ask your agent again.', tone: 'muted' };
    if (state !== 'spent' || !row || !row.set) return null;
    if (row.state === 'connected') return { text: 'Saved by your agent, and its test passed.', tone: 'ok' };
    if (row.state === 'not_working') return { text: 'Saved by your agent, but its test failed: see the row.', tone: 'bad' };
    return { text: 'Saved by your agent. It is not tested yet: press Test to check it works.', tone: 'muted' };
}

function setupFresh(err) {
    if (!(err && err.status === 403 && err.body && err.body.code === 'config.fresh_required')) return false;
    setupQueueShow(true);
    return true;
}

/** The "waiting for you" bar: what waits, and one button that confirms and saves them all. */
function setupQueueShow(scroll) {
    const el = document.getElementById('setup-fresh');
    if (!el) return;
    const n = SETUP_QUEUE.size;
    el.replaceChildren();
    const icon = document.createElement('i');
    icon.className = 'fa-solid fa-lock';
    icon.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'btn btn-primary';
    const goIcon = document.createElement('i');
    goIcon.className = 'fa-solid fa-user-check';
    goIcon.setAttribute('aria-hidden', 'true');
    const goWords = document.createElement('span');
    if (n) {
        const names = [...SETUP_QUEUE.values()].map((q) => q.row.title);
        text.textContent = (n === 1 ? '1 change is ready: ' : n + ' changes are ready: ') + names.join(', ') + '. Confirm it\'s you to save ' + (n === 1 ? 'it.' : 'them all.');
        goWords.textContent = n === 1 ? 'Confirm and save' : 'Confirm and save all ' + n;
    } else {
        text.textContent = 'Confirm it\'s you to change keys and money settings.';
        goWords.textContent = 'Confirm it\'s you';
    }
    go.append(goIcon, ' ', goWords);
    go.addEventListener('click', setupConfirmAll);
    el.append(icon, ' ', text, ' ', go);
    el.hidden = !(n || scroll);
    if (scroll) el.scrollIntoView({ block: 'nearest' });
}

/** Sign in again in a small window (this page and what waits in it stay), then save everything that waits. */
function setupConfirmAll() {
    const w = window.open(SETUP_CONFIRM_URL, 'ov-confirm', 'popup,width=480,height=680');
    if (!w) { location.href = SETUP_SIGN_IN; return; } // no windows allowed: the plain way (what waits is dropped)
    const done = async () => {
        window.removeEventListener('message', onMsg);
        clearInterval(shut);
        try { token = localStorage.getItem('ov_token') || token; } catch { /* keep the old one */ }
        await setupSaveQueued();
    };
    const onMsg = (ev) => { if (ev.origin === location.origin && ev.data && ev.data.type === 'ov-reauth-done') done(); };
    window.addEventListener('message', onMsg);
    // closed without signing in: nothing is saved, and the queue stays for the next try
    const shut = setInterval(() => { if (w.closed) { clearInterval(shut); window.removeEventListener('message', onMsg); } }, 800);
}

/** What a row was when a change to it was prepared: a change made for another state of the row is not approved. */
function setupSeen(row) {
    return JSON.stringify([row.state, !!row.set, row.hint || null, row.set_at || null, row.value === undefined ? null : row.value, row.version || null]);
}

/**
 * A prepared change is the owner's yes to that change, as the row was then, for a while (plan new 381: "an old prepared
 * console step must not be treated as permission to retry"). Setup is read again right before the pass: a change whose
 * row has changed since, gone, or that waited over 30 minutes is dropped, never saved; a row whose service did not
 * answer cannot be checked and stays waiting. If Setup cannot be read, nothing is saved.
 */
const SETUP_QUEUE_MAX_MS = 30 * 60 * 1000;
let setupSaving = false;
async function setupSaveQueued() {
    if (setupSaving) return;   // a second "signed in" message while a pass runs: one pass only
    setupSaving = true;
    try { await setupSaveQueuedOnce(); } finally { setupSaving = false; }
}

/** Only the row's own value (not its state, which a write to another row of its group can change). */
function setupValueSeen(row) {
    return JSON.stringify([!!row.set, row.hint || null, row.set_at || null, row.value === undefined ? null : row.value, row.version || null]);
}

async function setupReadAgain() {
    try {
        const now = await api('/api/admin/setup');
        return now && Array.isArray(now.rows) ? now : null;
    } catch { return null; }
}

async function setupSaveQueuedOnce() {
    // What the owner confirmed is what waited when they confirmed: a change prepared while Setup is read again is not part
    // of this yes (12-28 review: confirming A also wrote B, which joined the queue during the read). It waits for the next.
    const confirmed = [...SETUP_QUEUE.entries()];
    let now = await setupReadAgain();
    if (!now) {
        toast('Setup could not be read again, so nothing was saved. Confirm again in a moment.', 'error');
        setupQueueShow(false);
        return;
    }
    const downIn = (data) => new Set((data.services || []).filter((s) => !s.answered).map((s) => s.service));
    // A row its service gave last time (kept_at, main's ?kept=1 rule) is an old answer, not the row now: it cannot be checked.
    const cannotCheck = (row, q, data) => (row ? !!row.kept_at : downIn(data).has(q.row.service));
    const current = new Map(now.rows.map((r) => [r.id, r]));
    const saved = [], failed = [], waiting = [], stale = [], unchecked = [], unread = [];
    // a dropped entry is deleted only while it is still the one checked: a newer one the owner made meanwhile stands
    const drop = (id, q) => { if (SETUP_QUEUE.get(id) === q) SETUP_QUEUE.delete(id); };
    // its age by the wall clock, which a sleeping laptop keeps; a clock set back makes it unknown, and so too old
    const fresh = (q) => { const age = Date.now() - q.at; return age >= 0 && age <= SETUP_QUEUE_MAX_MS; };
    const items = [];
    for (const [id, q] of confirmed) {
        if (SETUP_QUEUE.get(id) !== q) continue;   // saved or prepared again during the read: no longer this change
        const row = current.get(id);
        if (cannotCheck(row, q, now)) { unchecked.push(q.row.title); continue; }
        if (!row || setupSeen(row) !== q.seen || !fresh(q)) { drop(id, q); stale.push(q.row.title); continue; }
        items.push([id, q, setupValueSeen(row)]);
    }
    // Each write is checked right before it is sent (12-22: "check again right before each write"): after a write,
    // Setup is read again, and a row whose value changed since the check (the agent or another tab saved it during
    // this pass) is dropped. A change the owner saved or prepared again meanwhile is no longer this one, and is skipped.
    let wrote = false;
    for (const [id, q, value] of items) {
        if (SETUP_QUEUE.get(id) !== q) continue;
        if (wrote) {
            const again = await setupReadAgain();
            if (SETUP_QUEUE.get(id) !== q) continue;
            if (!again) { unread.push(q.row.title); continue; }
            const row = again.rows.find((r) => r.id === id);
            if (cannotCheck(row, q, again)) { unchecked.push(q.row.title); continue; }
            if (!row || setupValueSeen(row) !== value || !fresh(q)) { drop(id, q); stale.push(q.row.title); continue; }
        }
        wrote = true;
        try {
            if (q.secret !== undefined) await api(setupConfigPath(q.row) + '/secrets/' + encodeURIComponent(q.row.key), { method: 'PUT', body: { value: q.secret, reason: 'Entered on Setup (confirmed in one pass)' } });
            else await api(setupConfigPath(q.row), { method: 'POST', body: q.body });
            drop(id, q);
            saved.push(q.row.title);
        } catch (err) {
            // this one was refused as not fresh: it stays waiting for the next confirmation, and the rest still go
            // (2026-12-06: one refused row first in the queue stopped the whole pass, and nothing said so)
            if (err && err.body && err.body.code === 'config.fresh_required') { waiting.push(q.row.title); continue; }
            drop(id, q);
            failed.push(q.row.title + ' (' + (err.message || 'not saved') + ')');
        }
    }
    if (saved.length) toast((saved.length === 1 ? saved[0] + ' saved' : saved.length + ' saved') + (failed.length ? '' : ''), 'success');
    if (failed.length) toast('Not saved: ' + failed.join('; '), 'error');
    if (stale.length) toast('Not saved, because it changed or waited too long since you entered it: ' + stale.join(', ') + '. Enter it again.', 'error');
    if (waiting.length) toast('Still waiting for you to confirm: ' + waiting.join(', '), 'error');
    if (unchecked.length) toast('Not saved yet, because its service did not answer: ' + unchecked.join(', ') + '. It still waits.', 'error');
    if (unread.length) toast('Not saved yet, because Setup could not be read again: ' + unread.join(', ') + '. It still waits.', 'error');
    await loadSetup();
    if (waiting.length || unchecked.length || unread.length || SETUP_QUEUE.size) setupQueueShow(false);
}

function setupShowResult(li, text, tone) {
    const p = li.querySelector('[data-setup-result]');
    if (!p) return;
    p.textContent = text;
    p.className = 'setup-result is-' + tone;
    p.hidden = false;
}

const setupConfigPath = (row) => '/api/admin/ai/config/' + encodeURIComponent(row.service) + '/' + encodeURIComponent(row.namespace);

async function setupSave(li, row, input, button) {
    const isSecret = input.type === 'password';
    let body;
    if (isSecret) {
        if (!input.value) { input.focus(); return; }
    } else if (input.type === 'checkbox') {
        body = { values: { [row.key]: input.checked }, merge: true, reason: 'Set on Setup' };
    } else if (row.unit === 'nano_usd') {
        const parsed = paiParseUsd(input.value);
        if (parsed.error) return setupShowResult(li, parsed.error, 'bad');
        body = { values: { [row.key]: parsed.nano }, merge: true, reason: 'Set on Setup' };
    } else if (input.type === 'number') {
        const n = Number(input.value);
        if (input.value === '' || !Number.isFinite(n) || (row.type === 'integer' && !Number.isInteger(n))) return setupShowResult(li, row.type === 'integer' ? 'Enter a whole number.' : 'Enter a number.', 'bad');
        body = { values: { [row.key]: n }, merge: true, reason: 'Set on Setup' };
    } else {
        if (!input.value.trim()) { input.focus(); return; }
        body = { values: { [row.key]: input.value.trim() }, merge: true, reason: 'Set on Setup' };
    }
    if (row.danger) {
        const ok = await paiConfirm('Save ' + row.title + '?', [(row.unlocks || row.description || 'This takes effect at once.'), 'It takes effect at once. To undo it, change it back here or roll back its version on the AI tab.']);
        if (!ok) { if (isSecret) input.value = ''; return; }
    }
    // The owner saves this row again: what waited for it is no longer the owner's yes, and is never sent after this one.
    if (SETUP_QUEUE.delete(row.id)) setupQueueShow(false);
    button.disabled = true;
    const was = button.textContent;
    button.textContent = 'Saving…';
    const value = isSecret ? input.value : undefined;
    try {
        if (isSecret) {
            input.value = '';
            await api(setupConfigPath(row) + '/secrets/' + encodeURIComponent(row.key), { method: 'PUT', body: { value, reason: 'Entered on Setup' } });
        } else {
            await api(setupConfigPath(row), { method: 'POST', body });
        }
        SETUP_QUEUE.delete(row.id);
        toast(row.title + ' saved', 'success');
        await loadSetup();
    } catch (err) {
        if (setupFresh(err)) {
            // ready, waiting for the owner's one confirmation (memory only)
            SETUP_QUEUE.set(row.id, { row, ...(isSecret ? { secret: value } : { body }), at: Date.now(), seen: setupSeen(row) });
            setupQueueShow(true);
            setupShowResult(li, 'Ready. It saves when you confirm it\'s you (the bar at the top).', 'muted');
        } else setupShowResult(li, err.message || 'It was not saved.', 'bad');
        button.disabled = false;
        button.textContent = was;
    } finally {
        // A key must not stay in the page, whatever happened.
        if (isSecret) input.value = '';
    }
}

async function setupClick(ev) {
    const button = ev.target.closest('button[data-act]');
    if (!button || button.type === 'submit') return;
    if (button.dataset.act === 'signin-check') return setupSigninCheck(button);
    if (button.dataset.act === 'retry') return setupRetry(button, button.dataset.service);
    const { li, row } = setupRowOf(button);
    if (!row) return;
    const act = button.dataset.act;
    if (act === 'test') return setupTest(li, row, button);
    if (act === 'remove') return setupRemove(li, row, button);
    if (act === 'done' || act === 'undo') return setupTask(li, row, button, act === 'done');
    if (act === 'agent') return setupAgent(li, row, button);
    if (act === 'problem') return setupProblemForm(li, row);
    if (act === 'problem-clear') return setupProblemSave(li, row, null, '', button);
}

async function setupTest(li, row, button) {
    button.disabled = true;
    button.textContent = 'Testing…';
    setupShowResult(li, 'Asking ' + row.service_name + ' to try it…', 'muted');
    try {
        const r = await api(setupConfigPath(row) + '/test/' + encodeURIComponent(row.key), { method: 'POST', body: {} });
        // The answer is shown against the checklist read after it (plan 332): success only when the row now holds this
        // very test as the result for the value set now, never for a key replaced meanwhile or a result a newer test retired.
        setupShowResult(li, 'Checking the result…', 'muted');
        if (document.getElementById('setup-content')) await loadSetup();
        else { const mine = ++SETUP.seq; try { setupTake(mine, await api(SETUP_URL)); } catch { /* the verdict says it could not be checked */ } }
        const now = SETUP.data && (SETUP.data.rows || []).find((x) => x.id === row.id);
        const verdict = setupTestVerdict(r, now);
        const again = document.querySelector('[data-setup-row][data-id="' + CSS.escape(row.id) + '"]') || li;
        setupShowResult(again, verdict.text, verdict.tone);
        if (again === li) { button.disabled = false; button.textContent = 'Test'; }
    } catch (err) {
        const msg = err && err.body && err.body.code === 'config.test_not_available'
            ? row.service_name + ' cannot test this yet.'
            : (err.message || 'The test did not run.');
        setupShowResult(li, msg, 'bad');
        button.disabled = false;
        button.textContent = 'Test';
    }
}

/**
 * The line a Test leaves on its row (plan 332), from the test's answer and the row as read after it. It works only when
 * the test ran against the value set now (current) and the row's latest result is this test, passed.
 */
function setupTestVerdict(r, now) {
    const msg = r && r.message ? r.message : '';
    if (!r || r.current !== true) return { text: 'The key changed while it was being tested, so this answer is not about the key saved now. Press Test again.', tone: 'muted' };
    if (r.outcome === 'unverified') return { text: 'The test could not tell whether it works: ' + msg + ' Press Test again.', tone: 'muted' };
    const mine = !!(now && now.last_test && now.last_test.at === r.tested_at);
    if (!mine) return { text: 'Setup does not show this test as the key\'s latest result. Press Test again to be sure.', tone: 'muted' };
    if (r.outcome === 'failed' && now.state === 'not_working') return { text: 'It did not work: ' + msg, tone: 'bad' };
    if (r.outcome === 'passed' && r.passed === true && now.state === 'connected' && now.last_test.passed === true) return { text: 'It works: ' + msg, tone: 'ok' };
    return { text: 'Setup does not show this test as the key\'s latest result. Press Test again to be sure.', tone: 'muted' };
}

async function setupRemove(li, row, button) {
    const stops = row.required_for ? row.required_for + ' stops working until a new value is entered.' : 'Nothing waits on it; it can be entered again at any time.';
    const ok = await paiConfirm('Remove ' + row.title + '?', [stops, row.secret ? 'The key is deleted from ' + row.service_name + '. It cannot be shown again, so keep a copy where you got it.' : 'Its earlier value stays in the history, where it can be rolled back.']);
    if (!ok) return;
    button.disabled = true;
    try {
        if (row.secret) await api(setupConfigPath(row) + '/secrets/' + encodeURIComponent(row.key), { method: 'DELETE', body: { reason: 'Removed on Setup' } });
        else await api(setupConfigPath(row), { method: 'POST', body: { values: {}, unset: [row.key], merge: true, reason: 'Removed on Setup' } });
        toast(row.title + ' removed', 'success');
        await loadSetup();
    } catch (err) {
        if (!setupFresh(err)) setupShowResult(li, err.message || 'It was not removed.', 'bad');
        button.disabled = false;
    }
}

async function setupTask(li, row, button, done, evidence) {
    if (done && row.proof_needed && !evidence) { setupShowResult(li, 'Add the proof first: a link or a short note.', 'bad'); return; }
    button.disabled = true;
    try {
        await api('/api/admin/setup/tasks/' + encodeURIComponent(row.key), { method: 'POST', body: evidence ? { done, evidence } : { done } });
        toast(done ? row.title + ': done' : row.title + ': not done', 'success');
        await loadSetup();
    } catch (err) {
        setupShowResult(li, err.message || 'It was not saved.', 'bad');
        button.disabled = false;
    }
}


// ── The agent's screen beside the step (plan §AB.44) ──
// A panel at the side (a sheet from the bottom on a phone) with the desk's latest picture, what the agent is doing and
// what it needs from you, read every two seconds through Network (GET /api/admin/setup/grants/agent/:task, /still).
// Taking over (signing in, a code, a payment) happens on the agent's own page, which can drive its desk.
let setupDesk = null;
function setupDeskClose() {
    if (!setupDesk) return;
    clearTimeout(setupDesk.timer);
    if (setupDesk.url) URL.revokeObjectURL(setupDesk.url);
    setupDesk.box.remove();
    if (setupDesk.from && setupDesk.from.isConnected) setupDesk.from.focus();
    setupDesk = null;
}
function setupDeskOpen(row, grant) {
    const task = grant && grant.task && grant.task.id;
    if (!task) return;
    if (setupDesk && setupDesk.task === task) { setupDesk.box.querySelector('button').focus(); return; }
    setupDeskClose();
    const box = document.createElement('aside');
    box.className = 'setup-desk';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-label', 'Your agent at work on ' + (row.title || 'this step'));
    const head = document.createElement('header');
    const title = document.createElement('b');
    title.textContent = 'Your agent · ' + (row.title || 'Setup');
    const close = document.createElement('button');
    close.type = 'button'; close.className = 'setup-desk-close'; close.setAttribute('aria-label', 'Close'); close.textContent = '×';
    close.addEventListener('click', setupDeskClose);
    head.append(title, close);
    const screen = document.createElement('div');
    screen.className = 'setup-desk-screen';
    const img = document.createElement('img');
    img.alt = 'Your agent\'s screen';
    img.hidden = true;
    const wait = document.createElement('p');
    wait.textContent = 'Its screen shows here when it opens one.';
    screen.append(img, wait);
    const state = document.createElement('p');
    state.className = 'setup-desk-state';
    state.setAttribute('aria-live', 'polite');
    state.textContent = 'Starting…';
    const needs = document.createElement('p');
    needs.className = 'setup-desk-needs';
    needs.hidden = true;
    const actions = document.createElement('p');
    actions.className = 'setup-desk-actions';
    const page = document.createElement('a');
    page.className = 'btn btn-secondary btn-sm';
    page.href = grant.task.url || '#'; page.target = '_blank'; page.rel = 'noopener';
    page.textContent = 'Take over on its page';
    actions.append(page);
    box.append(head, screen, state, needs, actions);
    document.body.append(box);
    setupDesk = { box, task, timer: 0, url: '', from: document.activeElement };
    close.focus();
    box.addEventListener('keydown', (e) => { if (e.key === 'Escape') setupDeskClose(); });
    const WORDS = { queued: 'Waiting for a desk…', running: 'Working…', waiting: 'Waiting for you', succeeded: 'Done', failed: 'It stopped', cancelled: 'Stopped' };
    const tick = async () => {
        if (!setupDesk || setupDesk.task !== task) return;
        let view = null;
        try { view = (await api('/api/admin/setup/grants/agent/' + encodeURIComponent(task))).agent; } catch { view = null; }
        if (!setupDesk || setupDesk.task !== task) return;
        if (view) {
            state.textContent = view.error ? 'It stopped: ' + view.error : view.needs_you ? WORDS.waiting : (WORDS[view.state] || view.state || 'Working…');
            needs.hidden = !view.needs_you;
            needs.textContent = view.needs_you ? 'It needs you: ' + view.needs_you.what : '';
            box.classList.toggle('needs-you', Boolean(view.needs_you));
            // When it waits for you, taking over is the one thing to do.
            page.className = 'btn btn-sm ' + (view.needs_you ? 'btn-primary' : 'btn-secondary');
            if (view.desk) {
                try {
                    const res = await fetch(API + '/api/admin/setup/grants/agent/' + encodeURIComponent(task) + '/still', { headers: token ? { Authorization: 'Bearer ' + token } : {}, credentials: 'include' });
                    if (res.ok && setupDesk && setupDesk.task === task) {
                        const url = URL.createObjectURL(await res.blob());
                        if (setupDesk.url) URL.revokeObjectURL(setupDesk.url);
                        setupDesk.url = url; img.src = url; img.hidden = false; wait.hidden = true;
                    }
                } catch { /* the next tick tries again */ }
            }
            if (view.ended) return;
        }
        if (setupDesk && setupDesk.task === task) setupDesk.timer = setTimeout(tick, 2000);
    };
    tick();
}
