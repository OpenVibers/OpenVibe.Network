#!/usr/bin/env node
'use strict';
// Are Network's brand files the versions the OpenVibe brand family lists (plan 149)?
//
//   node scripts/brand-family-check.js [family.json URL or file]
//
// Reads OpenVibe.Design's /brand/family.json (by default https://openvibe.design/brand/family.json), compares each
// file both name (the app icon, the brand face) with the revision Network's openvibe-shared pin serves, and lists any
// old local copy still in public/. Exit 0 when all match, 1 when one differs. Read-only: it changes nothing.
const fs = require('fs');
const brand = require('../server/brand-family');

async function load(where) {
    if (/^https?:\/\//.test(where)) {
        const res = await fetch(where, { signal: AbortSignal.timeout(10000) });
        if (!res.ok) throw new Error(`${where} answered ${res.status}`);
        return res.json();
    }
    return JSON.parse(fs.readFileSync(where, 'utf8'));
}

(async () => {
    const where = process.argv[2] || brand.FAMILY_URL;
    const result = brand.check(await load(where));
    const copies = brand.localCopies();
    console.log(`Brand family ${result.version}, from openvibe-shared ${result.shared}`);
    for (const c of result.checked) console.log(`${c.ok ? 'same ' : 'DIFF '} ${c.name}: Network ${c.ours}, family ${c.listed || 'not listed'}`);
    for (const p of copies) console.log(`OLD   ${p}: a local copy in public/ (Shared's file answers this address)`);
    process.exit(result.ok && !copies.length ? 0 : 1);
})().catch((err) => { console.error(err.message); process.exit(2); });
