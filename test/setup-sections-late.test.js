'use strict';
// The readers of the owner's Setup when a service is slow or down (setup-v2-plan.md:53; server/admin/setup.js,
// public/js/admin/setup.js, guide.js, ai-setup.js):
//   - the AI setup's Machines step names a service that did not answer, never "no key is asked", and asks again;
//   - in the page, an answer is lost only to a newer one already drawn: two "Try again" at once both show, and a reload
//     after a save still draws when a later "Try again" fails;
//   - the rows a service gave last time come only to a reader that asks for them (?kept=1) and says they are old;
//   - a change saved through the owner settings proxy drops them even when its audit row could not be written.
//   node --import ./test/helpers/pg-preload.mjs test/setup-sections-late.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const preload = pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href;
if (!process.execArgv.some((a) => a.includes('pg-preload'))) {
    const r = spawnSync(process.execPath, ['--import', preload, __filename], { stdio: 'inherit' });
    process.exit(r.status === null ? 1 : r.status);
}

const express = require('express');
const { getDb } = require('../server/db/database');
const { createSetupRoutes } = require('../server/admin/setup');
const { createAiConfigProxy } = require('../server/admin/ai-config-proxy');

const OWNER = { id: 7101, username: 'owner', role: 'admin', subject_id: 'usr_01JCCCCCCCCCCCCCCCCCCCCCCC' };
process.env.OWNER_SUBJECT = OWNER.subject_id;
const quiet = { log() {}, info() {}, warn() {}, error() {} };
const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', f), 'utf8');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ── A service's /internal/config, as Setup's caller sees it: answering with one GPU key row, or down ──
const said = { ai: { down: false, region: 'eu-1' } };
const gpus = (region) => ({
    service: 'ai', namespace: 'ai.gpus', revision: 2, pins: [], values: { region }, classification: { region: 'internal' },
    schema: { type: 'object', properties: { region: { type: 'string', title: 'GPU region', 'x-owner-input': { group: 'gpus', unlocks: 'Where GPUs are rented.' } } } },
});
const caller = {
    async serviceNamespaces(_req, service) {
        if (said[service].down) return { answered: false, status: 502, code: 'config.service_unavailable', detail: 'did not answer' };
        return { answered: true, namespaces: [gpus(said[service].region)], warnings: [], vault: { sealed: true, kek: null } };
    },
};

