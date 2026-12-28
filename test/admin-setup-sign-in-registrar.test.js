'use strict';
// Setup, mounted: one owner sign-in for dependent OAuth steps (plan new 381, this branch) and main's Registrar access row
// (#1787) together. A registrar whose keys are OAuth keys made at the same console as another service's sign-in app is
// folded under that sign-in (Same sign-in). Registrar access is made from the rows as settleDependents left them, so it
// still waits on that registrar key (Waits) and is never one more thing the owner is asked for: the console's one
// sign-in is the only action. Made after the record, access found no unfolded key, waited on nothing and asked.
//   node --import ./test/helpers/pg-preload.mjs test/admin-setup-sign-in-registrar.test.js
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

// `node test/admin-setup-sign-in-registrar.test.js` alone: run again with the migrated test database, as test/run.js does.
const preload = pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href;
if (!process.execArgv.some((a) => a.includes('pg-preload'))) {
    const r = spawnSync(process.execPath, ['--import', preload, __filename], { stdio: 'inherit' });
    process.exit(r.status === null ? 1 : r.status);
}

const express = require('express');
const { getDb } = require('../server/db/database');
const { createSetupRoutes } = require('../server/admin/setup');

const OWNER = { id: 7102, username: 'owner', role: 'admin', subject_id: 'usr_01JDDDDDDDDDDDDDDDDDDDDDDD' };
process.env.OWNER_SUBJECT = OWNER.subject_id;
const quiet = { log() {}, info() {}, warn() {}, error() {} };

const CONSOLE = 'https://console.example.com/apps/';
const field = (title, feature, account, group) => ({
    type: 'string', title, writeOnly: true, 'x-group': account, 'x-required-for': feature, 'x-owner-input': { group, unlocks: 'x', get_it_at: CONSOLE },
});
const namespaces = {
    network: { service: 'network', namespace: 'network.signin', revision: 1, pins: [], values: {}, classification: {}, schema: { type: 'object', properties: {
        'example.client_id': field('Example client id', 'Sign in with Example', 'Example', 'sign-in-apps'),
        'example.client_secret': field('Example client secret', 'Sign in with Example', 'Example', 'sign-in-apps'),
    } } },
    domains: { service: 'domains', namespace: 'domains.registrars', revision: 1, pins: [], values: {}, classification: {}, schema: { type: 'object', properties: {
        example_client_id: field('Example registrar client id', 'Example domains', 'Domains', 'domains'),
        example_client_secret: field('Example registrar client secret', 'Example domains', 'Domains', 'domains'),
    } } },
};
const caller = {
    async serviceNamespaces(req, service) {
        return { answered: true, namespaces: [namespaces[service]], warnings: [], vault: { sealed: true, kek: null } };
    },
};

function server(db) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = OWNER; next(); });
    app.use('/setup', createSetupRoutes({ db, caller, services: ['network', 'domains'], log: quiet }));
    return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}

(async () => {
    const db = getDb();
    const srv = await server(db);
    try {
        const res = await fetch(`http://127.0.0.1:${srv.address().port}/setup`);
        assert.strictEqual(res.status, 200);
        const body = await res.json();
        const row = (id) => body.rows.find((x) => x.id === id);
        const lead = 'network/network.signin/example.client_id';
        const registrarKey = 'domains/domains.registrars/example_client_id';

        // ── The registrar's sign-up is folded under the sign-in app's: one record at console.example.com ──
        assert.strictEqual(body.sign_ins.length, 1, 'one sign-in at console.example.com');
        assert.strictEqual(body.sign_ins[0].lead, lead);
        assert.deepStrictEqual(row(registrarKey).after, { id: lead, title: 'Example client id', why: 'same_sign_in' });

        // ── Registrar access still waits on the registrar key, and asks nothing of its own ──
        const access = body.rows.find((x) => x.kind === 'prerequisite');
        assert.ok(access, 'the Registrar access row is there');
        assert.strictEqual(access.state, 'needed');
        assert.deepStrictEqual(access.after, { id: registrarKey, title: 'Example registrar client id', why: 'first' }, 'it waits on the registrar key');
        assert.strictEqual(access.capacity, false, 'no key saved, no capacity');
        const actions = body.rows.filter((x) => x.state === 'needed' && !x.after && !x.done && !(x.problem && x.problem.unknown));
        assert.strictEqual(body.counts.actions, actions.length, 'the counts add up to the rows');
        assert.ok(!actions.some((x) => x.kind === 'prerequisite'), 'Registrar access is no owner action while it waits');
        assert.deepStrictEqual(actions.filter((x) => x.kind === 'key').map((x) => x.id), [lead], 'the console\'s one sign-in is the one key action');
        const order = body.rows.map((x) => x.id);
        assert.ok(order.indexOf(access.id) > order.indexOf(registrarKey), 'drawn under the key it waits on');
    } finally {
        await new Promise((resolve) => srv.close(resolve));
    }
    console.log('admin setup sign-in with registrar access: access waits on the folded registrar key, one action: passed');
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
