'use strict';
// ═══════════════════════════════════════════════════════════════
// grant-admin — make one person an admin from the operator's shell (roadmap §18.2(12)).
//
//   node server/grant-admin.js --subject <usr_...>
//   node server/grant-admin.js --id <userId>
//
// The users live in the service's own PostgreSQL (DATABASE_URL, plan T2); run this where Network runs,
// or with DATABASE_DIRECT_URL/DATABASE_URL pointing at a copy. The change is audited in audit_log.
// ═══════════════════════════════════════════════════════════════
const { initDb } = require('./db/database');

const USAGE = 'Usage: node server/grant-admin.js --subject <usr_...> | --id <userId>';

function parseArgs(argv) {
    if (argv.length !== 2 || !argv[1]) return {};
    if (argv[0] === '--subject') return { subject_id: argv[1] };
    if (argv[0] === '--id') return { id: argv[1] };
    return {};
}

/**
 * @returns {number} process exit code: 0 granted, 1 usage, 3 no such user.
 */
async function main(argv = process.argv.slice(2), { db: injected, log = console } = {}) {
    const args = parseArgs(argv);
    if (!args.subject_id && !args.id) {
        log.error(USAGE);
        return 1;
    }

    const db = injected || await initDb();

    const row = await require('./admin/grant').grantAdmin(db, args);
    if (!row) {
        log.error('Active user not found. Please verify subject or id.');
        return 3;
    }

    log.log(`User ${row.username} (id=${row.id}) has been granted admin privileges.`);
    return 0;
}

if (require.main === module) main().then((code) => process.exit(code), (err) => { console.error(`error: ${err.message}`); process.exit(1); });

module.exports = { main, parseArgs, USAGE };