function listen(app) { return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); }); }
async function call(srv, method, p, body) {
    const res = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, {
        method, headers: body ? { 'content-type': 'application/json' } : {}, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
}
const aiRows = (b) => b.rows.filter((r) => r.service === 'ai');

(async () => {
    // ── 1. The AI setup's Machines step: a slow service is named, not read as "no key is asked" ──
    {
        const els = { 'setup-main': { innerHTML: '' }, 'setup-steps': { innerHTML: '' }, 'setup-progress': { innerHTML: '' } };
        let setupAnswer = null;
        const asked = [];
        const ctx = {
            esc, toast() {}, console, window: {},
            api: async (u) => { asked.push(u); return u.startsWith('/api/admin/setup') ? setupAnswer : { values: { enabled: false, pools: {} } }; },
            document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] },
        };
        vm.createContext(ctx);
        vm.runInContext(read('ai-setup.js') + '\n;aiSetupState = { steps: [], summary: { total: 0, ready: 0 }, defaults: [] };'
            + '\n;globalThis.__s = { selectAiSetupStep, step: () => aiSetupStep };', ctx);
        const keysPart = () => /Keys for renting<\/h4>([\s\S]*?)<a /.exec(els['setup-main'].innerHTML)[1];
        const open = async () => {
            ctx.__s.selectAiSetupStep('machines');
            for (let i = 0; i < 10 && /Reading the machines/.test(els['setup-main'].innerHTML); i++) await new Promise(setImmediate);
        };
        setupAnswer = { ok: true, groups: [], rows: [], services: [
            { service: 'ai', name: 'OpenVibe.AI', answered: false, slow: true, retry: true, why: 'OpenVibe.AI did not answer within 1.5 seconds.' },
            { service: 'run', name: 'OpenVibe.Run', answered: true },
        ] };
        await open();
        assert.doesNotMatch(keysPart(), /No rental or GPU marketplace asks for a key/, 'a slow AI is not "no key is asked"');
        assert.match(keysPart(), /OpenVibe\.AI did not answer within 1\.5 seconds\. Its keys for renting are not listed until it answers\./);
        assert.ok(!asked.some((u) => u.includes('kept=1')), 'it does not ask for kept rows: it would show them as current');
        // opened again, it asks again (an incomplete read is not kept), and then shows what AI says
        setupAnswer = { ok: true, rows: [], services: [{ service: 'ai', name: 'OpenVibe.AI', answered: true }, { service: 'run', name: 'OpenVibe.Run', answered: true }],
            groups: [{ id: 'gpus', rows: [{ kind: 'key', namespace: 'ai.gpus', service: 'ai', service_name: 'OpenVibe.AI', title: 'Vast.ai API key', state: 'needed' }] }] };
        const before = asked.filter((u) => u.startsWith('/api/admin/setup')).length;
        await open();
        assert.strictEqual(asked.filter((u) => u.startsWith('/api/admin/setup')).length, before + 1, 'Setup is read again');
        assert.match(keysPart(), /Vast\.ai API key/);
        assert.doesNotMatch(keysPart(), /did not answer/);
        // a service that says it has no settings (404, no retry) is not "not answering": nothing to name
        setupAnswer = { ok: true, groups: [], rows: [], services: [{ service: 'run', name: 'OpenVibe.Run', answered: false, status: 404, retry: false, why: 'no settings' }, { service: 'ai', name: 'OpenVibe.AI', answered: true }] };
        vm.runInContext('aiSetupMachines = null;', ctx);
        await open();
        assert.match(keysPart(), /No rental or GPU marketplace asks for a key/);
    }

    // ── 1b. machines-late-incomplete: the step is opened again while a read that AI did not answer is still on its way;
    //        the newer, complete read lands first, the older one later, and the newer stays on screen ──
    {
        const els = { 'setup-main': { innerHTML: '' }, 'setup-steps': { innerHTML: '' }, 'setup-progress': { innerHTML: '' } };
        const pending = [];
        const ctx = {
            esc, toast() {}, console, window: {},
            api: (u) => u.startsWith('/api/admin/setup')
                ? new Promise((resolve) => pending.push(resolve))
                : Promise.resolve({ values: { enabled: false, pools: {} } }),
            document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] },
        };
        vm.createContext(ctx);
        vm.runInContext(read('ai-setup.js') + '\n;aiSetupState = { steps: [], summary: { total: 0, ready: 0 }, defaults: [] };'
            + '\n;globalThis.__s = { selectAiSetupStep };', ctx);
        const keysPart = () => /Keys for renting<\/h4>([\s\S]*?)<a /.exec(els['setup-main'].innerHTML)[1];
        const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
        const incomplete = { ok: true, groups: [], rows: [], services: [
            { service: 'ai', name: 'OpenVibe.AI', answered: false, slow: true, retry: true, why: 'OpenVibe.AI did not answer within 1.5 seconds.' },
            { service: 'run', name: 'OpenVibe.Run', answered: true },
        ] };
        const complete = { ok: true, rows: [], services: [{ service: 'ai', name: 'OpenVibe.AI', answered: true }, { service: 'run', name: 'OpenVibe.Run', answered: true }],
            groups: [{ id: 'gpus', rows: [{ kind: 'key', namespace: 'ai.gpus', service: 'ai', service_name: 'OpenVibe.AI', title: 'Vast.ai API key', state: 'needed' }] }] };

        ctx.__s.selectAiSetupStep('machines');          // read 1 starts
        ctx.__s.selectAiSetupStep('machines');          // opened again: read 2 starts
        assert.strictEqual(pending.length, 2, 'each opening reads Setup');
        pending[1](complete);
        await settle();
        assert.match(keysPart(), /Vast\.ai API key/, 'the newer, complete read is drawn');
        pending[0](incomplete);
        await settle();
        assert.match(keysPart(), /Vast\.ai API key/, 'the older read landing later does not replace it');
        assert.doesNotMatch(keysPart(), /did not answer/, 'no stale "did not answer" over a fresh complete read');
        // and it is kept: opening the step again shows it without a new read
        ctx.__s.selectAiSetupStep('machines');
        await settle();
        assert.strictEqual(pending.length, 2, 'the complete read is kept, not lost to the older incomplete one');
        assert.match(keysPart(), /Vast\.ai API key/);

        // in order (older lands first), both draw and the newer stays
        vm.runInContext('aiSetupMachines = null;', ctx);
        pending.length = 0;
        ctx.__s.selectAiSetupStep('machines');
        ctx.__s.selectAiSetupStep('machines');
        pending[0](incomplete);
        await settle();
        assert.match(keysPart(), /OpenVibe\.AI did not answer within 1\.5 seconds\./, 'the first answer is drawn while the second is on its way');
        pending[1](complete);
        await settle();
        assert.match(keysPart(), /Vast\.ai API key/);
        assert.doesNotMatch(keysPart(), /did not answer/);
    }

    // ── 2. The Setup page: an answer is dropped only for a newer one already drawn ──
    {
        const answers = [];
        const toasts = [];
        const ctx = {
            esc, timeAgo: () => '5m ago', currentUser: { is_owner: true }, console, CSS: { escape: (s) => s },
            document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => ({ innerHTML: '' }), activeElement: null },
            location: { hash: '' }, CustomEvent: class { constructor(t) { this.type = t; } },
            toast: (m, t) => toasts.push([m, t]),
            api: (url) => new Promise((resolve, reject) => answers.push({ url, resolve, reject })),
        };
        vm.createContext(ctx);
        vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
            + '\n;setupRender = function () { globalThis.__drawn.push(SETUP.data.tag); };'
            + '\n;globalThis.__drawn = []; globalThis.__s = { loadSetup, setupRetry, SETUP };', ctx);
        const S = ctx.__s;
        const drawn = ctx.__drawn;
        S.SETUP.data = { tag: 'start', services: [] };

        // two "Try again" at once: AI answers first, then Run; both are drawn, both are said
        const ai = S.setupRetry({ isConnected: true }, 'ai');
        const run = S.setupRetry({ isConnected: true }, 'run');
        assert.deepStrictEqual(answers.map((a) => a.url), ['/api/admin/setup?kept=1&service=ai', '/api/admin/setup?kept=1&service=run'], 'each asks for its own service, with the kept rows');
        answers[0].resolve({ tag: 'ai', services: [{ service: 'ai', name: 'OpenVibe.AI', answered: true }] });
        await ai;
        answers[1].resolve({ tag: 'run', services: [{ service: 'run', name: 'OpenVibe.Run', answered: true }] });
        await run;
        assert.deepStrictEqual([...drawn], ['ai', 'run'], 'the first "Try again" is not lost to the second');
        assert.deepStrictEqual(toasts.map((t) => t[0]), ['OpenVibe.AI answered', 'OpenVibe.Run answered']);

        // the second lands first: the first, older, is dropped
        drawn.length = 0; answers.length = 0; toasts.length = 0;
        const a2 = S.setupRetry({ isConnected: true }, 'ai');
        const r2 = S.setupRetry({ isConnected: true }, 'run');
        answers[1].resolve({ tag: 'run-new', services: [] });
        await r2;
        answers[0].resolve({ tag: 'ai-old', services: [] });
        await a2;
        assert.deepStrictEqual([...drawn], ['run-new'], 'an older answer never replaces a newer one on the page');

        // a reload after a save, then a "Try again" that fails: the reload still draws
        drawn.length = 0; answers.length = 0; toasts.length = 0;
        const load = S.loadSetup();
        const retry = S.setupRetry({ isConnected: true, disabled: true, textContent: '' }, 'ai');
        assert.strictEqual(answers[0].url, '/api/admin/setup?kept=1');
        answers[1].reject(new Error('Network error'));
        await retry;
        answers[0].resolve({ tag: 'after-save', services: [] });
        await load;
        assert.deepStrictEqual([...drawn], ['after-save'], 'the saved state is drawn although a newer read failed');
        assert.strictEqual(S.SETUP.data.tag, 'after-save');
    }

    // ── 3. The guide asks for the kept rows too: it draws them with the Setup tab's rows, which say they are old ──
    {
        const asked = [];
        const ctx = { console, api: async (u) => { asked.push(u); return null; }, OVGuideRules: { build: () => ({ steps: [] }) },
            document: { addEventListener() {}, getElementById: () => null }, location: { hash: '' }, history: {} };
        vm.createContext(ctx);
        vm.runInContext(read('guide.js') + '\n;globalThis.__read = guideRead;', ctx);
        await ctx.__read();
        assert.ok(asked.includes('/api/admin/setup?kept=1'), asked.join(', '));
    }

    // ── 3b. A Test pressed in the guide (no Setup tab on the page, plan 332) reads the checklist as every other reader
    //        does: with the kept rows, and never over a newer read already drawn ──
    {
        const answers = [];
        const result = { textContent: '', className: '', hidden: true };
        const li = { querySelector: (s) => (s === '[data-setup-result]' ? result : null) };
        const ctx = {
            esc, timeAgo: () => '5m ago', currentUser: { is_owner: true }, console, CSS: { escape: (s) => s },
            document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => null, querySelector: () => null, activeElement: null },
            location: { hash: '' }, CustomEvent: class { constructor(t) { this.type = t; } }, toast() {},
            api: (url, o) => new Promise((resolve, reject) => answers.push({ url, method: o && o.method, resolve, reject })),
        };
        vm.createContext(ctx);
        vm.runInContext(read('glossary.js') + '\n' + read('ai.js') + '\n' + read('setup.js')
            + '\n;globalThis.__s = { setupTest, setupRetry, SETUP };', ctx);
        const S = ctx.__s;
        const AT = '2026-12-25T10:00:00.000Z';
        const row = { id: 'chat/chat.telegram/bot_token', service: 'chat', service_name: 'OpenVibe.Chat', namespace: 'chat.telegram', key: 'bot_token' };
        const tick = () => new Promise((resolve) => setImmediate(resolve));
        const pressed = S.setupTest(li, row, { disabled: false, textContent: 'Test' });
        assert.strictEqual(answers[0].url, '/api/admin/ai/config/chat/chat.telegram/test/bot_token');
        answers[0].resolve({ ok: true, passed: true, outcome: 'passed', current: true, message: 'Telegram knows the bot.', tested_at: AT });
        await tick();
        assert.strictEqual(answers[1].url, '/api/admin/setup?kept=1', 'the guide\'s Test reads with the kept rows, as the guide does');
        // a "Try again" asked after it lands first and is drawn: the Test's older read must not replace it
        const retry = S.setupRetry({ isConnected: true }, 'ai');
        answers[2].resolve({ tag: 'newer', services: [], rows: [{ id: row.id, state: 'connected', last_test: { passed: true, at: AT } }] });
        await retry;
        answers[1].resolve({ tag: 'older', services: [], rows: [{ id: row.id, state: 'untested', last_test: null }] });
        await pressed;
        assert.strictEqual(S.SETUP.data.tag, 'newer', 'an older read never replaces a newer one');
        assert.deepStrictEqual([result.textContent, result.className], ['It works: Telegram knows the bot.', 'setup-result is-ok'], 'judged against the newest read');
    }

    // ── 4. On the server: kept rows only when asked for, and dropped by a change whose audit row failed ──
    const db = getDb();
    let auditBroken = false;
    const wrapped = new Proxy(db, { get(t, k) {
        if (k === 'prepare') return (sql) => {
            if (auditBroken && /INSERT INTO audit_log/.test(sql)) return { run: async () => { throw new Error('audit_log is not writable'); } };
            return t.prepare(sql);
        };
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
    } });
    // AI's settings service, for the proxy: a rollback that succeeds
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            if (req.method === 'POST' && req.url === '/internal/config/ai.gpus/rollback') {
                res.writeHead(200, { 'content-type': 'application/json' });
                return res.end(JSON.stringify({ service: 'ai', namespace: 'ai.gpus', revision: 3, state: 'active' }));
            }
            res.writeHead(404, { 'content-type': 'application/json' }); res.end('{}');
        });
    });
    await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = OWNER; next(); });
    app.use('/setup', createSetupRoutes({ db: wrapped, caller, services: ['ai'], log: quiet }));
    app.use('/config', createAiConfigProxy({ db: wrapped, log: quiet, selfToken: () => 'svc-token',
        services: { ai: { internalUrl: `http://127.0.0.1:${upstream.address().port}` } } }));
    const srv = await listen(app);
    try {
        let r = await call(srv, 'GET', '/setup?kept=1');
        assert.strictEqual(aiRows(r.body)[0].value, 'eu-1');
        said.ai.down = true;
        r = await call(srv, 'GET', '/setup');
        assert.strictEqual(aiRows(r.body).length, 0, 'a reader that does not ask (a page of the release before) gets no kept rows');
        assert.strictEqual(r.body.services[0].kept_at, undefined);
        r = await call(srv, 'GET', '/setup?kept=1');
        assert.strictEqual(aiRows(r.body).length, 1, 'the Setup page, which asks, keeps them');
        assert.ok(aiRows(r.body)[0].kept_at, 'dated');

        auditBroken = true;
        r = await call(srv, 'POST', '/config/ai/ai.gpus/rollback', {});
        assert.strictEqual(r.status, 200, 'AI took the rollback');
        auditBroken = false;
        const audited = await db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'ai_config_change' AND user_id = ?").get(OWNER.id);
        assert.strictEqual(Number(audited.n), 0, 'its audit row could not be written');
        r = await call(srv, 'GET', '/setup?kept=1');
        assert.strictEqual(r.status, 200);
        assert.strictEqual(aiRows(r.body).length, 0, 'a change saved since drops the kept rows, written audit row or not');
        assert.strictEqual(r.body.services[0].retry, true);

        // AI answers again: fresh rows, kept again for the next time it is down
        said.ai = { down: false, region: 'eu-2' };
        r = await call(srv, 'GET', '/setup?kept=1');
        assert.strictEqual(aiRows(r.body)[0].value, 'eu-2');
        said.ai.down = true;
        r = await call(srv, 'GET', '/setup?kept=1');
        assert.strictEqual(aiRows(r.body)[0].value, 'eu-2', 'an answer after the change is kept');
    } finally {
        srv.close();
        upstream.close();
    }

    console.log('setup-sections-late: the Machines step names a slow service, the page keeps every newest answer, kept rows only on request and gone after any change');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
