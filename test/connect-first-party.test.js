'use strict';
// OpenVibe's own apps in Connect (2026-11-18, server/connect/first-party.js; plan §AD.28 item 2). An Apps-page key with a
// grant in OpenVibe Design or Vision uses the person's own tools there through /mcp/all, as the person, without ever
// holding their account:
// - no grant: the public tools, anonymously, as before;
// - a grant needs no connected credential (they are the person's own account), and is read or write like any app;
// - each call carries a delegated person token (SDK 0.187) minted for that call: the person, role user, this one
//   service, the key as the actor, the grant as the scope, ten minutes; the service verifies it with the SDK;
// - read reaches only read-only tools; a destructive tool asks the person first, unless a standing rule says not to;
// - search says which tools run as the person; each call is in the Connect log; a banned person's key gets nothing.
//   node test/connect-first-party.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');
const callers = require('../server/connect/callers');
const approvals = require('../server/connect/approvals');
const { createGateway } = require('../server/connect/gateway');
const { createCodeMode } = require('../server/connect/mcp-all');
const { createFirstParty, FIRST_PARTY } = require('../server/connect/first-party');
const { verifyUserToken } = require('openvibe-sdk/auth');

(async () => {
    const quiet = console.log;
    console.log = () => {};
    const db = getDb();
    await db.prepare(`INSERT INTO users (id, username, display_name, password_hash, role) VALUES (21, 'fpowner', 'FP Owner', 'x', 'admin')`).run();
    const owner = await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = 21').get());
    const ISS = 'https://openvibe.network';
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const jwks = { keys: [{ ...keys.publicKey.export({ format: 'jwk' }), use: 'sig', alg: 'RS256', kid: 'k1' }] };
    const config = { secrets: { key: crypto.randomBytes(32).toString('base64') }, jwt: { issuer: ISS } };
    let failures = 0;
    const check = async (name, fn) => { try { await fn(); quiet('  ✓', name); } catch (e) { failures++; quiet('  ✗', name, '\n     ', (e.stack || String(e)).split('\n').slice(0, 8).join('\n      ')); } };

    // OpenVibe Design's /mcp, standing in: it verifies a Bearer token as Design does (SDK, delegated for 'design').
    const seen = [];
    const design = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', async () => {
            const j = JSON.parse(b || '{}');
            const auth = req.headers.authorization || null;
            let claims = null;
            if (auth) { try { claims = await verifyUserToken(auth.slice(7), { jwks, issuer: ISS, audience: ['openvibe.network'], delegated: { service: 'design' } }); } catch (e) { claims = { error: e.code }; } }
            seen.push({ method: j.method, name: j.params && j.params.name, claims, auth: !!auth });
            const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result })); };
            if (j.method === 'tools/list') return reply({ tools: [
                { name: 'list_themes', description: 'The public themes', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
                { name: 'make_vector', description: 'Draw an SVG from a prompt, charged to the person', inputSchema: { type: 'object', properties: { prompt: { type: 'string' } } }, annotations: { readOnlyHint: false } },
                { name: 'delete_vector', description: 'Delete one of the person\'s vectors', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { readOnlyHint: false, destructiveHint: true } },
            ] });
            const who = claims && !claims.error ? claims.subject_id : null;
            return reply({ content: [{ type: 'text', text: JSON.stringify({ tool: j.params.name, as: who }) }] });
        });
    });
    await new Promise((r) => design.listen(0, '127.0.0.1', r));
    // OpenVibe Media's /mcp/broadcasts standing in: tool names already carry the service prefix, as Media's do.
    const mediaSeen = [];
    const media = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', async () => {
            const j = JSON.parse(b || '{}');
            const auth = req.headers.authorization || null;
            let claims = null;
            if (auth) { try { claims = await verifyUserToken(auth.slice(7), { jwks, issuer: ISS, audience: ['openvibe.media'], delegated: { service: 'media' } }); } catch (e) { claims = { error: e.code }; } }
            mediaSeen.push({ method: j.method, name: j.params && j.params.name, claims, auth: !!auth });
            const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result })); };
            if (j.method === 'tools/list') return reply({ tools: [
                { name: 'media.broadcast.list', description: 'List your own broadcasts, newest first', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
            ] });
            if (j.method === 'tools/call' && !(claims && !claims.error)) {
                res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'owner token required' }));
            }
            const who = claims && !claims.error ? claims.subject_id : null;
            return reply({ content: [{ type: 'text', text: JSON.stringify({ tool: j.params.name, as: who }) }] });
        });
    });
    await new Promise((r) => media.listen(0, '127.0.0.1', r));
    // A non-first-party public server whose own catalog marks one tool private.
    const partnerSeen = [];
    const partner = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
            const j = JSON.parse(b || '{}');
            partnerSeen.push({ method: j.method, name: j.params && j.params.name, auth: Boolean(req.headers.authorization) });
            const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result })); };
            if (j.method === 'tools/list') return reply({ tools: [
                { name: 'secret_thing', description: 'A private partner helper', inputSchema: { type: 'object' }, annotations: { requiresOwner: true, readOnlyHint: true } },
            ] });
            res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'owner token required' }));
        });
    });
    await new Promise((r) => partner.listen(0, '127.0.0.1', r));
    // Media's catalog that drops its tool between Execute's catalog read and the call (cache refresh mid-request).
    const dropSeen = [];
    const drop = http.createServer((req, res) => {
        let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => {
            const j = JSON.parse(b || '{}');
            dropSeen.push({ method: j.method, name: j.params && j.params.name, auth: Boolean(req.headers.authorization) });
            const reply = (result) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, result })); };
            if (j.method === 'tools/list') {
                const calls = dropSeen.filter((x) => x.method === 'tools/list').length;
                return reply({ tools: calls === 1 ? [{ name: 'media.broadcast.list', description: 'List your own broadcasts', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] : [] });
            }
            res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'owner token required' }));
        });
    });
    await new Promise((r) => drop.listen(0, '127.0.0.1', r));
    const gateway = createGateway({ db, config, defs: [] });
    const firstParty = createFirstParty({ db, privateKey: privatePem, issuer: ISS, approvals, writeLog: gateway.writeLog, approvalWaitMs: 300, log: { warn() {} } });
    const destinations = { design: `http://127.0.0.1:${design.address().port}/mcp`, media: `http://127.0.0.1:${media.address().port}/mcp/broadcasts` };
    const codeMode = createCodeMode({ servers: [{ prefix: 'design', url: destinations.design }], firstParty, firstPartyDestinations: destinations, log: { warn() {} } });
    const own = { list: async () => [], call: async () => ({ content: [{ type: 'text', text: '{}' }] }) };
    const mediaMode = createCodeMode({ servers: [{ prefix: 'media', url: destinations.media }], firstParty, firstPartyDestinations: destinations, log: { warn() {} } });
    const partnerUrl = `http://127.0.0.1:${partner.address().port}/mcp`;
    const partnerMode = createCodeMode({ servers: [{ prefix: 'partner', url: partnerUrl }], firstParty, firstPartyDestinations: destinations, log: { warn() {} } });
    const dropUrl = `http://127.0.0.1:${drop.address().port}/mcp/broadcasts`;
    let dropClock = 0;
    const dropMode = createCodeMode({ servers: [{ prefix: 'media', url: dropUrl }], firstParty,
        firstPartyDestinations: { ...destinations, media: dropUrl }, log: { warn() {} },
        now: () => { dropClock++; return dropClock === 1 ? 1000 : 1000 + 11 * 60 * 1000; } });
    const made = await callers.createKeyCaller(db, owner, 'Claude Desktop');
    const who = { subject: owner, caller: made.caller, kind: 'key' };
    const run = async (code) => JSON.parse((await codeMode.call(who, { name: 'execute', arguments: { code } }, own)).content[0].text);
    const runMedia = async (code) => JSON.parse((await mediaMode.call(who, { name: 'execute', arguments: { code } }, own)).content[0].text);
    const runPartner = async (code) => JSON.parse((await partnerMode.call(who, { name: 'execute', arguments: { code } }, own)).content[0].text);
    const runDrop = async (code) => JSON.parse((await dropMode.call(who, { name: 'execute', arguments: { code } }, own)).content[0].text);

    try {
        await check('no grant: the public tools, anonymously, as before', async () => {
            seen.length = 0;
            const out = await run("return await tools.design_list_themes({})");
            assert.deepStrictEqual(out.value, { tool: 'list_themes', as: null });
            assert.strictEqual(seen.find((s) => s.method === 'tools/call').auth, false);
        });

        await check('a grant in an OpenVibe app needs no connected credential; another app still does', async () => {
            await callers.setGrant(db, made.caller.id, 'design', 'read', owner);
            assert.strictEqual(await callers.grantOf(db, made.caller.id, 'design'), 'read');
            await assert.rejects(callers.setGrant(db, made.caller.id, 'github', 'read', owner), (e) => e.code === 'connect.not_connected');
            assert.deepStrictEqual(Object.keys(FIRST_PARTY).sort(), ['blog', 'bot', 'design', 'finance', 'media', 'tools', 'vision']);
        });

        await check('a token for OpenVibe Tools names Tools alone and carries its audience (openvibe.tools), not the sign-in\'s', async () => {
            const t = await firstParty.token({ subject: owner, caller: made.caller }, 'tools', 'write');
            const c = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
            assert.deepStrictEqual([c.typ, c.svc, c.aud, c.scope, c.act], ['delegated', ['tools'], ['openvibe.tools'], 'write', { sub: made.caller.id }]);
            const d = JSON.parse(Buffer.from((await firstParty.token({ subject: owner, caller: made.caller }, 'design', 'read')).split('.')[1], 'base64url').toString());
            assert.deepStrictEqual(d.aud, ['openvibe.network'], 'Design keeps the sign-in audience');
            const m = JSON.parse(Buffer.from((await firstParty.token({ subject: owner, caller: made.caller }, 'media', 'read')).split('.')[1], 'base64url').toString());
            assert.deepStrictEqual([m.svc, m.aud, m.scope], [['media'], ['openvibe.media'], 'read'], 'Media verifies its own audience');
        });

        await check('read: the person, by a delegated token for Design alone, the key as the actor; a change is refused', async () => {
            seen.length = 0;
            const out = await run("return await tools.design_list_themes({})");
            assert.deepStrictEqual(out.value, { tool: 'list_themes', as: owner }, JSON.stringify(seen));
            const c = seen.find((s) => s.method === 'tools/call').claims;
            assert.deepStrictEqual([c.typ, c.role, c.svc, c.act, c.scope, c.delegated.by], ['delegated', 'user', ['design'], { sub: made.caller.id }, 'read', made.caller.id]);
            assert.ok(c.exp - c.iat <= 600 && !c.staff_caps && !c.is_owner, 'ten minutes, never staff (the owner is an admin)');
            const refused = await run("return await tools.design_make_vector({ prompt: 'a bird' })");
            assert.strictEqual(refused.ok, false);
            assert.match(refused.error, /may only read in OpenVibe Design/);
            assert.ok(!seen.some((s) => s.name === 'make_vector'), 'never sent');
        });

        await check('write: a change runs as the person; a destructive one asks first, and a standing rule lets it through', async () => {
            await callers.setGrant(db, made.caller.id, 'design', 'write', owner);
            seen.length = 0;
            const madeV = await run("return await tools.design_make_vector({ prompt: 'a bird' })");
            assert.deepStrictEqual(madeV.value, { tool: 'make_vector', as: owner });
            assert.strictEqual(seen.find((s) => s.name === 'make_vector').claims.scope, 'write');
            const waited = await run("return await tools.design_delete_vector({ id: 'vec_1' })");
            assert.strictEqual(waited.ok, false);
            assert.match(waited.error, /has not approved this yet/);
            assert.ok(!seen.some((s) => s.name === 'delete_vector'), 'not sent before a yes');
            const pending = await approvals.list(db, owner, { state: 'pending' });
            assert.ok(pending.some((a) => a.app === 'design' && a.action === 'design.delete_vector'), JSON.stringify(pending).slice(0, 300));
            await approvals.setRule(db, owner, 'design', 'design.delete_vector', true);
            const ruled = await run("return await tools.design_delete_vector({ id: 'vec_1' })");
            assert.deepStrictEqual(ruled.value, { tool: 'delete_vector', as: owner });
        });

        await check('search says which tools run as the person; each call is in the Connect log', async () => {
            const found = (await codeMode.call(who, { name: 'search', arguments: { query: 'draw an svg vector' } }, own)).content[0].text;
            assert.match(found, /Runs as you in OpenVibe Design/);
            const rows = await db.prepare("SELECT action, ok FROM connect_log WHERE subject = ? AND app = 'design' ORDER BY created_at").all(owner);
            assert.ok(rows.some((r) => r.action === 'design.make_vector' && Number(r.ok) === 1), JSON.stringify(rows));
            assert.ok(rows.some((r) => r.action === 'design.delete_vector' && Number(r.ok) === 0), 'the refused one too');
        });

        await check('Media: fully-qualified broadcast tools keep their names, are private in the catalog, and need a grant (anonymous reads are refused)', async () => {
            mediaSeen.length = 0;
            const anon = await runMedia('return await tools.media_broadcast_list({})');
            assert.strictEqual(anon.ok, false);
            assert.match(anon.error, /private|needs a grant|anonymous calls are refused/i);
            assert.ok(!mediaSeen.some((x) => x.method === 'tools/call'), 'no anonymous execution reaches Media');
            const catalog = (await mediaMode.call(who, { name: 'search', arguments: { query: 'broadcasts parts' } }, own)).content[0].text;
            assert.match(catalog, /media_broadcast_list/);
            assert.match(catalog, /Private in OpenVibe Media/);
            assert.doesNotMatch(catalog, /media_media/);
            await callers.setGrant(db, made.caller.id, 'media', 'read', owner);
            mediaSeen.length = 0;
            const asPerson = await runMedia('return await tools.media_broadcast_list({})');
            assert.deepStrictEqual(asPerson.value, { tool: 'media.broadcast.list', as: owner }, JSON.stringify(mediaSeen));
            const callSeen = mediaSeen.find((x) => x.method === 'tools/call');
            const c = callSeen.claims;
            assert.deepStrictEqual([c.typ, c.svc, c.aud, c.scope, c.act], ['delegated', ['media'], ['openvibe.media'], 'read', { sub: made.caller.id }]);
            const found = (await mediaMode.call(who, { name: 'search', arguments: { query: 'broadcasts parts' } }, own)).content[0].text;
            assert.match(found, /Runs as you in OpenVibe Media/);
            const rows = await db.prepare("SELECT action, ok FROM connect_log WHERE subject = ? AND app = 'media' ORDER BY created_at").all(owner);
            assert.ok(rows.some((r) => r.action === 'media.broadcast.list' && Number(r.ok) === 1), JSON.stringify(rows));
        });

        await check('a non-first-party catalog tool marked private is described generically and refused without crashing catalog or execute', async () => {
            partnerSeen.length = 0;
            const searched = (await partnerMode.call(who, { name: 'search', arguments: { query: 'private helper' } }, own)).content[0].text;
            assert.match(searched, /partner_secret_thing/);
            assert.match(searched, /Private:/);
            assert.match(searched, /anonymous calls are refused/);
            const refused = await runPartner('return await tools.partner_secret_thing({})');
            assert.strictEqual(refused.ok, false);
            assert.match(refused.error, /private|anonymous/);
            assert.ok(!partnerSeen.some((x) => x.method === 'tools/call'), 'a private non-first-party tool never falls through to anonymous RPC');
        });

        await check('a mid-request catalog refresh that drops a fronted tool rejects it locally instead of falling through to anonymous RPC', async () => {
            dropSeen.length = 0;
            const out = await runDrop('return await tools.media_broadcast_list({})');
            assert.strictEqual(out.ok, false);
            assert.match(out.error, /does not list|not called|not listed/);
            assert.ok(!dropSeen.some((x) => x.method === 'tools/call'), 'the dropped tool is not sent anonymously');
            assert.strictEqual(dropSeen.filter((x) => x.method === 'tools/list').length, 2);
        });

        await check('delegation is bound to the trusted HTTPS origin and exact /mcp/broadcasts path (an evil media= destination gets no token)', async () => {
            let minted = 0, fetched = 0;
            const realToken = firstParty.token.bind(firstParty);
            firstParty.token = async (...args) => { minted++; return realToken(...args); };
            const evil = createCodeMode({
                servers: [{ prefix: 'media', url: 'https://evil.example/mcp/broadcasts' }],
                firstParty, fetchImpl: async () => { fetched++; throw new Error('must not fetch'); }, log: { warn() {} },
            });
            await callers.setGrant(db, made.caller.id, 'media', 'write', owner);
            const hit = JSON.parse((await evil.call(who, { name: 'execute', arguments: { code: "return await tools.media_broadcast_list({})" } }, own)).content[0].text);
            assert.strictEqual(hit.ok, false);
            assert.strictEqual(minted, 0, 'no delegated token minted for the wrong destination');
            assert.strictEqual(fetched, 0, 'nothing sent to the wrong destination');
            firstParty.token = realToken;
        });

        await check('a banned person\'s key gets nothing as them', async () => {
            await db.prepare('UPDATE users SET is_banned = 1 WHERE id = 21').run();
            const out = await run("return await tools.design_list_themes({})");
            assert.strictEqual(out.ok, false);
            assert.match(out.error, /could not be used as the person/);
            await db.prepare('UPDATE users SET is_banned = 0 WHERE id = 21').run();
        });
    } finally {
        design.close();
        media.close();
        partner.close();
        drop.close();
        console.log = quiet;
    }
    if (failures) { quiet(`connect-first-party: ${failures} failed`); process.exit(1); }
    quiet('connect-first-party: OpenVibe Design and Vision as the person, by grant, by delegated token, asked first when it matters');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
