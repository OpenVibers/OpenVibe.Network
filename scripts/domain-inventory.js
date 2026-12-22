#!/usr/bin/env node
'use strict';
// The public domain inventory from local files only (plan card 80, PLATFORM-01): every owned host and what this
// checkout can prove about it. It reads the owned zones (server/auth/sso-owned.js), the Contracts manifests, the
// Frame's doors and the vhosts in deploy/nginx/. It sends no request, asks no DNS server and changes nothing: a
// certificate, a redirect and a manifest line each answer a different question, so a host is only "canonical"
// when its manifest says its domain serves the service, and a host nothing here explains is "unknown".
//   node scripts/domain-inventory.js [--json]      exit 1 when a problem is listed
const fs = require('fs');
const path = require('path');

const ROLES = ['canonical', 'alias', 'redirect', 'door', 'not-live', 'retired', 'unknown'];

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
const zoneOf = (host, zones) => zones.find((z) => host === z || host.endsWith('.' + z)) || null;

/** The server blocks of one nginx file: { file, names, port, cert, redirect } (redirect = a server-level 30x target). */
function parseVhosts(text, file) {
    const out = [];
    const src = String(text).replace(/#.*$/gm, '');
    for (const m of src.matchAll(/server\s*\{/g)) {
        let depth = 0; let i = m.index + m[0].length - 1; const start = i;
        for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
        const body = src.slice(start + 1, i);
        const top = body.replace(/\{[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, '');
        const names = ((top.match(/server_name\s+([^;]+);/) || [])[1] || '').trim().split(/\s+/).filter(Boolean).map((n) => n.toLowerCase());
        const cert = (top.match(/ssl_certificate\s+\/etc\/letsencrypt\/live\/([^/\s]+)\//) || [])[1] || null;
        const ret = top.match(/return\s+30[12378]\s+(\S+);/) || body.match(/location\s+\/\s*\{\s*return\s+30[12378]\s+(\S+);\s*\}/);
        const served = /proxy_pass|root\s|alias\s/.test(body.replace(/location\s+\/\.well-known\/acme-challenge\/\s*\{[^}]*\}/g, ''));
        out.push({ file, names, port: /listen\s+443/.test(top) ? 443 : 80, cert, redirect: ret && !served ? ret[1] : null });
    }
    return out;
}

/**
 * One row per host: { host, role, owner, via, vhost?, target?, cert?, note? } and the problems found. vhost says which
 * repository installs the host's nginx file; cert is the certificate a local 443 block uses.
 * zones: owned apexes; manifests: Contracts manifests; doors: Frame doors ({ id, host }); vhosts: parseVhosts rows.
 */
function buildInventory({ zones, manifests, doors = [], vhosts = [] }) {
    const rows = new Map();
    const problems = [];
    const row = (host) => { if (!rows.has(host)) rows.set(host, { host, role: 'unknown', owner: null, via: [] }); return rows.get(host); };
    for (const z of zones) row(z);
    for (const m of manifests) {
        const canonical = hostOf(m.publicOrigin);
        const state = (m.exposure && m.exposure.state) || 'unknown';
        for (const d of m.domains || []) {
            const r = row(String((d && d.domain) || d).toLowerCase());
            if (r.owner && r.owner !== m.id) problems.push(`${r.host}: claimed by both ${r.owner} and ${m.id}`);
            r.owner = m.id; r.via.push(`manifest ${m.id}`);
            r.vhost = `${String(m.repository || m.id).split('/').pop()} (its own repo, not this checkout)`;
            if (m.status === 'retired' || state === 'retired') r.role = 'retired';
            else if (state !== 'live') { r.role = 'not-live'; r.note = `exposure ${state}`; }
            else r.role = r.host === canonical ? 'canonical' : 'alias';
        }
    }
    for (const d of doors) {
        const r = row(d.host);
        if (r.owner) problems.push(`${r.host}: a door and also manifest ${r.owner}'s domain`);
        r.role = 'door'; r.owner = d.id; r.via.push('frame door');
    }
    const ownedOrListed = (h) => zoneOf(h, zones) || rows.has(h);
    for (const v of vhosts) {
        for (const name of v.names) {
            if (name.startsWith('*') || name === '_') continue;
            if (!ownedOrListed(name)) problems.push(`${name}: a vhost in ${v.file} for a host outside the owned zones`);
            const r = row(name);
            r.via.push(`${v.file}:${v.port}`); r.vhost = v.file;
            if (v.port === 443) {
                r.cert = v.cert;
                if (!v.cert || !(name === v.cert || name.endsWith('.' + v.cert))) problems.push(`${name}: ${v.file} uses the certificate of ${v.cert || 'nothing'}, not its own name`);
            }
            if (!v.redirect) continue;
            const url = v.redirect.replace(/\$host\b/g, name).replace(/\$\w+/g, '');
            const to = hostOf(url);
            if (!to || !ownedOrListed(to)) problems.push(`${name}: ${v.file} redirects off the network to ${v.redirect}`);
            if (to === name) continue;   // http → https on the same name
            if (r.role === 'canonical') problems.push(`${name}: manifest ${r.owner} calls it live, but ${v.file} redirects it to ${to}`);
            if (r.role === 'unknown' || r.role === 'alias' || r.role === 'door') { r.role = r.role === 'door' ? 'door' : 'redirect'; r.target = url; }
        }
    }
    const list = [...rows.values()].map((r) => ({ ...r, via: [...new Set(r.via)] })).sort((a, b) => a.host.localeCompare(b.host));
    return { hosts: list, problems: [...new Set(problems)] };
}

/** This checkout's inventory: the real owned zones, manifests, doors and Network's own vhost files. */
function localInventory(root = path.join(__dirname, '..')) {
    const { OWNED_ZONES } = require('../server/auth/sso-owned');
    const { services } = require('openvibe-contracts');
    const { DOORS } = require('../server/frame/sites');
    const dir = path.join(root, 'deploy', 'nginx');
    const vhosts = fs.readdirSync(dir).filter((f) => f.endsWith('.conf')).sort()
        .flatMap((f) => parseVhosts(fs.readFileSync(path.join(dir, f), 'utf8'), `deploy/nginx/${f}`));
    return buildInventory({ zones: OWNED_ZONES, manifests: services.manifests, doors: DOORS, vhosts });
}

if (require.main === module) {
    const inv = localInventory();
    if (process.argv.includes('--json')) console.log(JSON.stringify(inv, null, 2));
    else {
        for (const r of inv.hosts) console.log(`${r.role.padEnd(9)} ${r.host.padEnd(28)} ${r.owner || '-'}${r.target ? ` -> ${r.target}` : ''}${r.note ? ` (${r.note})` : ''}`);
        for (const p of inv.problems) console.log(`PROBLEM ${p}`);
    }
    process.exit(inv.problems.length ? 1 : 0);
}

module.exports = { ROLES, parseVhosts, buildInventory, localInventory };
