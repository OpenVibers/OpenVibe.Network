#!/usr/bin/env node
'use strict';
// The public domain inventory from local files only (plan card 80, PLATFORM-01): every owned host and what this
// checkout can prove about it. It reads the owned zones (server/auth/sso-owned.js), the Contracts manifests, the
// Frame's doors and the vhosts in deploy/nginx/. It sends no request, asks no DNS server and changes nothing: a
// certificate, a redirect and a manifest line each answer a different question, so a host is only "canonical"
// when its manifest says it is live and declares a public site that serves the service (exposure.publicSite
// 'service', the same proof the registry and the Frame ask for), and a host nothing here explains is "unknown".
//   node scripts/domain-inventory.js [--json]      exit 1 when a problem is listed
const fs = require('fs');
const path = require('path');
const { LABEL } = require('../server/registry/exposure');

const ROLES = ['canonical', 'alias', 'redirect', 'door', 'not-live', 'retired', 'unknown'];
const THIS_REPO = 'OpenVibe.Network';

const hostOf = (url) => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
const zoneOf = (host, zones) => zones.find((z) => host === z || host.endsWith('.' + z)) || null;
const uniqSorted = (list) => [...new Set(list)].sort();

/** The text inside the brace that opens at `open`, and the index of its closing brace. */
function blockAt(src, open) {
    let depth = 0; let i = open;
    for (; i < src.length; i++) { if (src[i] === '{') depth++; else if (src[i] === '}' && --depth === 0) break; }
    return { body: src.slice(open + 1, i), end: i };
}
const stripBlocks = (body) => { let s = body; let prev; do { prev = s; s = s.replace(/\{[^{}]*\}/g, ''); } while (s !== prev); return s; };

/**
 * One listen directive the same way for IPv4 and IPv6: `443 ssl`, `127.0.0.1:443 ssl`, `*:80`, `[::]:443 ssl`,
 * `[::1]:8443` → { family, address, port, ssl }. A bare port is IPv4 (nginx's default); unix sockets have no port.
 */
function parseListen(value) {
    const [addr, ...flags] = value.trim().split(/\s+/);
    const ssl = flags.includes('ssl') || flags.includes('quic');
    if (/^unix:/.test(addr)) return { family: 'unix', address: addr.slice(5), port: null, ssl };
    const v6 = addr.match(/^\[([^\]]+)\](?::(\d+))?$/);
    if (v6) return { family: 'ipv6', address: v6[1], port: Number(v6[2] || 80), ssl };
    if (/^\d+$/.test(addr)) return { family: 'ipv4', address: '*', port: Number(addr), ssl };
    const hp = addr.match(/^(.+?)(?::(\d+))?$/);
    return { family: 'ipv4', address: hp[1], port: Number(hp[2] || 80), ssl };
}

const RETURN = /(?:^|[\s;])return\s+(30[12378])\s+([^;\s]+)\s*;/;
const SERVES = /(?:^|[\s;])(proxy_pass|fastcgi_pass|uwsgi_pass|grpc_pass|root|alias)\s/;

/** One listener's identity: `ipv4 *:80`, `ipv6 [::]:443 ssl`, `unix /run/x.sock`; `(default)` when nginx's implicit *:80. */
function listenerId(l) {
    if (l.family === 'unix') return `unix ${l.address}${l.ssl ? ' ssl' : ''}`;
    const addr = l.family === 'ipv6' ? `[${l.address}]` : l.address;
    return `${l.family} ${addr}:${l.port}${l.ssl ? ' ssl' : ''}${l.synthetic ? ' (default)' : ''}`;
}

/**
 * The server blocks of one nginx file: { file, line, names, listens, ports, tls, certs, served, redirects, redirect }.
 * line is where the block opens, so two blocks with the same listeners keep apart in any order. A block without a
 * listen directive gets nginx's implicit `*:80`, marked synthetic. certs lists every ssl_certificate (an RSA and an
 * ECDSA pair are two) as { path, lineage }. redirects are every 30x the block answers, each with its route ('*' for
 * a server-level return, else the location's own match, '= /' or '/'), code, raw target, front (it is the block's
 * whole-host answer) and inert (a server-level return answers first, so the location is never reached); redirect
 * is the front target (server-level, else `location /`, else `location = /`) when the block serves nothing itself
 * (a whole-host redirect), or null. A server-level return serves nothing whatever its locations hold.
 */
