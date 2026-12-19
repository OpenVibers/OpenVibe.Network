'use strict';
/**
 * GET /api/frame/run-options (server/frame/run-options.js; Shared 4.259.0's run line): who does a run and where.
 *   • signed out: the short lists, kept a minute;
 *   • signed in: your Actor by its own name ("My Actor" and "Vibe" read Actor), Codes, then Codes' harnesses with
 *     their makers (OpenVibe.AI left out: it is not a coding harness), kept five minutes;
 *   • places: Auto, OpenVibe, then your computers, online and able first; an offline one, or one that runs nothing,
 *     is listed and cannot be picked, with why; a product that does not answer leaves its part short.
 *   node test/frame-run-options.test.js
 */
const assert = require('assert');
const { createRunOptions } = require('../server/frame/run-options');

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
(async () => {
    let harnessCalls = 0, actorName = 'My Actor', codesUp = true;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/harnesses') {
            harnessCalls++;
            if (!codesUp) throw new Error('down');
            return reply(200, { harnesses: [{ id: 'claude-code', name: 'Claude Code', provider: 'anthropic' }, { id: 'openvibe-ai', name: 'OpenVibe.AI' }, { id: 'codex', name: 'Codex', provider: 'openai' }, { id: '../x', name: 'bad' }, { id: 'codex-acp', name: 'Codex', provider: 'openai' }] });
        }
        if (u.pathname === '/api/v1/me/actor') { assert.strictEqual(init.headers.Authorization, 'Bearer tok_abcdefghijklmnopqrstuvwxyz'); return reply(200, { name: actorName }); }
        return reply(404, {});
    };
    const bot = { list: async (subject) => {
        assert.strictEqual(subject, 'usr_1');
        return { machines: [
            { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GA', name: 'Old laptop', online: false, roles: ['codes.worker'] },
            { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GB', name: 'Studio PC', online: true, roles: ['codes.worker', 'ai.host'], specs_words: '16 cores, 64 GB, RTX 4090, Linux' },
            { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GC', name: 'Pi', online: true, roles: [] },
            { id: 'not-a-device', name: 'x', online: true, roles: ['codes.worker'] },
        ] };
    } };
    let t = 0;
    const opts = createRunOptions({ svcUrl: (n, f) => f, fetchImpl, bot, now: () => t, log: { warn() {} } });

    // Signed out: the short lists, cacheable.
    let got = await opts.get({});
    assert.strictEqual(got.cache, true);
    assert.deepStrictEqual(got.body.agents.map((a) => a.id), ['auto', 'actor', 'codes']);
    assert.deepStrictEqual(got.body.places.map((p) => p.kind), ['auto', 'openvibe']);

    // Signed in: your Actor by name, Codes, its harnesses; your computers.
    got = await opts.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_1' });
    assert.strictEqual(got.cache, false);
    assert.deepStrictEqual(got.body.agents.map((a) => [a.id, a.name]), [['auto', 'Auto'], ['actor', 'Actor'], ['codes', 'Codes'], ['claude-code', 'Claude Code'], ['codex', 'Codex']], '"My Actor" reads Actor; OpenVibe.AI and a bad id are left out');
    assert.match(got.body.agents[3].line, /Anthropic/);
    // Codes' maker slugs read as people say them (11-17).
    const lineOf = (id) => (got.body.agents.find((x) => x.id === id) || {}).line;
    assert.deepStrictEqual([lineOf('claude-code'), lineOf('codex')], ['A coding agent by Anthropic', 'A coding agent by OpenAI']);
    assert.strictEqual(got.body.agents.filter((x) => x.name === 'Codex').length, 1, 'a name once: the ACP twin is left out');
    const { makerLine } = require('../server/frame/run-options');
    assert.deepStrictEqual(['custom', 'commandcode', 'opencode-go', 'self-hosted', 'acme-labs', ''].map(makerLine),
        ['A coding agent on the provider you choose', 'A coding agent by Command Code', 'A coding agent by OpenCode', 'A coding agent on a model you host', 'A coding agent by Acme Labs', 'A coding agent']);
    const places = got.body.places;
    assert.deepStrictEqual(places.map((p) => [p.kind, p.id || null, !!p.disabled]), [
        ['auto', null, false], ['openvibe', null, false],
        ['machine', 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GB', false],
        ['machine', 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GA', true],
        ['machine', 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GC', true],
    ], 'your computers: the able one first, offline and idle ones listed but not pickable');
    assert.match(places[2].line, /RTX 4090/);
    assert.match(places[3].line, /offline/);
    assert.match(places[4].line, /openvibe\.link\/machines/);

    // A named Actor keeps its name; the harness list is kept five minutes.
    actorName = 'Juniper';
    got = await opts.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_1' });
    assert.strictEqual(got.body.agents[1].name, 'Juniper');
    assert.strictEqual(harnessCalls, 1, 'Codes asked once in five minutes');
    // Codes down after the window: its part is short, the lists still answer.
    t += 6 * 60_000; codesUp = false;
    const fresh = createRunOptions({ svcUrl: (n, f) => f, fetchImpl, bot: { list: async () => { throw new Error('Bot down'); } }, now: () => t, log: { warn() {} } });
    got = await fresh.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_1' });
    assert.deepStrictEqual(got.body.agents.map((a) => a.id), ['auto', 'actor', 'codes']);
    assert.deepStrictEqual(got.body.places.map((p) => p.kind), ['auto', 'openvibe']);

    // Your coding agents as they stand (Codes /api/v1/me/harnesses; the owner, 11-21: Claude Code said Ready while no
    // machine of theirs had it): ready ones say so, the others say why and carry the way to set them up.
    const withYours = async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/api/v1/me/harnesses') {
            assert.strictEqual(init.headers.Authorization, 'Bearer tok_abcdefghijklmnopqrstuvwxyz', 'asked as the person');
            return reply(200, { harnesses: [
                { id: 'claude-code', ready: false, badge: 'Not installed', line: 'Not on your machine yet', plan: 'a Claude Pro or Max plan', install: 'npm install -g @anthropic-ai/claude-code', sign_in: 'claude', sign_in_note: 'and sign in when it asks', docs: 'https://docs.claude.com/en/docs/claude-code/setup', setup_url: 'https://openvibe.codes/setup#agent-claude-code' },
                { id: 'codex', ready: true, badge: '12% used', line: 'Signed in on Studio PC' },
                { id: '../x', ready: true },
            ] });
        }
        if (u.pathname === '/api/v1/harnesses') return reply(200, { harnesses: [{ id: 'claude-code', name: 'Claude Code', provider: 'anthropic' }, { id: 'codex', name: 'Codex', provider: 'openai' }] });
        return fetchImpl(url, init);
    };
    codesUp = true;
    const yours = createRunOptions({ svcUrl: (n, f) => f, fetchImpl: withYours, bot, now: () => t, log: { warn() {} } });
    got = await yours.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_1' });
    const claude = got.body.agents.find((a) => a.id === 'claude-code');
    const codex = got.body.agents.find((a) => a.id === 'codex');
    assert.deepStrictEqual([claude.available, claude.badge, claude.line], [false, 'Not installed', 'Not on your machine yet']);
    assert.deepStrictEqual(claude.setup, { plan: 'a Claude Pro or Max plan', install: 'npm install -g @anthropic-ai/claude-code', sign_in: 'claude', sign_in_note: 'and sign in when it asks', docs: 'https://docs.claude.com/en/docs/claude-code/setup', url: 'https://openvibe.codes/setup#agent-claude-code' });
    assert.deepStrictEqual([codex.available, codex.badge, codex.line, codex.setup], [true, '12% used', 'A coding agent by OpenAI', null], 'a ready one keeps its maker line');

    // 12-18 (the owner: "distinguish official vs community node based on the users settings"): a computer lent to other
    // people is a node, Official for OpenVibe's own account and Community for anyone else; one lent to nobody stays yours.
    const lent = { list: async () => ({ machines: [
        { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GD', name: 'ov-node-01', online: true, roles: ['codes.worker'], shared_jobs: true, specs_words: '8 threads' },
        { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GE', name: 'Den PC', online: true, roles: ['codes.worker'], worker: { serve_others: true, classes: ['cpu'] } },
        { id: 'dev_01K9R2V6M8Q4T0B7C3D5E9F2GF', name: 'Laptop', online: true, roles: ['codes.worker'] },
    ] }) };
    const lend = createRunOptions({ svcUrl: (n, f) => f, fetchImpl, bot: lent, now: () => t, log: { warn() {} }, isOfficial: () => false });
    const lineOfPlace = (body, name) => (body.places.find((p) => p.name === name) || {}).line;
    const nodeOf = (body, name) => (body.places.find((p) => p.name === name) || {}).node;
    let own = (await lend.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_2', official: true })).body;
    assert.deepStrictEqual([nodeOf(own, 'ov-node-01'), nodeOf(own, 'Den PC'), nodeOf(own, 'Laptop')], ['official', 'official', null]);
    assert.match(lineOfPlace(own, 'ov-node-01'), /^Official node · 8 threads$/);
    assert.match(lineOfPlace(own, 'Laptop'), /^Your computer/);
    own = (await lend.get({ auth: 'Bearer tok_abcdefghijklmnopqrstuvwxyz', subject: 'usr_2', official: false })).body;
    assert.deepStrictEqual([nodeOf(own, 'ov-node-01'), nodeOf(own, 'Den PC'), nodeOf(own, 'Laptop')], ['community', 'community', null]);
    assert.match(lineOfPlace(own, 'Den PC'), /^Community node/);
    // Without a word from the route, the owner pin decides (isOfficial).
    const pinned = createRunOptions({ svcUrl: (n, f) => f, fetchImpl, bot: lent, now: () => t, log: { warn() {} }, isOfficial: (s) => s === 'usr_2' });
    assert.strictEqual((await pinned.computers('usr_2')).find((p) => p.name === 'ov-node-01').node, 'official');
    const svcSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'frame', 'service.js'), 'utf8');
    assert.match(svcSrc, /runOptions\.get\(\{ auth, subject, official \}\)/, 'the route says whether the caller is OpenVibe\'s own account');

    // The route is mounted beside /choices.
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'frame', 'service.js'), 'utf8');
    assert.match(src, /router\.get\('\/run-options'/);
    console.log('frame-run-options: short lists signed out; your Actor, Codes and its harnesses; your computers, able first; short parts when a product is down');
})().catch((e) => { console.error(e); process.exit(1); });
