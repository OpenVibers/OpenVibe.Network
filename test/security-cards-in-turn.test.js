'use strict';
// The account hub loads its Security cards two at a time, not all at once (plan new 32). Five reads started together
// with the rest of the page, and a phone and a desktop behind one address went over the request limit.
//   1. loadUser does not start the Security cards; the section starts them, once, through loadSecurityCards.
//   2. At most SECURITY_READS_AT_ONCE (2) Security reads are open at any moment, and every card still loads.
//   3. A card whose read fails, or a loader that throws, does not stop the cards after it.
//   4. Another tab switching accounts (or to anonymous mode) while the cards wait their turn: no card reads as the other
//      account under this one's header; each card that had not started says so and offers a reload.
//   node test/security-cards-in-turn.test.js (or npm test -- security-cards-in-turn)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

function fnSource(src, name) {
    const start = src.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(start >= 0, `${name} exists`);
    return src.slice(start, src.indexOf('\n}\n', start) + 3);
}

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this.listeners = {}; this._text = ''; this.style = {}; this.disabled = false; this.innerHTML = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    appendChild(k) { this.append(k); return k; }
    replaceChildren(...kids) { this.children = []; this.innerHTML = ''; this.append(...kids); }
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); }
    querySelector() { return new Node('div'); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
}

const A = { id: '11', token: 'tok-A' };
const B = { id: '22', token: 'tok-B' };

function page(answer, onRead) {
    const core = read('public/js/my/core.js');
    const security = read('public/js/my/security.js');
    const consts = core.match(/^const SECURITY_READS_AT_ONCE = .*$/m);
    assert.ok(consts, 'the Security cards have a limit on reads at once');
    const src = ['let myPageAccount = null;', consts[0], fnSource(core, 'getStoredAccounts'), fnSource(core, 'getActiveAccount'),
        fnSource(core, 'isAnonSession'), fnSource(core, '_getCookieToken'), fnSource(core, 'getAuthToken'), fnSource(core, 'isRetryableLoadError'), fnSource(core, 'showLoadFailed'), fnSource(core, 'loadInTurn'),
        fnSource(security, 'notifAccountToken'), fnSource(security, 'securityReadToken'), fnSource(security, 'showSecuritySwitched'), fnSource(security, 'loadSecurityCards'), fnSource(security, 'loadSessions'), fnSource(security, 'loadApps'),
        fnSource(security, 'loadBlocks'), read('public/js/my/mfa.js'), read('public/js/my/passkeys.js')].join('\n');
    const els = Object.fromEntries(['sessions-list', 'apps-list', 'blocks-list', 'mfa-settings', 'passkey-settings'].map((id) => [id, new Node('div')]));
    const log = { open: 0, most: 0, started: [], tokens: [], errors: [], reloads: 0 };
    const store = {
        ov_token: A.token, openvibe_active_account: A.id,
        openvibe_accounts: JSON.stringify([{ id: A.id, token: A.token }, { id: B.id, token: B.token }]),
    };
    const ctx = {
        document: { getElementById: (id) => els[id] || null, createElement: (t) => new Node(t), cookie: '' },
        navigator: { onLine: true },
        window: { PublicKeyCredential: function PublicKeyCredential() {} },
        location: { reload: () => { log.reloads += 1; } },
        localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: (k) => { delete store[k]; } },
        apiFetch: async (p, opts = {}) => {
            // The real apiFetch sends options.token, or else whichever account is active as the request leaves.
            log.tokens.push([p, opts.token !== undefined ? opts.token : ctx.getAuthToken()]);
            log.started.push(p);
            log.open += 1; log.most = Math.max(log.most, log.open);
            try {
                await new Promise((r) => setTimeout(r, 5));
                if (onRead) onRead(p, store);
                return answer(p);
            } finally { log.open -= 1; }
        },
        console: { error: (e) => log.errors.push(e) },
        Date, Number, Math, Promise, setTimeout,
    };
    vm.createContext(ctx);
    vm.runInContext(src + `\nmyPageAccount = { active: '${A.id}', token: '${A.token}', userId: '${A.id}' };`
        // Sign-in and security's three cards, then Apps with access's and Blocked people's lists (their own parts since
        // ask 152 §4), opened one after the other: every read still goes as the header's account, at most two at once.
        + '\nthis.go = async () => { await loadSecurityCards(); await loadApps(); await loadBlocks(); }; this.atOnce = SECURITY_READS_AT_ONCE; this.getAuthToken = getAuthToken;', ctx);
    return { ctx, els, log, store };
}

const EMPTY = {
    '/api/auth/mfa': { available: true, enabled: false, devices: [] },
    '/api/auth/passkeys': { available: true, keys: [] },
    '/api/auth/sessions': { sessions: [] },
    '/api/auth/apps': { apps: [] },
    '/api/v1/me/blocks': { blocks: [] },
};