function parseVhosts(text, file) {
    const out = [];
    const src = String(text).replace(/#.*$/gm, '');
    const re = /(^|[\s;}])server\s*\{/g;
    let m;
    while ((m = re.exec(src))) {
        const line = src.slice(0, m.index + m[1].length).split('\n').length;
        const { body, end } = blockAt(src, m.index + m[0].length - 1);
        re.lastIndex = end + 1;
        const top = stripBlocks(body);
        const names = ((top.match(/server_name\s+([^;]+);/) || [])[1] || '').trim().split(/\s+/).filter(Boolean).map((n) => n.toLowerCase());
        const listens = [...top.matchAll(/(?:^|[\s;])listen\s+([^;]+);/g)].map((l) => parseListen(l[1]));
        if (!listens.length) listens.push({ family: 'ipv4', address: '*', port: 80, ssl: false, synthetic: true });
        const ports = uniqSorted(listens.map((l) => l.port).filter((p) => p != null)).map(Number).sort((a, b) => a - b);
        const tls = listens.some((l) => l.ssl) || /(?:^|[\s;])ssl\s+on\s*;/.test(top);
        const certs = [...top.matchAll(/(?:^|[\s;])ssl_certificate\s+([^;\s]+)\s*;/g)]
            .map((c) => ({ path: c[1], lineage: (c[1].match(/^\/etc\/letsencrypt\/live\/([^/]+)\//) || [])[1] || null }));
        const redirects = [];
        const serverReturn = top.match(RETURN);
        if (serverReturn) redirects.push({ route: '*', code: Number(serverReturn[1]), target: serverReturn[2], front: false, inert: false });
        let served = SERVES.test(top);
        const lre = /(?:^|[\s;}])location\s+([^{]+?)\s*\{/g;
        const topLevel = (i) => { let d = 0; for (let k = 0; k < i; k++) { if (body[k] === '{') d++; else if (body[k] === '}') d--; } return d === 0; };
        let lm;
        while ((lm = lre.exec(body))) {
            if (!topLevel(lm.index)) continue;
            const loc = blockAt(body, lm.index + lm[0].length - 1);
            lre.lastIndex = loc.end + 1;
            const route = lm[1].trim().replace(/\s+/g, ' ');
            if (/\/\.well-known\/acme-challenge\/?$/.test(route)) continue;
            if (SERVES.test(loc.body)) served = true;
            const r = stripBlocks(loc.body).match(RETURN);
            if (r) redirects.push({ route, code: Number(r[1]), target: r[2], front: false, inert: !!serverReturn });
        }
        if (serverReturn) served = false;
        const front = redirects.find((r) => r.route === '*') || redirects.find((r) => r.route === '/') || redirects.find((r) => r.route === '= /');
        if (front && !served) front.front = true;
        out.push({ file, line, names, listens, ports, tls, certs, served, redirects, redirect: front && !served ? front.target : null });
    }
    return out;
}

/**
 * A redirect target as the client reads it on `name`: $scheme, $host, $server_name and $http_host filled in, and a
 * relative (`/path`, `$request_uri`) or scheme-relative (`//host/path`) target resolved against the listener's own
 * origin, so it stays on the host it came from. to is the host it lands on, or null when no host can be read.
 */
function resolveTarget(raw, name, scheme) {
    const target = raw.replace(/\$scheme\b/g, scheme).replace(/\$(?:host|server_name|http_host)\b/g, name);
    const probe = target.replace(/\$\w+/g, '');
    try { return { target, to: new URL(probe).hostname.toLowerCase(), relative: false }; } catch { /* not absolute */ }
    try { return { target, to: new URL(probe || '/', `${scheme}://${name}/`).hostname.toLowerCase(), relative: true }; } catch { return { target, to: null, relative: true }; }
}

/** A total order for listener-specific rows, so neither the files' nor the blocks' order picks between them. */
const byListener = (a, b) => (a.file || '').localeCompare(b.file || '') || ((a.line || 0) - (b.line || 0))
    || a.listen.join(',').localeCompare(b.listen.join(',')) || (a.route || '').localeCompare(b.route || '')
    || String(a.target || '').localeCompare(String(b.target || ''));

/** The exposure label a manifest carries, kept on the row whatever its vhost does. */
function lifecycleOf(m) {
    const e = m.exposure || {};
    const state = e.state || 'unknown';
    return { status: m.status || null, exposure: state, label: LABEL[state] || 'unknown (not classified by Network)', publicSite: e.publicSite == null ? null : e.publicSite };
}

/** A certificate lineage may only be the name's own or its parent's (a wildcard reaches one label down, no further). */
const certFits = (name, lineage) => !!lineage && (name === lineage || name.slice(name.indexOf('.') + 1) === lineage);

/**
 * One row per host: { host, role, owner, via, lifecycle, vhost, cert, target, redirects, listeners, note } and the
 * problems found. Every row has every field (null or empty when this checkout says nothing). vhost names the
 * repository that installs the host's nginx file and the files here that do; cert lists every certificate the local
 * TLS blocks declare (paths, lineage directories, and each one's coverage) and a coverage for the host: 'unverified'
 * when every certificate sits in the name's own or its parent's directory under /etc/letsencrypt/live (a name
 * somebody chose, not the certificate's names, so this checkout never claims a certificate covers a host), else
 * 'unknown'. listeners is what each block answers ('serves', 'redirects', 'same-host' or 'nothing') on which
 * listeners; redirects is every route's redirect with its listener. The role follows the HTTPS listeners (plain HTTP
 * only when nothing listens with TLS); when they disagree, nothing is picked and it is a problem.
 * Ownership (an owned zone, a manifest's domain or a door) is fixed before any vhost is read, so the order of the
 * files, blocks or manifests never changes a row or a problem.
 * zones: owned apexes; manifests: Contracts manifests; doors: Frame doors ({ id, host }); vhosts: parseVhosts rows.
 */
function buildInventory({ zones, manifests, doors = [], vhosts = [], repo = THIS_REPO }) {
    const rows = new Map();
    const problems = [];
    const row = (host) => {
        if (!rows.has(host)) rows.set(host, { host, role: 'unknown', owner: null, via: [], lifecycle: null, vhost: null, cert: null, target: null, redirects: [], listeners: [], note: null, claims: [] });
        return rows.get(host);
    };
    for (const z of zones) row(z);
    for (const m of manifests) {
        for (const d of m.domains || []) row(String((d && d.domain) || d).toLowerCase()).claims.push({ kind: 'manifest', id: m.id, m });
    }
    for (const d of doors) row(String(d.host).toLowerCase()).claims.push({ kind: 'door', id: d.id });
    const declared = new Set([...rows.keys()]);
    const owned = (h) => !!h && (declared.has(h) || !!zoneOf(h, zones));

    for (const r of rows.values()) {
        const claims = r.claims.sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
        for (const c of claims) r.via.push(c.kind === 'door' ? 'frame door' : `manifest ${c.id}`);
        const ms = claims.filter((c) => c.kind === 'manifest');
        const doorClaims = claims.filter((c) => c.kind === 'door');
        if (ms.length > 1) problems.push(`${r.host}: claimed by both ${ms.map((c) => c.id).join(' and ')}`);
        if (ms.length && doorClaims.length) problems.push(`${r.host}: a door and also manifest ${ms.map((c) => c.id).join(', ')}'s domain`);
        if (claims.length > 1) { r.note = `claimed by ${claims.map((c) => `${c.kind} ${c.id}`).join(' and ')}`; continue; }
        if (doorClaims.length) { r.role = 'door'; r.owner = doorClaims[0].id; continue; }
        if (!ms.length) continue;
        const m = ms[0].m;
        const life = lifecycleOf(m);
        r.owner = m.id; r.lifecycle = life;
        r.vhost = { repo: String(m.repository || m.id).split('/').pop(), files: [], note: 'its own repository, not this checkout' };
        if (m.status === 'retired' || life.exposure === 'retired') r.role = 'retired';
        else if (life.exposure !== 'live') { r.role = 'not-live'; r.note = `exposure ${life.exposure}`; }
        else if (life.publicSite !== 'service') r.note = 'exposure live, but no public site is declared (publicSite is not service)';
        else r.role = r.host === hostOf(m.publicOrigin) ? 'canonical' : 'alias';
    }

    // Every block of every file is read before a host's role moves, so their order does not matter.
    const blocksOf = new Map();
    for (const v of vhosts) {
        for (const name of v.names) {
            if (name.startsWith('*') || name === '_' || name.startsWith('~')) continue;
            if (!owned(name)) problems.push(`${name}: a vhost in ${v.file} for a host outside the owned zones`);
            if (!blocksOf.has(name)) blocksOf.set(name, []);
            blocksOf.get(name).push(v);
        }
    }
    for (const [name, blocks] of blocksOf) {
        const r = row(name);
        const files = uniqSorted(blocks.map((v) => v.file));
        r.vhost = { repo, files, note: null };
        for (const v of blocks) r.via.push(`${v.file}${v.line ? `:${v.line}` : ''} ${v.listens.map(listenerId).join(', ')}`);

        // Every certificate every TLS block declares, each with what this checkout can say about it: 'unverified'
        // when its lineage directory is the name's own or its parent's (a name somebody chose, never the
        // certificate's names), 'unknown' when no lineage can be read, it is another name's, or none is declared.
        const tlsBlocks = blocks.filter((v) => v.tls);
        if (tlsBlocks.length) {
            const certificates = new Map();
            const add = (c) => certificates.set(`${c.path}|${c.lineage}`, c);
            for (const v of tlsBlocks) {
                const certs = (v.certs && v.certs.length) ? v.certs : [{ path: null, lineage: null }];
                for (const c of certs) {
                    const fits = certFits(name, c.lineage);
                    add({ path: c.path, lineage: c.lineage, coverage: fits ? 'unverified' : 'unknown' });
                    if (!fits) problems.push(`${name}: ${v.file} uses the certificate of ${c.lineage || c.path || 'nothing'}, not its own name`);
                }
            }
            const list = [...certificates.values()].sort((x, y) => String(x.path).localeCompare(String(y.path)));
            r.cert = {
                paths: uniqSorted(list.map((c) => c.path).filter(Boolean)),
                lineages: uniqSorted(list.map((c) => c.lineage).filter(Boolean)),
                certificates: list,
                coverage: list.every((c) => c.coverage === 'unverified') ? 'unverified' : 'unknown',
            };
        }

        // What each block answers on its own listeners, and every route's redirect with the listener it is on.
        for (const v of blocks) {
            const scheme = v.tls ? 'https' : 'http';
            const listen = v.listens.map(listenerId);
            let answer = null;
            for (const rd of v.redirects) {
                const { target, to, relative } = resolveTarget(rd.target, name, scheme);
                const entry = { file: v.file, line: v.line || null, scheme, listen, ports: v.ports, route: rd.route, code: rd.code, target, to, relative, inert: !!rd.inert };
                r.redirects.push(entry);
                if (rd.front && !v.served) answer = entry;
                if (rd.inert || to === name) continue;   // never reached, or http → https / a path on the same name
                if (!owned(to)) problems.push(`${name}: ${v.file} redirects ${rd.route === '*' ? '' : `${rd.route} `}off the network to ${rd.target}`);
            }
            const outcome = v.served ? 'serves' : !answer ? 'nothing' : answer.to === name ? 'same-host' : 'redirects';
            r.listeners.push({ file: v.file, line: v.line || null, scheme, listen, outcome, target: outcome === 'redirects' ? answer.target : null, to: outcome === 'redirects' ? answer.to : null });
        }
        r.redirects.sort(byListener);
        r.listeners.sort(byListener);

        // The host's answer is what its HTTPS listeners do; plain HTTP only decides when nothing listens with TLS, so
        // an HTTP-only redirect never relabels a host its HTTPS block serves. Listeners that disagree keep every
        // answer listed and pick none.
        const scheme = r.listeners.some((l) => l.scheme === 'https') ? 'https' : 'http';
        const deciding = r.listeners.filter((l) => l.scheme === scheme);
        const outcomes = uniqSorted(deciding.map((l) => l.outcome));
        const targets = uniqSorted(deciding.filter((l) => l.outcome === 'redirects').map((l) => l.target));
        if (outcomes.length > 1 || targets.length > 1) {
            problems.push(`${name}: its ${scheme} listeners answer differently: ${deciding.map((l) => `${l.file}${l.line ? `:${l.line}` : ''} [${l.listen.join(', ')}] ${l.outcome}${l.target ? ` ${l.target}` : ''}`).join('; ')}`);
            continue;
        }
        if (outcomes[0] !== 'redirects') continue;
        const front = deciding[0];
        r.target = front.target;
        if (r.role === 'canonical') { problems.push(`${name}: manifest ${r.owner} calls it live, but ${uniqSorted(deciding.map((l) => l.file)).join(' and ')} redirects it to ${front.to}`); r.role = 'redirect'; }
        else if (r.role === 'unknown' || r.role === 'alias') r.role = 'redirect';
        // a door, a not-live or a retired host keeps its role and its lifecycle; its target and routes stay listed
    }
    const list = [...rows.values()].map(({ claims, ...r }) => ({ ...r, via: uniqSorted(r.via) })).sort((a, b) => a.host.localeCompare(b.host));
    return { hosts: list, problems: uniqSorted(problems) };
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
        for (const r of inv.hosts) {
            const routes = r.redirects.filter((d) => d.to !== r.host && d.target !== r.target).map((d) => `${d.route} -> ${d.target}`);
            const life = r.lifecycle ? ` [${r.lifecycle.status}, ${r.lifecycle.label}]` : '';
            console.log(`${r.role.padEnd(9)} ${r.host.padEnd(28)} ${r.owner || '-'}${life}${r.target ? ` -> ${r.target}` : ''}${routes.length ? ` (also ${routes.join(', ')})` : ''}${r.note ? ` (${r.note})` : ''}`);
        }
        for (const p of inv.problems) console.log(`PROBLEM ${p}`);
    }
    process.exit(inv.problems.length ? 1 : 0);
}

module.exports = { ROLES, parseListen, listenerId, resolveTarget, parseVhosts, buildInventory, localInventory };
