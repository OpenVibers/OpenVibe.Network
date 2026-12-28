'use strict';
// Setup, mounted: one owner sign-in for dependent OAuth steps (plan new 381, this branch) and a provider problem noted on
// a row (main's #1679) together. The sign-in record is made first, then the notes: when the owner notes that the
// console's sign-up is broken on the sign-in's lead, the other sign-up at the same console stays under it ("Same
// sign-in") and neither asks the owner; it is never promoted to a lead of its own. A note on the other sign-up leaves
// the lead an action. When the notes cannot be read, no row of the record is counted as an action either.
//   node --import ./test/helpers/pg-preload.mjs test/admin-setup-sign-in-problem.test.js
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

// `node test/admin-setup-sign-in-problem.test.js` alone: run again with the migrated test database, as test/run.js does.
const preload = pathToFileURL(path.join(__dirname, 'helpers', 'pg-preload.mjs')).href;
if (!process.execArgv.some((a) => a.includes('pg-preload'))) {
    const r = spawnSync(process.execPath, ['--import', preload, __filename], { stdio: 'inherit' });
    process.exit(r.status === null ? 1 : r.status);
}

const express = require('express');
const { getDb } = require('../server/db/database');
const { createSetupRoutes } = require('../server/admin/setup');

const OWNER = { id: 7101, username: 'owner', role: 'admin', subject_id: 'usr_01JCCCCCCCCCCCCCCCCCCCCCCC' };
process.env.OWNER_SUBJECT = OWNER.subject_id;
const quiet = { log() {}, info() {}, warn() {}, error() {} };

const FB = 'https://developers.facebook.com/apps/';
const field = (title, feature, account) => ({
    type: 'string', title, writeOnly: true, 'x-group': account, 'x-required-for': feature, 'x-owner-input': { group: 'sign-in-apps', unlocks: 'x', get_it_at: FB },
});
const namespaces = {
    network: { service: 'network', namespace: 'network.signin', revision: 1, pins: [], values: {}, classification: {}, schema: { type: 'object', properties: {
        'facebook.client_id': field('Facebook client id', 'Sign in with Facebook', 'Facebook'),
        'facebook.client_secret': field('Facebook client secret', 'Sign in with Facebook', 'Facebook'),
    } } },
    connect: { service: 'connect', namespace: 'connect.meta', revision: 1, pins: [], values: {}, classification: {}, schema: { type: 'object', properties: {
        'meta.app_id': field('Meta app ID', 'Posting to Instagram', 'Meta'),
        'meta.app_secret': field('Meta app secret', 'Posting to Instagram', 'Meta'),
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
    app.use('/setup', createSetupRoutes({ db, caller, services: ['network', 'connect'], log: quiet }));
    return new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
}
const at = (srv, p) => `http://127.0.0.1:${srv.address().port}${p}`;
const get = async (srv) => { const res = await fetch(at(srv, '/setup')); return { status: res.status, body: await res.json() }; };
const note = async (srv, id, kind) => {
    const res = await fetch(at(srv, '/setup/problems'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, kind }) });
    assert.strictEqual(res.status, 200, `note on ${id}`);
};
const keyRows = (b) => b.rows.filter((r) => r.kind === 'key');
const actionsOf = (b) => keyRows(b).filter((r) => r.state === 'needed' && !r.after && !(r.problem && r.problem.unknown)).length;

(async () => {
    const db = getDb();
    const srv = await server(db);
    try {
        // ── No note: one record, the lead counts, the other sign-up is Same sign-in ──
        let r = await get(srv);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.sign_ins.length, 1, 'one sign-in at developers.facebook.com');
        // Main's read-only email limits (#1673) ride in the same answer as the sign-in record.
        assert.ok(r.body.email_limits && Array.isArray(r.body.email_limits.limits) && r.body.email_limits.limits.length, 'the answer still carries email_limits');
        const rec = r.body.sign_ins[0];
        const lead = rec.lead;
        const other = keyRows(r.body).find((x) => x.after && x.after.why === 'same_sign_in');
        assert.ok(other, 'the other sign-up waits on the same sign-in');
        assert.strictEqual(actionsOf(r.body), 1, 'both sign-ups are one action');
        const tasks = r.body.counts.actions - actionsOf(r.body);

        // ── The console's sign-up is broken, noted on the lead: nothing at that console asks the owner ──
        await note(srv, lead, 'captcha_broken');
        r = await get(srv);
        const row = (id) => r.body.rows.find((x) => x.id === id);
        assert.strictEqual(row(lead).state, 'provider', 'the lead waits on the provider');
        assert.strictEqual(r.body.sign_ins.length, 1, 'the record still stands');
        assert.strictEqual(r.body.sign_ins[0].lead, lead, 'and keeps its lead');
        assert.deepStrictEqual(row(other.id).after, other.after, 'the other sign-up stays under it, not a lead of its own');
        assert.strictEqual(row(other.id).sign_in, rec.id);
        assert.strictEqual(r.body.counts.actions, tasks, 'the broken sign-in is no action of the owner\'s');
        const order = r.body.rows.map((x) => x.id);
        assert.ok(order.indexOf(other.id) > order.indexOf(lead), 'drawn under the row it waits on');
        await note(srv, lead, null);

        // ── A note on the other sign-up only: the lead is still the owner's one action ──
        await note(srv, other.id, 'waiting_identity');
        r = await get(srv);
        assert.strictEqual(r.body.rows.find((x) => x.id === lead).state, 'needed');
        assert.strictEqual(r.body.rows.find((x) => x.id === other.id).state, 'provider');
        assert.strictEqual(r.body.counts.actions, tasks + 1, 'the sign-in is still asked for once');
        await note(srv, other.id, null);

        // ── The notes cannot be read: the record's rows are not known, never counted as actions ──
        const prepare = db.prepare;
        db.prepare = function (sql, ...rest) {
            if (/action = 'setup_problem'/.test(String(sql)) && /^\s*SELECT/i.test(String(sql))) throw new Error('audit_log read failed');
            return prepare.call(this, sql, ...rest);
        };
        try { r = await get(srv); } finally { db.prepare = prepare; }
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.problems_read, false);
        assert.strictEqual(r.body.sign_ins.length, 1, 'the record is made either way');
        assert.ok(r.body.rows.filter((x) => x.sign_in).every((x) => x.problem && x.problem.unknown), 'each of its rows is not known');
        assert.strictEqual(actionsOf(r.body), 0);
    } finally {
        await new Promise((resolve) => srv.close(resolve));
    }
    console.log('admin setup sign-in with a provider note: the record is made first, a broken console asks nothing: passed');
})().then(() => process.exit(0)).catch((err) => { console.error(err); process.exit(1); });
