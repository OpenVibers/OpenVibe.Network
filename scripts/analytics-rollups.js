#!/usr/bin/env node
/**
 * Network's own analytics rollups against their raw requests, on demand (server/analytics/rollup-check.js; the
 * service runs the same check every hour). Covers the closed hours and days of the last six UTC days.
 *
 *   node scripts/analytics-rollups.js            # dry run: lists each missing or half-counted hour and day
 *   node scripts/analytics-rollups.js --apply    # counts them again from the raw requests
 *
 * Counting again replaces a period's counts with the raw ones (it never adds), so running it twice, or while the
 * service runs its own check, counts nothing twice. Run it where Network runs, or with DATABASE_URL at a copy.
 */
'use strict';
const { parseArgs } = require('./lib/db-ops');

const USAGE = `Network analytics rollups against the raw requests (last six UTC days).

  node scripts/analytics-rollups.js            dry run: lists what is missing or half counted
  node scripts/analytics-rollups.js --apply    counts those hours and days again`;

async function openDb(injected) {
    if (injected) return injected;
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set: the analytics tables live in the service database');
    const { createDb } = require('openvibe-sdk/db');
    return createDb({ url: process.env.DATABASE_URL, service: 'network-analytics-rollups', max: 1 });
}

async function main(argv = process.argv.slice(2), { db: injected, log = console, now = Date.now } = {}) {
    const args = parseArgs(argv, { flags: ['apply', 'help'], values: [] });
    if (args.help) { log.log(USAGE); return 0; }
    const db = await openDb(injected);
    const tracker = require('../server/analytics/network').openAnalytics(db, { timers: false, now });
    const r = await require('../server/analytics/rollup-check').createRollupCheck(tracker, { now, log }).check({ repair: !!args.apply });
    if (r.error) { log.error(`the check could not run: ${r.error}`); return 1; }
    // Marked in the database by any check, here or in the service: a rebuilt day whose visitors cannot be counted.
    if (r.visitors_unknown.length) log.log(`visitors not known (their private visitor keys were already deleted): ${r.visitors_unknown.join(', ')}`);
    const list = (gaps) => gaps.map((g) => `  ${g.period} (${g.kind}): rollup ${g.rollup ? g.rollup.pageviews : 'none'}, raw ${g.raw.pageviews} page views`).join('\n');
    if (!args.apply) {
        log.log(r.incomplete.length ? `${r.incomplete.length} incomplete, ${r.from} to ${r.to}:\n${list(r.incomplete)}\nRe-run with --apply to count them again.`
            : `${r.from} to ${r.to}: every hour and day matches the raw requests.`);
        return 0;
    }
    log.log(`${r.from} to ${r.to}: counted again ${r.rebuilt.length}${r.rebuilt.length ? `:\n${list(r.rebuilt)}` : ''}`);
    if (r.incomplete.length) { log.error(`still incomplete:\n${list(r.incomplete)}`); return 1; }
    return 0;
}

if (require.main === module) main().then((code) => process.exit(code), (err) => { console.error(`error: ${err.message}`); process.exit(1); });

module.exports = { main, USAGE };
