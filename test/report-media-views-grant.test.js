/**
 * OpenVibe.Report reads Media's view store as a first-party service (12-16, openvibe.report/views). With no grant on
 * audience openvibe.media, Network answered invalid_scope and every creator's views page said the counts did not
 * answer. The new default row is seeded at boot (a fresh row, so production gets it too), object reads kept to
 * Report's own namespace.
 *
 *   node --import ./test/helpers/pg-preload.mjs test/report-media-views-grant.test.js
 */
'use strict';
const assert = require('assert');
const { getDb } = require('../server/db/database');
const principals = require('../server/identity/principals');

(async () => {
    const db = getDb();
    await principals.ensureSchema(db);
    const row = await db.prepare("SELECT namespaces, revoked_at FROM principal_grants WHERE client_id = 'report' AND capability = 'media.object.read' AND audience = 'openvibe.media'").get();
    assert.ok(row, 'Report holds a grant on openvibe.media');
    assert.deepStrictEqual(JSON.parse(row.namespaces), ['report'], 'object reads in its own namespace only');
    assert.ok(!row.revoked_at, 'and it is live');
    console.log('report media views grant: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
