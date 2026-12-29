'use strict';
// The owner's Setup service by service (setup-v2-plan.md:53; server/admin/setup.js, public/js/admin/setup.js): a slow
// service no longer holds the checklist, it is named with its own "Try again", and ?service= gives it alone its full
// time; a service that stops answering keeps the rows it gave last time, dated, until a change to it is saved; a late
// answer never replaces a newer one; an unreadable audit keeps nothing; only the owner may ask. In the page, a newer read
// wins over an older one that lands after it, and what the owner typed survives the page being drawn again.
//   node --import ./test/helpers/pg-preload.mjs test/setup-sections.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

// `node test/setup-sections.test.js` alone: run again with the migrated test database, as test/run.js does.
const preload = pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href;
if (!process.execArgv.some((a) => a.includes('pg-preload'))) {
    const r = spawnSync(process.execPath, ['--import', preload, __filename], { stdio: 'inherit' });
    process.exit(r.status === null ? 1 : r.status);
}

const express = require('express');
const { getDb } = require('../server/db/database');
const { createSetupRoutes } = require('../server/admin/setup');

const OWNER = { id: 7001, username: 'owner', role: 'admin', subject_id: 'usr_01JAAAAAAAAAAAAAAAAAAAAAAA' };
const ADMIN = { id: 7002, username: 'staff', role: 'admin', subject_id: 'usr_01JBBBBBBBBBBBBBBBBBBBBBBB' };
process.env.OWNER_SUBJECT = OWNER.subject_id;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quiet = { log() {}, info() {}, warn() {}, error() {} };

// ── A stub of each service's /internal/config: what it says, how long it takes, or that it is down ──
const said = { ai: { region: 'eu-1', delay: 0, down: false }, chat: { delay: 0, down: false } };
const calls = [];
const aiNamespace = (region) => ({
    service: 'ai', namespace: 'ai.gpus', revision: 2, pins: [],
    values: { region, vast_key: { redacted: true, fingerprint: 'f'.repeat(64) } },
    classification: { region: 'internal', vast_key: 'secret' },
    secret_markers: { vast_key: { hint: 'WXYZ', set_at: '2026-12-20T10:00:00Z' } },
    schema: { type: 'object', properties: {
        region: { type: 'string', title: 'GPU region', 'x-owner-input': { group: 'gpus', unlocks: 'Where GPUs are rented.' } },
        vast_key: { type: 'string', title: 'Vast.ai API key', 'x-owner-input': { group: 'gpus', unlocks: 'Rents GPUs on Vast.ai.' }, 'x-required-for': 'Renting GPUs' },
    } },
});
const chatNamespace = () => ({
    service: 'chat', namespace: 'chat.apps', revision: 1, pins: [], values: {}, classification: {},
    schema: { type: 'object', properties: {
        telegram_bot_token: { type: 'string', title: 'Telegram bot token', writeOnly: true, 'x-owner-input': { group: 'chat-apps', unlocks: 'Agents in Telegram.' }, 'x-required-for': 'Agents in Telegram' },
    } },
});
const caller = {
    async serviceNamespaces(req, service, { timeout }) {
        const s = said[service];
        calls.push({ service, timeout });
        const region = s.region;   // what it says is fixed when it is asked, not when it answers
        const down = s.down;
        if (s.delay) await sleep(s.delay);
        if (s.gone) return { answered: false, status: 404, code: 'not_found', detail: 'Not found' };
        if (down) return { answered: false, status: 502, code: 'config.service_unavailable', detail: 'did not answer' };
        return { answered: true, namespaces: [service === 'ai' ? aiNamespace(region) : chatNamespace()], warnings: [], vault: { sealed: true, kek: null } };
    },
};

function server(db) {
    const app = express();
    app.use((req, _res, next) => { req.user = req.get('x-who') === 'staff' ? ADMIN : OWNER; next(); });
    app.use('/setup', createSetupRoutes({ db, caller, services: ['ai', 'chat'], sectionWaitMs: 150, log: quiet }));
    return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}
