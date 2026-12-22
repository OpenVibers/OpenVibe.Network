'use strict';
// Synthetic account-module check (plan card 07 ID-03, F0805:107807,108134):
// an approved mod reads only the shared level projection, cannot see a protected neighboring field or
// neighboring namespace, cannot write authoritative Levels or the owning service's namespace, and can
// write its own bounded namespace only with its own namespace grant.
//   node test/account-module-check.test.js
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { serviceAuth } = contracts;
const { getDb } = require('../server/db/database');

(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-account-module-'));
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    const ISSUER = 'https://openvibe.network';
    const ANN = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPA';
    const BOB = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPB';
    await db.prepare("INSERT INTO users (id, username, password_hash, subject_id) VALUES (1, 'ann', 'x', ?), (2, 'bob', 'x', ?)").run(ANN, BOB);
    await require('../server/identity/principals').ensureSchema(db);
    const modPrincipals = require('../server/identity/mod-principals');
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const config = { jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };
    const token = ({ sub, actor_type, cap, ns = [] }) => serviceAuth.signServiceToken({
        iss: ISSUER, sub, actor_type, aud: ['openvibe.network'], cap, ns,
        iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
        jti: `tok_${crypto.randomBytes(6).toString('hex')}`,
    }, keys.privateKey);
    const app = express();
    Object.assign(app.locals, { db, config, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use(express.json());
    app.use('/internal', require('../server/internal/routes'));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = (method, p, tok, body, headers = {}) => fetch(base + p, {
        method,
        headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...headers },
        body: body === undefined ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

    // Synthetic mod manifest based on the contracts fixture: asks for Network module read/write and one game capability.
    const manifest = JSON.parse(fs.readFileSync(require.resolve('openvibe-contracts/fixtures/mods.mod-manifest/valid/market-stall-1.1.json'), 'utf8'));
    manifest.permissions.capabilities = ['network.modules.read', 'network.modules.write', 'games.prop.place'];
    manifest.permissions.readGrants = { modules: ['games.progress.summary'] };
    manifest.permissions.writeGrants = { modules: ['games.market_stall.*'] };
    const modId = manifest.id;
    const modSub = `mod:${modId}`;
    const original = {};
    const synthetic = {
        namespace: 'games.market_stall.notes', owner: modSub, version: 1,
        description: 'Synthetic mod-owned account namespace for the check.',
        writers: ['owner'], publicFields: ['note'], quotaBytes: 256,
        onOwnerRemoved: 'retain-readonly', migrations: [],
        schema: { type: 'object', additionalProperties: false, required: ['note'], properties: { note: { type: 'string', maxLength: 200 } } },
    };
    const moduleEvents = require('../server/identity/module-events');
    const origRecord = moduleEvents.record;
    let registered;
    try {
        const out = await modPrincipals.register(db, 'games', { manifest, approve: ['network.modules.read', 'network.modules.write'], actor: 'synthetic-install' });
        assert.strictEqual(out.status, 201);
        registered = out.body;
        assert.deepStrictEqual(registered.approved, ['network.modules.read', 'network.modules.write']);
        assert.deepStrictEqual(registered.pending, ['games.prop.place']);

        const games = token({ sub: 'svc:games', actor_type: 'service', cap: ['network.modules.read', 'network.modules.write'], ns: ['games.progress.summary'] });
        const write = await call('PUT', `/internal/modules/games.progress.summary/${ANN}`, games,
            { data: { level: 12, achievements: 3, playtime_hours: 41.5, last_world: 'Protected Neighbor' } }, { 'if-match': '0' });
        assert.strictEqual(write.status, 201, JSON.stringify(write.body));

        // Allowed read: the intentionally shared level projection only; protected neighboring field stays hidden.
        const modRead = token({ sub: modSub, actor_type: 'mod', cap: ['network.modules.read'], ns: ['games.progress.summary'] });
        const read = await call('GET', `/internal/modules/games.progress.summary/${ANN}`, modRead);
        assert.strictEqual(read.status, 200, JSON.stringify(read.body));
        assert.deepStrictEqual(read.body.data, { level: 12, achievements: 3, playtime_hours: 41.5 });
        assert.ok(!('last_world' in read.body.data), 'protected neighboring field hidden');

        // Protected neighboring namespace is outside the mod's namespace grant.
        const neighbor = await call('GET', `/internal/modules/live.stats/${ANN}`, modRead);
        assert.deepStrictEqual([neighbor.status, neighbor.body.code], [403, 'capability.namespace_denied']);

        // Product namespace write is refused even with a write capability/namespace claim: only its owner writes.
        const modWrite = token({ sub: modSub, actor_type: 'mod', cap: registered.approved, ns: ['games.progress.summary', 'games.market_stall.notes'] });
        const productWrite = await call('PUT', `/internal/modules/games.progress.summary/${ANN}`, modWrite,
            { data: { level: 999, achievements: 3, playtime_hours: 41.5, last_world: 'Protected Neighbor' } }, { 'if-match': '1' });
        assert.deepStrictEqual([productWrite.status, productWrite.body.code], [403, 'modules.write_denied']);
        const unchanged = await call('GET', `/internal/modules/games.progress.summary/${ANN}`, games);
        assert.deepStrictEqual(unchanged.body.data, { level: 12, achievements: 3, playtime_hours: 41.5, last_world: 'Protected Neighbor' });

        // Authoritative Levels: the approved mod lacks network.levels.award and writes no experience row.
        const levels = await call('POST', '/internal/levels/award', modWrite, { subject: ANN, reason: 'quest.completed', amount: 500, idempotency_key: 'synthetic-mod-level' });
        assert.deepStrictEqual([levels.status, levels.body.code], [403, 'capability.denied']);
        const levelsRow = await db.prepare('SELECT COUNT(*) AS n FROM experience_events').get();
        assert.strictEqual(Number(levelsRow.n), 0);

        // Its own bounded namespace: needs its own namespace grant, then the approved mod writes it.
        const syntheticGet = contracts.modules.get;
        const syntheticValidate = contracts.modules.validateData;
        const syntheticUpgrade = contracts.modules.upgrade;
        const syntheticView = contracts.modules.serviceView;
        contracts.modules.get = (ns) => ns === synthetic.namespace ? synthetic : syntheticGet(ns);
        contracts.modules.validateData = (ns, data) => ns === synthetic.namespace
            ? { valid: !!(data && typeof data === 'object' && !Array.isArray(data) && Object.keys(data).length === 1 && typeof data.note === 'string' && data.note.length <= 200 && Buffer.byteLength(JSON.stringify(data)) <= synthetic.quotaBytes), errors: [] }
            : syntheticValidate(ns, data);
        contracts.modules.upgrade = (ns, data, version) => ns === synthetic.namespace
            ? { data: { ...data }, version: synthetic.version, upgraded: false }
            : syntheticUpgrade(ns, data, version);
        contracts.modules.serviceView = (ns, svc, data) => ns === synthetic.namespace ? { ...data } : syntheticView(ns, svc, data);
        moduleEvents.record = async () => ({});
        try {
            const noOwnGrant = token({ sub: modSub, actor_type: 'mod', cap: registered.approved, ns: ['games.progress.summary'] });
            const denied = await call('PUT', `/internal/modules/${synthetic.namespace}/${ANN}`, noOwnGrant, { data: { note: 'stall open' } }, { 'if-match': '0' });
            assert.deepStrictEqual([denied.status, denied.body.code], [403, 'capability.namespace_denied']);
            const own = await call('PUT', `/internal/modules/${synthetic.namespace}/${ANN}`, modWrite, { data: { note: 'stall open' } }, { 'if-match': '0' });
            assert.strictEqual(own.status, 201, JSON.stringify(own.body));
            assert.deepStrictEqual(own.body.data, { note: 'stall open' });
            const other = await call('PUT', '/internal/modules/games.progress.summary/' + BOB, modWrite, { data: { level: 1 } }, { 'if-match': '0' });
            assert.deepStrictEqual([other.status, other.body.code], [403, 'modules.write_denied']);
            const ownRow = await db.prepare('SELECT data, revision FROM user_modules WHERE subject_id = ? AND namespace = ?').get(ANN, synthetic.namespace);
            assert.strictEqual(ownRow.data, JSON.stringify({ note: 'stall open' }));
            assert.strictEqual(Number(ownRow.revision), 1);
        } finally {
            contracts.modules.get = syntheticGet;
            contracts.modules.validateData = syntheticValidate;
            contracts.modules.upgrade = syntheticUpgrade;
            contracts.modules.serviceView = syntheticView;
            moduleEvents.record = origRecord;
        }
    } finally {
        server.close(); db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
    console.log('account-module check: approved mod reads shared level projection only, cannot write Levels/product, writes own bounded namespace with its own grant');
})().catch((err) => { console.error(err); process.exit(1); });
