'use strict';
// A dry count of the accounts whose username was taken from their sign-in provider's profile and never changed
// (server/identity/provider-named.js): they are offered the one change at their next visit. Reads only, in a
// read-only transaction, and prints numbers only: never a name, an address or an id.
//   DATABASE_DIRECT_URL=… node scripts/provider-named-count.js
const { count } = require('../server/identity/provider-named');

async function dryCount(db) {
    return db.tx((t) => count(t), { readOnly: true, isolation: 'repeatable read' });
}

/** The lines the script prints: label and number, nothing else. */
function lines(n) {
    return [
        'accounts made by a sign-in provider, no password: ' + n.provider_accounts,
        'username taken from the provider and never changed: ' + n.named_by_provider,
        '  offered already (or answered): ' + n.already_offered,
        '  offered at their next visit: ' + n.would_be_offered,
    ];
}

async function main() {
    const url = process.env.DATABASE_DIRECT_URL;
    if (!url) throw new Error('DATABASE_DIRECT_URL is required');
    const { createDb } = require('openvibe-sdk/db');
    const db = createDb({ url, max: 1, service: 'network-provider-named-count', queryTimeoutMs: 15000,
        log: { log() {}, warn() {}, error() {} } });
    try {
        for (const line of lines(await dryCount(db))) console.log(line);
    } finally { await db.close(); }
}

if (require.main === module) {
    require('dotenv').config();
    main().catch((error) => {
        // Driver errors can carry connection details or row values: only a fixed sentence is printed.
        console.error(error.message === 'DATABASE_DIRECT_URL is required' ? error.message : 'The count failed; check the database address and read permissions.');
        process.exitCode = 1;
    });
}

module.exports = { dryCount, lines };
