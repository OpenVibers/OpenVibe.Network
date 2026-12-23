'use strict';
// The account hub loads its Security cards two at a time, not all at once (plan new 32). Five reads started together
// with the rest of the page, and a phone and a desktop behind one address went over the request limit.
//   1. loadUser starts the Security cards through loadSecurityCards, not one by one.
//   2. At most SECURITY_READS_AT_ONCE (2) Security reads are open at any moment, and every card still loads.
//   3. A card whose read fails, or a loader that throws, does not stop the cards after it.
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

function page(answer) {
    const core = read('public/js/my/core.js');
    const security = read('public/js/my/security.js');
    const consts = core.match(/^const SECURITY_READS_AT_ONCE = .*$/m);
    assert.ok(consts, 'the Security cards have a limit on reads at once');
    const src = [consts[0], fnSource(core, 'isRetryableLoadError'), fnSource(core, 'showLoadFailed'), fnSource(core, 'loadInTurn'),
        fnSource(security, 'loadSecurityCards'), fnSource(security, 'loadSessions'), fnSource(security, 'loadApps'),
        fnSource(security, 'loadBlocks'), read('public/js/my/mfa.js'), read('public/js/my/passkeys.js')].join('\n');
    const els = Object.fromEntries(['sessions-list', 'apps-list', 'blocks-list', 'mfa-settings', 'passkey-settings'].map((id) => [id, new Node('div')]));
    const log = { open: 0, most: 0, started: [], errors: [] };
    const ctx = {
        document: { getElementById: (id) => els[id] || null, createElement: (t) => new Node(t) },
        navigator: { onLine: true },
        window: { PublicKeyCredential: function PublicKeyCredential() {} },
        isAnonSession: () => false,
        apiFetch: async (p) => {
            log.started.push(p);
            log.open += 1; log.most = Math.max(log.most, log.open);
            try {
                await new Promise((r) => setTimeout(r, 5));
                return answer(p);
            } finally { log.open -= 1; }
        },
        console: { error: (e) => log.errors.push(e) },
        Date, Number, Math, Promise, setTimeout,
    };
    vm.createContext(ctx);
    vm.runInContext(src + '\nthis.go = loadSecurityCards; this.atOnce = SECURITY_READS_AT_ONCE;', ctx);
    return { ctx, els, log };
}

const EMPTY = {
    '/api/auth/mfa': { available: true, enabled: false, devices: [] },
    '/api/auth/passkeys': { available: true, keys: [] },
    '/api/auth/sessions': { sessions: [] },
    '/api/auth/apps': { apps: [] },
    '/api/v1/me/blocks': { blocks: [] },
};

async function main() {
    // 1. loadUser hands the Security cards to the queue instead of starting each one itself.
    const profile = read('public/js/my/profile.js');
    const loadUser = fnSource(profile, 'loadUser');
    assert.ok(loadUser.includes('loadSecurityCards();'), 'loadUser starts the Security cards through the queue');
    for (const fn of ['loadSessions', 'loadMfaSettings', 'loadPasskeySettings', 'loadApps', 'loadBlocks']) {
        assert.ok(!new RegExp(`\\b${fn}\\(\\)`).test(loadUser), `loadUser does not start ${fn} on its own`);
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

    console.log('security-cards-in-turn: ok');
}

main().catch((err) => { console.error(err); process.exit(1); });