async function get(srv, p, who) {
    const t = Date.now();
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, { headers: who ? { 'x-who': who } : {} });
    return { status: res.status, body: await res.json(), ms: Date.now() - t };
}
const aiRows = (b) => b.rows.filter((r) => r.service === 'ai');
const reachOf = (b, s) => b.services.find((x) => x.service === s);
const region = (b) => (aiRows(b).find((r) => r.key === 'region') || {}).value;

(async () => {
    const db = getDb();
    const srv = await server(db);
    try {
        // ── Only the owner, and only a service Setup knows ──
        let r = await get(srv, '/setup?service=ai', 'staff');
        assert.strictEqual(r.status, 403, 'a plain admin cannot try a service again');
        r = await get(srv, '/setup?service=media');
        assert.strictEqual(r.status, 404, 'a service Setup does not ask is refused');
        assert.strictEqual(calls.length, 0, 'neither reaches a service');

        // ── A slow service does not hold the page: the others answer, it is named with a "Try again" ──
        said.ai.delay = 600;
        r = await get(srv, '/setup?kept=1');
        assert.strictEqual(r.status, 200);
        assert.ok(r.ms < 500, `the checklist answers without waiting for the slow one (${r.ms} ms)`);
        assert.ok(r.body.rows.some((x) => x.service === 'chat'), 'the healthy section is there');
        assert.strictEqual(aiRows(r.body).length, 0, 'nothing kept yet for the slow one');
        const slow = reachOf(r.body, 'ai');
        assert.deepStrictEqual({ answered: slow.answered, slow: slow.slow, retry: slow.retry }, { answered: false, slow: true, retry: true });
        assert.match(slow.why, /did not answer within .* try it again/i, 'in plain words');
        assert.strictEqual(reachOf(r.body, 'chat').retry, undefined, 'a service that answered has no retry');

        // ── Its late answer is kept; when it is down next time, its rows stay, dated, values and markers as they were ──
        await sleep(650);
        said.ai.delay = 0; said.ai.down = true;
        r = await get(srv, '/setup?kept=1');
        const kept = aiRows(r.body);
        assert.strictEqual(kept.length, 2, 'its rows stay while it is down');
        assert.ok(kept.every((x) => typeof x.kept_at === 'string'), 'each says when it was read');
        assert.strictEqual(region(r.body), 'eu-1', 'a plain value stays editable as it was');
        const key = kept.find((x) => x.key === 'vast_key');
        assert.deepStrictEqual({ set: key.set, secret: key.secret, hint: key.hint, value: key.value }, { set: true, secret: true, hint: 'WXYZ', value: null }, 'a key stays redacted');
        assert.ok(!JSON.stringify(r.body).includes('f'.repeat(64)), 'no fingerprint in the answer');
        assert.strictEqual(reachOf(r.body, 'ai').kept_at, kept[0].kept_at);
        assert.strictEqual(reachOf(r.body, 'ai').retry, true, 'and it can be tried again');
        assert.strictEqual(r.body.counts.total, r.body.rows.length, 'the counts still add up');

        // ── Try again: that one service gets its full time, and its fresh rows replace the kept ones ──
        said.ai.down = false; said.ai.delay = 400; said.ai.region = 'eu-2';
        calls.length = 0;
        r = await get(srv, '/setup?kept=1&service=ai');
        assert.ok(r.ms >= 380, 'the retried service is waited for');
        assert.strictEqual(region(r.body), 'eu-2');
        assert.ok(aiRows(r.body).every((x) => x.kept_at === undefined), 'fresh rows are not marked kept');
        assert.strictEqual(reachOf(r.body, 'ai').answered, true);
        assert.deepStrictEqual(calls.find((c) => c.service === 'ai').timeout, 4000);

        // ── Late or twice: an older slow answer that lands after a newer one never replaces it ──
        said.ai.delay = 500; said.ai.region = 'eu-old';
        const older = get(srv, '/setup?kept=1');                // asks ai; gives up on it after 150 ms
        await sleep(50);
        said.ai.delay = 0; said.ai.region = 'eu-new';
        r = await get(srv, '/setup?kept=1&service=ai');         // asked later, answers first
        assert.strictEqual(region(r.body), 'eu-new');
        await older;
        await sleep(550);                                       // the older answer has landed by now
        said.ai.down = true;
        r = await get(srv, '/setup?kept=1');
        assert.strictEqual(region(r.body), 'eu-new', 'the late, older answer did not replace the newer one');
        // a service that answers it has no settings is not "down": nothing kept is shown, and no retry is offered
        said.ai.gone = true;
        r = await get(srv, '/setup?kept=1');
        assert.strictEqual(aiRows(r.body).length, 0, 'a 404 shows no kept rows');
        assert.strictEqual(reachOf(r.body, 'ai').retry, false);
        said.ai.gone = false;

        // ── Changed while it waited: a change saved to that service since drops what was kept; one to another does not ──
        const change = (service) => db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
            .run(OWNER.id, 'ai_config_change', JSON.stringify({ service, namespace: `${service}.x`, action: 'set', keys: ['k'] }));
        await change('chat');
        r = await get(srv, '/setup?kept=1');
        assert.strictEqual(aiRows(r.body).length, 2, 'a change to Chat leaves AI\'s kept rows');
        await change('ai');
        r = await get(srv, '/setup?kept=1');
        assert.strictEqual(aiRows(r.body).length, 0, 'a change to AI since it was read: its old rows are not shown');
        assert.strictEqual(reachOf(r.body, 'ai').kept_at, undefined);
        assert.strictEqual(reachOf(r.body, 'ai').retry, true, 'it can still be tried again');
    } finally {
        srv.close();
    }

    // ── An audit that cannot be read is not "nothing changed": nothing kept is shown ──
    let broken = false;
    // Where the audit log stands (the route's audit mark, SELECT MAX(id)) can be made unreadable on its own, beneath it.
    let markBroken = false;
    const marked = new Proxy(db, { get(t, k) {
        if (k === 'prepare') return (sql) => { if (markBroken && /MAX\(id\)/.test(sql)) throw new Error('audit down'); return t.prepare(sql); };
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
    } });
    const wrapped = new Proxy(marked, { get(t, k) {
        if (k === 'prepare') return (sql) => { if (broken && /ai_config_change/.test(sql)) throw new Error('audit down'); return t.prepare(sql); };
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
    } });
    const srv2 = await server(wrapped);
    try {
        said.ai = { region: 'eu-3', delay: 0, down: false };
        let r = await get(srv2, '/setup?kept=1');
        assert.strictEqual(region(r.body), 'eu-3');
        said.ai.down = true; broken = true;
        r = await get(srv2, '/setup?kept=1');
        assert.strictEqual(r.status, 200, 'the rest of Setup still answers');
        assert.strictEqual(aiRows(r.body).length, 0, 'an unreadable audit keeps nothing');
        broken = false;
        r = await get(srv2, '/setup?kept=1');
        assert.strictEqual(region(r.body), 'eu-3', 'and once it reads again, the kept rows come back');
        // Where the audit log stands cannot be read either: Setup still answers, and keeps nothing from this read
        // (the route's audit mark is the one that answers null, not one that throws).
        said.ai.down = false; said.ai.region = 'eu-4'; markBroken = true;
        r = await get(srv2, '/setup?kept=1');
        assert.strictEqual(r.status, 200, 'an unreadable audit mark does not stop Setup');
        assert.strictEqual(region(r.body), 'eu-4');
        markBroken = false; said.ai.down = true;
        r = await get(srv2, '/setup?kept=1');
        assert.strictEqual(region(r.body), 'eu-3', 'what was read without a mark is not kept');
    } finally {
        srv2.close();
    }

    // ── The page: a newer read wins, each down service has its own button, typed values survive a redraw ──
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', f), 'utf8');
    const answers = [];
    const toasts = [];
    const ctx = {
        esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
        timeAgo: () => '5m ago', currentUser: { is_owner: true }, console, CSS: { escape: (s) => s },
        document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => ({ innerHTML: '' }), activeElement: null },
        location: { hash: '' }, CustomEvent: class { constructor(t) { this.type = t; } },
        toast: (m, t) => toasts.push([m, t]),
        api: (url) => new Promise((resolve) => answers.push({ url, resolve })),
    };
    vm.createContext(ctx);
    vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
        + '\n;setupRender = function () { globalThis.__drawn.push(SETUP.data.tag); };'
        + '\n;globalThis.__drawn = []; globalThis.__s = { loadSetup, setupRetry, setupDownHtml, setupTyped, setupRestoreTyped, SETUP };', ctx);
    const S = ctx.__s;
    const load = S.loadSetup();
    const button = { disabled: false, textContent: 'Try again', isConnected: true };
    const retry = S.setupRetry(button, 'ai');
    assert.deepStrictEqual(answers.map((a) => a.url), ['/api/admin/setup?kept=1', '/api/admin/setup?kept=1&service=ai']);
    answers[1].resolve({ tag: 'retry', services: [{ service: 'ai', name: 'OpenVibe.AI', answered: true }] });
    await retry;
    answers[0].resolve({ tag: 'older', services: [] });
    await load;
    assert.deepStrictEqual([...ctx.__drawn], ['retry'], 'the older full read landing later is dropped');
    assert.strictEqual(S.SETUP.data.tag, 'retry');
    assert.deepStrictEqual(toasts.pop(), ['OpenVibe.AI answered', 'success']);

    const html = S.setupDownHtml([
        { service: 'ai', name: 'OpenVibe.AI', answered: false, retry: true, why: 'OpenVibe.AI did not answer <in time>.', kept_at: '2026-12-23T08:00:00Z' },
        { service: 'deals', name: 'OpenVibe.Deals', answered: false, retry: false, why: 'no settings' },
        { service: 'chat', name: 'OpenVibe.Chat', answered: true },
    ]);
    assert.strictEqual((html.match(/data-act="retry"/g) || []).length, 1, 'one button, for the service a retry can help');
    assert.match(html, /data-service="ai"/);
    assert.match(html, /&lt;in time&gt;/, 'escaped');
    assert.match(html, /rows below are from 5m ago/);
    assert.strictEqual(S.setupDownHtml([{ service: 'chat', answered: true }]), '', 'nothing when every service answered');

    // what was typed (a key too) moves from the old input node to the new one; an untouched field is left alone
    const input = (id, over) => ({ type: 'password', value: '', defaultValue: '', checked: false, defaultChecked: false, closest: () => ({ dataset: { id } }), focus() { this.focused = true; }, ...over });
    const before = [input('ai/ai.gpus/vast_key', { value: 'typed-not-saved' }), input('chat/chat.apps/telegram_bot_token')];
    ctx.document.activeElement = before[0];
    const typed = S.setupTyped({ querySelectorAll: () => before });
    assert.deepStrictEqual([...typed.keys()], ['ai/ai.gpus/vast_key'], 'only what was typed');
    const after = { 'ai/ai.gpus/vast_key': input('ai/ai.gpus/vast_key'), 'chat/chat.apps/telegram_bot_token': input('chat/chat.apps/telegram_bot_token') };
    S.setupRestoreTyped({ querySelector: (sel) => after[/data-id="([^"]+)"/.exec(sel)[1]] }, typed);
    assert.strictEqual(after['ai/ai.gpus/vast_key'].value, 'typed-not-saved');
    assert.strictEqual(after['ai/ai.gpus/vast_key'].focused, true, 'focus stays where it was');
    assert.strictEqual(after['chat/chat.apps/telegram_bot_token'].value, '');

    console.log('setup-sections: a slow service is named and tried again alone, kept rows stay dated and redacted, late answers lose, the page keeps what was typed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