async function main() {
    // 1. loadUser starts no Security card itself (the section does, test/security-section-on-open.test.js), and the
    //    section hands its cards to the queue instead of starting each one itself.
    const profile = read('public/js/my/profile.js');
    const loadUser = fnSource(profile, 'loadUser');
    for (const fn of ['loadSecurityCards', 'loadSessions', 'loadMfaSettings', 'loadPasskeySettings', 'loadApps', 'loadBlocks']) {
        assert.ok(!new RegExp(`\\b${fn}\\(\\)`).test(loadUser), `loadUser does not start ${fn} on its own`);
    }
    const section = fnSource(read('public/js/my/security.js'), 'loadSecuritySection');
    assert.ok(section.includes('loadSecurityCards()'), 'the Security section starts its cards through the queue');
    // Signed-in apps and Blocked people are their own parts (ask 152 §4): read when they open, not with Security's cards.
    assert.ok(!/loadApps|loadBlocks/.test(fnSource(read('public/js/my/security.js'), 'loadSecurityCards')), 'the section reads only its own three cards');
    const core = read('public/js/my/core.js');
    assert.ok(core.includes("allowed: ['loadApps', 'loadConsentApps'],") && core.includes("blocks: ['loadBlocks'],"), 'each list is read when its part opens');
    for (const fn of ['loadSessions', 'loadMfaSettings', 'loadPasskeySettings', 'loadApps', 'loadBlocks']) {
        assert.ok(!new RegExp(`\\b${fn}\\(\\)`).test(section), `the section does not start ${fn} outside the queue`);
    }

    // 2. Two at a time, in page order, and every card shows its real (empty) answer.
    let p = page((path) => EMPTY[path]);
    assert.strictEqual(p.ctx.atOnce, 2, 'two reads at a time');
    await p.ctx.go();
    assert.strictEqual(p.log.most, 2, `at most two Security reads open at once (saw ${p.log.most})`);
    assert.deepStrictEqual(p.log.started, Object.keys(EMPTY), 'every card read once, in page order');
    assert.match(p.els['sessions-list'].textContent, /No active sessions\./);
    assert.match(p.els['apps-list'].textContent, /No apps are signed in\./);
    assert.match(p.els['blocks-list'].textContent, /You have not blocked anyone\./);
    assert.strictEqual(p.els['mfa-settings'].hidden, false);
    assert.strictEqual(p.els['passkey-settings'].hidden, false);

    // 3. The first card's read is refused (429) and the second throws past its own catch: the rest still load.
    p = page((path) => {
        if (path === '/api/auth/mfa') throw Object.assign(new Error('Too many requests'), { status: 429 });
        if (path === '/api/auth/passkeys') return null;   // state.available on null throws, then shows a failure
        return EMPTY[path];
    });
    await p.ctx.go();
    assert.ok(p.log.most <= 2);
    assert.deepStrictEqual(p.log.started, Object.keys(EMPTY), 'a failed card does not stop the queue');
    assert.match(p.els['mfa-settings'].textContent, /Could not load your authenticator settings: too many requests/);
    assert.match(p.els['sessions-list'].textContent, /No active sessions\./);
    assert.match(p.els['blocks-list'].textContent, /You have not blocked anyone\./);

    // A loader that throws outright is logged, and the queue goes on.
    const order = [];
    const q = page(() => ({}));
    await q.ctx.loadInTurn([async () => { order.push('a'); throw new Error('boom'); }, async () => { order.push('b'); }, null], 1);
    assert.deepStrictEqual(order, ['a', 'b']);
    assert.strictEqual(q.log.errors.length, 1, 'the thrown error is logged');

    // 4. The first card answers, and meanwhile another tab switches this browser to account B. The cards still waiting
    //    must not read B's sessions, apps and blocks and show them (with Revoke and Unblock) under A's header.
    for (const [label, toOther] of [
        ['account B', (store) => { store.ov_token = B.token; store.openvibe_active_account = B.id; }],
        ['anonymous mode', (store) => { store.openvibe_active_account = 'anon'; }],
    ]) {
        let switched = false;
        p = page((path) => EMPTY[path], (path, store) => { if (!switched && path === '/api/auth/mfa') { switched = true; toOther(store); } });
        await p.ctx.go();
        for (const [path, token] of p.log.tokens) {
            assert.strictEqual(token, A.token, `after a switch to ${label}, ${path} was read as ${token}, not as the header's account`);
        }
        for (const id of ['sessions-list', 'apps-list', 'blocks-list']) {
            const text = p.els[id].textContent;
            assert.doesNotMatch(text, /No active sessions|No apps are signed in|You have not blocked anyone|Anonymous/, `${id} after a switch to ${label}: ${text}`);
            assert.match(text, /You switched accounts in another tab\. Reload this page/, `${id} says why it did not load (${label})`);
        }
        const again = p.els['blocks-list'].children[0].children.find((c) => c.tagName === 'BUTTON');
        assert.ok(again, 'the card offers a reload');
        again.listeners.click[0]();
        assert.strictEqual(p.log.reloads, 1, 'the button reloads the page');
    }

    // The same account with a renewed token (sliding sessions) is not another account: every card loads.
    p = page((path) => EMPTY[path], (path, store) => { if (path === '/api/auth/mfa') store.ov_token = 'tok-A-renewed'; });
    await p.ctx.go();
    assert.deepStrictEqual(p.log.started, Object.keys(EMPTY), 'a renewed token of the same account loads every card');
    assert.match(p.els['blocks-list'].textContent, /You have not blocked anyone\./);

    console.log('security-cards-in-turn: ok');
}

main().catch((err) => { console.error(err); process.exit(1); });
