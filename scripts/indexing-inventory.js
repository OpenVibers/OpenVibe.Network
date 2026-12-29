#!/usr/bin/env node
'use strict';
// What a search crawler is offered on each OpenVibe site, and why an address would stay out (plan 341).
//
//   node scripts/indexing-inventory.js [--host openvibe.live]… [--sample 10] [--json]
//
// The hosts are the ones openvibe.network/sitemap-index.xml lists (server/seo/routes.js directoryHosts). For each:
// robots.txt, the sitemaps it names, the home page and an evenly spaced sample of sitemap addresses, each with one
// reason and at most ten examples per reason. Read-only GET requests, one at a time; it changes nothing and submits
// nothing. Search Console and Bing coverage is not read: a 200 here is not "indexed".
// Exit 0: nothing to fix or retry. 1: something to fix. 2: only passing failures (check again). 3: the run failed.
const { directoryHosts } = require('../server/seo/routes');
const { inventory, REASONS } = require('./lib/indexing-inventory');

function args(argv) {
    const out = { hosts: [], sample: 10, json: false };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--json') out.json = true;
        else if (argv[i] === '--host') out.hosts.push(String(argv[++i] || '').toLowerCase());
        else if (argv[i] === '--sample') out.sample = Math.max(1, Math.min(100, Number(argv[++i]) || 10));
        else throw new Error(`unknown argument ${argv[i]}`);
    }
    const known = directoryHosts();
    for (const h of out.hosts) if (!known.includes(h)) throw new Error(`${h} is not a host the sitemap directory lists`);
    if (!out.hosts.length) out.hosts = known;
    return out;
}

function text(report, at) {
    const t = report.totals;
    const lines = [`Indexing inventory ${at}: ${t.hosts} hosts, ${t.checked} addresses checked`,
        'Search Console and Bing coverage: not read here. This is what a crawler is offered, not what is indexed.',
        `Fix ${t.triage.fix} · check again ${t.triage.retry} · low ${t.triage.low} · ok ${t.triage.ok}`, ''];
    for (const h of report.results) {
        const counts = Object.entries(h.counts).map(([r, n]) => `${r} ${n}`).join(' · ');
        lines.push(`${h.host}  ${h.listed} in its sitemaps, ${h.checked} checked${counts ? ' · ' + counts : ''}`);
        for (const p of h.problems) lines.push(`  ${p.reason} (${p.triage}) ${REASONS[p.reason][1]}${p.detail ? ': ' + p.detail : ''}`);
        for (const [reason, list] of Object.entries(h.examples)) {
            if (reason === 'ok') continue;
            lines.push(`  ${reason} (${REASONS[reason][0]}) ${REASONS[reason][1]}`);
            for (const e of list) lines.push(`    ${e.url}${e.detail ? '  ' + e.detail : ''}`);
        }
    }
    return lines.join('\n');
}

async function main(argv, { fetch: fetchImpl = fetch, log = console.log, now = () => new Date() } = {}) {
    const opts = args(argv);
    const report = await inventory(opts.hosts, { fetch: fetchImpl, sample: opts.sample });
    const at = now().toISOString();
    log(opts.json ? JSON.stringify({ at, ...report }, null, 2) : text(report, at));
    return report.totals.triage.fix ? 1 : report.totals.triage.retry ? 2 : 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(err.message); process.exit(3); });
}
module.exports = { main, args };
