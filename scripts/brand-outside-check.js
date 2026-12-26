#!/usr/bin/env node
'use strict';
// Do the brand accounts on Discord, Telegram and GitHub show what the public should see (plan new 373)?
//
//   node scripts/brand-outside-check.js discord:<invite>=OpenVibe.Network telegram:<username>=OpenVibe.Help ...
//   NETWORK_BRAND_OUTSIDE='discord:<invite>=OpenVibe.Network,github:<login>=OpenVibe.Network' node scripts/brand-outside-check.js
//   --json   prints the whole readback as JSON
//
// Reads each account's public page signed out, field by field (server/profile/brand-outside.js), with each service's
// picture slots and its name rule. Read only: it signs in to nothing and changes nothing. Nothing listed: nothing is
// read. Exit 0 when every account is complete, 1 when one is not, 2 when an entry of the list could not be used (the
// usable ones are still read, and each unusable one is named).
const outside = require('../server/profile/brand-outside');

(async () => {
    const args = process.argv.slice(2);
    const json = args.includes('--json');
    const raw = args.filter((a) => a !== '--json').join(',') || process.env.NETWORK_BRAND_OUTSIDE || '';
    const { list, skipped } = outside.readList(raw);
    const notRead = skipped.map((s) => `Not read: ${s.entry} (${s.why}).`);
    if (!list.length) {
        if (!raw.trim()) console.log('No outside brand accounts are listed. Nothing was read.');
        else { console.log('No listed account could be read from that list (service:id=Name).'); for (const l of notRead) console.log(l); }
        process.exit(raw.trim() ? 2 : 0);
    }
    const accounts = await outside.readBack(list);
    if (json) console.log(JSON.stringify({ checked_at: new Date().toISOString(), accounts, skipped }, null, 2));
    else {
        for (const l of notRead) console.log(l);
        for (const a of accounts) {
            console.log(`\n${a.label} ${a.id}: ${a.state.toUpperCase()}  ${a.page}`);
            console.log(`  name rule: ${a.name_rule}`);
            if (a.say) console.log(`  ${a.say}`);
            for (const f of a.fields) {
                const shown = f.shown && typeof f.shown === 'object' ? (f.shown.url || '') : f.shown;
                console.log(`  ${f.state.padEnd(11)} ${f.field}: ${f.say}${shown ? `  [${shown}]` : ''}`);
            }
        }
    }
    if (skipped.length) process.exit(2);
    process.exit(accounts.every((a) => a.state === 'complete') ? 0 : 1);
})().catch((err) => { console.error(err.message); process.exit(2); });
