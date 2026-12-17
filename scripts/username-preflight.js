'use strict';

const fs = require('node:fs');
const path = require('node:path');

// One source of truth: execute only the marked diagnostic block, never the migration.
async function preflight(db) {
    const migration = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0097_username_backfill.sql'), 'utf8');
    const check = migration.match(/^-- BEGIN USERNAME PREFLIGHT\r?\n([\s\S]+?)^-- END USERNAME PREFLIGHT$/m)?.[1];
    if (!check) throw new Error('Username preflight block missing');
    return db.tx(async t => {
        const schema = await t.prepare(`SELECT to_regclass('ov_migrations') IS NOT NULL AS ledger,
            (to_regclass('users') IS NOT NULL OR to_regclass('username_history') IS NOT NULL
                OR to_regclass('username_registry') IS NOT NULL) AS identity`).get();
        if (!schema.ledger || !await t.prepare('SELECT 1 FROM ov_migrations LIMIT 1').get()) {
            if (schema.identity) throw new Error('Network migration ledger missing on a non-empty schema');
            return 'empty';
        }
        if (await t.prepare("SELECT 1 FROM ov_migrations WHERE id = '0097' AND name = 'username_backfill'").get()) return 'already-applied';
        if (!await t.prepare("SELECT 1 FROM ov_migrations WHERE id = '0095' AND name = 'person_confirmations'").get()) {
            throw new Error('Apply the preceding Network release through 0095 before 0097');
        }
        await t.exec(check);
        return 'ready';
    }, { readOnly: true, isolation: 'repeatable read' });
}

async function main() {
    const url = process.env.DATABASE_DIRECT_URL;
    if (!url) throw new Error('DATABASE_DIRECT_URL is required; refusing to check a different database');
    const { createDb } = require('openvibe-sdk/db');
    const db = createDb({ url, max: 1, service: 'network-username-preflight', queryTimeoutMs: 15000,
        log: { log() {}, warn() {}, error() {} } });
    try {
        const result = await preflight(db);
        const status = { 'already-applied': '0097 already applied', ready: '0097 checks passed', empty: 'fresh schema; no legacy rows to check' };
        console.log('[Username preflight] ' + status[result]);
    } finally { await db.close(); }
}

if (require.main === module) {
    require('dotenv').config();
    main().catch(error => {
        // Driver errors can contain connection details; only emit literal diagnostics.
        const message = [
            'duplicate case-folded accounts: run username preflight',
            'legacy handle outside the common grammar: review username preflight',
            'undated username history: run username preflight',
            'active username registry collision',
            'conflicting legacy username holds: run username preflight',
            'DATABASE_DIRECT_URL is required; refusing to check a different database',
            'Username preflight block missing',
            'Network migration ledger missing on a non-empty schema',
            'Apply the preceding Network release through 0095 before 0097',
        ].find(candidate => error.message === candidate);
        console.error('[Username preflight] ' + (message || 'Database check failed; verify connectivity, target schema, and read permissions.'));
        process.exitCode = 1;
    });
}

module.exports = { preflight };
