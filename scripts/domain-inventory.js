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
const uniqOrdered = (list) => [...new Set(list)];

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

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const SERVE_DIRECTIVES = new Set(['proxy_pass', 'fastcgi_pass', 'uwsgi_pass', 'grpc_pass', 'scgi_pass', 'memcached_pass', 'root', 'alias']);
// A rewrite whose regex matches every URI answers for the whole level, the way a return does.
const CATCH_ALL = new Set(['^', '^/', '^/?', '.*', '^.*', '^.*$', '(.*)', '^(.*)', '^(.*)$', '^/(.*)', '^/(.*)$', '^/?(.*)', '^/?(.*)$']);
const unescape = (w) => w.replace(/\\(["'\\tnr])/g, (_, c) => ({ t: '\t', n: '\n', r: '\r' }[c] || c));

/**
 * An nginx file as nginx reads it: { name, args, line, children } for every directive (children is null for a plain
 * one). A quoted word keeps its braces, `;` and `#`; `${var}` stays one word; a `#` starts a comment only where a word
 * would start, so `location ~ "^/[a-z]{8}$" { … }` and a quoted header with a `#` parse as nginx parses them.
 */
function parseConf(text) {
    const s = String(text);
    const root = [];
    const stack = [root];
    const here = () => stack[stack.length - 1];
    let words = []; let first = 1; let line = 1; let i = 0;
    while (i < s.length) {
        const ch = s[i];
        if (ch === '\n') { line++; i++; continue; }
        if (/\s/.test(ch)) { i++; continue; }
        if (ch === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
        if (ch === ';') { if (words.length) here().push({ name: words[0], args: words.slice(1), line: first, children: null }); words = []; i++; continue; }
        if (ch === '{') {
            const d = { name: words[0] || '', args: words.slice(1), line: words.length ? first : line, children: [] };
            here().push(d); stack.push(d.children); words = []; i++; continue;
        }
        if (ch === '}') { words = []; if (stack.length > 1) stack.pop(); i++; continue; }
        if (!words.length) first = line;
        let w = '';
        if (ch === '"' || ch === "'") {
            i++;
            while (i < s.length && s[i] !== ch) {
                if (s[i] === '\\' && i + 1 < s.length) { w += s[i] + s[i + 1]; i += 2; continue; }
                if (s[i] === '\n') line++;
                w += s[i++];
            }
            i++;
        } else {
            while (i < s.length) {
                const c = s[i];
                if (c === '\\' && i + 1 < s.length) { w += c + s[i + 1]; i += 2; continue; }
                if (c === '{' && w.endsWith('$')) { w += c; i++; continue; }
                if (/\s/.test(c) || c === ';' || c === '{') break;
                w += c; i++;
            }
        }
        words.push(unescape(w));
    }
    return root;
}

/** One listener's identity: `ipv4 *:80`, `ipv6 [::]:443 ssl`, `unix /run/x.sock`; `(default)` when nginx's implicit *:80. */
function listenerId(l) {
    if (l.family === 'unix') return `unix ${l.address}${l.ssl ? ' ssl' : ''}`;
    const addr = l.family === 'ipv6' ? `[${l.address}]` : l.address;
    return `${l.family} ${addr}:${l.port}${l.ssl ? ' ssl' : ''}${l.synthetic ? ' (default)' : ''}`;
}

/** One `return`: { code, target } (target null when it answers without a redirect: 404, 444, 200 'text'). */
function returnOf(args) {
    if (!args.length) return null;
    if (/^\d{3}$/.test(args[0])) {
        const code = Number(args[0]);
        return { code, target: REDIRECT_CODES.has(code) && args[1] != null ? args[1] : null };
    }
    return { code: 302, target: args[0] };   // `return URL;` is nginx's 302
}

/** One `rewrite` that answers a redirect (an absolute replacement, or the redirect/permanent flag), else null. */
function rewriteOf(args) {
    const [regex, repl, flag] = args;
    if (repl == null) return null;
    if (!/^(?:https?:\/\/|\$scheme)/.test(repl) && flag !== 'redirect' && flag !== 'permanent') return null;
    return { code: flag === 'permanent' ? 301 : 302, target: repl, catchAll: CATCH_ALL.has(regex) };
}

/** Does this level serve content itself (a *_pass, root or alias here, or in an `if`/`limit_except` it holds)? */
/** One `error_page` that answers a redirect: { codes, code, target }, else null. */
function errorPageOf(args) {
    const target = args[args.length - 1];
    if (args.length < 2 || !target || target.startsWith('/') || target.startsWith('@')) return null;
    const over = args.find((a) => /^=\d*$/.test(a));
    const code = over && REDIRECT_CODES.has(Number(over.slice(1))) ? Number(over.slice(1)) : 302;
    return { codes: args.filter((a) => /^\d{3}$/.test(a)), code, target };
}

/** A regex location that matches every URI (`~ ^/`, `~* .*`, `~^/(.*)$`): it answers before `location /` does. */
const regexCatchAll = (route) => { const m = String(route).match(/^~\*?\s*(.+)$/); return !!m && CATCH_ALL.has(m[1]); };

const servesHere = (dirs) => dirs.some((d) => (d.children
    ? (d.name === 'if' || d.name === 'limit_except') && servesHere(d.children)
    : SERVE_DIRECTIVES.has(d.name)));

/**
 * The rewrite-phase answers of one level (a server, a location or an `if`), in nginx's order: every 30x return and
 * redirecting rewrite goes to out, and the level's terminal answer (its first unconditional return or catch-all
 * rewrite: nginx stops there) is returned. A redirect inside an `if`, or a rewrite whose regex does not match every
 * URI, is conditional; one after the terminal answer, or under an inert level, is inert.
 */
function levelAnswers(dirs, route, { conditional, inert, out }) {
    const sub = (more) => (route === '*' ? more : `${route} ${more}`);
    let terminal = null;
    for (const d of dirs) {
        const dead = inert || !!terminal;
        if (d.name === 'return' && !d.children) {
            const r = returnOf(d.args);
            if (!r) continue;
            const entry = r.target != null ? { route, code: r.code, target: r.target, front: false, inert: dead, conditional } : null;
            if (entry) out.push(entry);
            if (!terminal) terminal = { code: r.code, entry };
        } else if (d.name === 'rewrite' && !d.children) {
            const r = rewriteOf(d.args);
            if (!r) continue;
            const entry = { route: r.catchAll ? route : sub(`rewrite ${d.args[0]}`), code: r.code, target: r.target, front: false, inert: dead, conditional: conditional || !r.catchAll };
            out.push(entry);
            if (r.catchAll && !terminal) terminal = { code: r.code, entry };
        } else if (d.name === 'if' && d.children) {
            levelAnswers(d.children, sub(`if ${d.args.join(' ')}`), { conditional: true, inert: dead, out });
        } else if (d.name === 'error_page' && !d.children) {
            // `error_page 404 https://x/;` answers an error with a redirect (a 302, or the =30x it names); a URI
            // that begins with '/' or '@' is an internal redirect instead. The error may come from this level's
            // own return, so only an inert level makes it inert.
            const r = errorPageOf(d.args);
            if (r) out.push({ route: sub(`error_page ${r.codes.join(' ')}`), code: r.code, target: r.target, front: false, inert: !!inert, conditional: true });
        }
    }
    return terminal;
}

const ACME = /\/\.well-known\/acme-challenge\/?$/;

/**
 * A location and the ones nested in it: their redirects go to out (route is the location's own match), and it
 * returns { route, terminal, serves }. A location serves when it (or one nested in it) passes, has its own root or
 * alias, or answers nothing itself while the server has a root it inherits. The acme-challenge location is skipped.
 */
function locationOf(d, { inert, root, out }) {
    const route = d.args.join(' ');
    // The acme-challenge location never makes a host a served site, but a redirect in it is still a redirect.
    const terminal = levelAnswers(d.children, route, { conditional: false, inert, out });
    let serves = !terminal && servesHere(d.children);
    for (const n of d.children.filter((c) => c.name === 'location' && c.children)) {
        const inner = locationOf(n, { inert, root, out });
        if (inner && inner.serves) serves = true;
    }
    if (ACME.test(route)) return null;
    if (!terminal && !servesHere(d.children) && root) serves = true;
    return { route, terminal, serves };
}

/**
 * The server blocks of one nginx file: { file, line, names, listens, ports, tls, certs, served, redirects, redirect },
 * read the way nginx reads it (parseConf). names are every server_name directive's names. line is where the block
 * opens, so two blocks with the same listeners keep apart in any order. A block without a listen directive gets
 * nginx's implicit `*:80`, marked synthetic. certs lists every ssl_certificate (an RSA and an ECDSA pair are two) as
 * { path, lineage }. redirects are every 30x the block can answer, each with its route ('*' for the server level,
 * else the location's own match; an `if` or a rewrite that matches only some URIs adds its condition and is
 * conditional), code, raw target, front (it is the block's whole-host answer) and inert (it is never reached: a
 * server-level return or catch-all rewrite answers before every location, and an answer after a level's first
 * one is dead). A `return URL;` is a 302, and a rewrite to an absolute URL or with redirect/permanent is a redirect.
 * redirect is the front target (server-level, else `location /`, else `location = /`) when the block serves nothing
 * itself (a whole-host redirect), or null. A server root serves only what no location answers for itself.
 */
function parseVhosts(text, file) {
    const out = [];
    const walk = (dirs) => { for (const d of dirs) if (d.children) { if (d.name === 'server') out.push(d); else if (d.name !== 'stream' && d.name !== 'mail') walk(d.children); } };
    walk(parseConf(text));
    return out.map((block) => {
        const dirs = block.children;
        const plain = (name) => dirs.filter((d) => d.name === name && !d.children);
        const names = uniqOrdered(plain('server_name').flatMap((d) => d.args).map((n) => n.toLowerCase()));
        const listens = plain('listen').map((d) => parseListen(d.args.join(' ')));
        if (!listens.length) listens.push({ family: 'ipv4', address: '*', port: 80, ssl: false, synthetic: true });
        const ports = uniqSorted(listens.map((l) => l.port).filter((p) => p != null)).map(Number).sort((a, b) => a - b);
        const tls = listens.some((l) => l.ssl) || plain('ssl').some((d) => d.args[0] === 'on');
        const certs = plain('ssl_certificate').filter((d) => d.args[0]).map((d) => d.args[0])
            .map((p) => ({ path: p, lineage: (p.match(/^\/etc\/letsencrypt\/live\/([^/]+)\//) || [])[1] || null }));
        const redirects = [];
        const serverTerminal = levelAnswers(dirs, '*', { conditional: false, inert: false, out: redirects });
        const root = plain('root').length > 0 || plain('alias').length > 0;
        const locations = dirs.filter((d) => d.name === 'location' && d.children)
            .map((d) => locationOf(d, { inert: !!serverTerminal, root, out: redirects })).filter(Boolean);
        const catchAll = locations.some((l) => l.route === '/' || l.route === '^~ /' || regexCatchAll(l.route));
        const served = !serverTerminal && (locations.some((l) => l.serves) || (root && !catchAll) || servesHere(dirs.filter((d) => d.children)));
        const frontOf = (route) => { const l = locations.find((x) => x.route === route); return l && l.terminal ? l.terminal.entry : null; };
        // nginx's order for the whole host: `^~ /` stops the regex search, else a regex that matches every URI
        // answers before `location /`; `= /` is only the front page.
        const regexAll = locations.find((l) => regexCatchAll(l.route));
        const front = serverTerminal ? serverTerminal.entry
            : (frontOf('^~ /') || (regexAll && regexAll.terminal ? regexAll.terminal.entry : null) || frontOf('/') || frontOf('= /'));
        if (front && !served) front.front = true;
        return { file, line: block.line, names, listens, ports, tls, certs, served, redirects, redirect: front && !served ? front.target : null };
    });
}

// One nginx variable, written `$name` or `${name}`.
const VAR = (names) => new RegExp(`\\$(?:\\{(?:${names})\\}|(?:${names})\\b)`, 'g');
// The variables that always begin a path ('/') or a query ('?'): they end a host, never extend it.
const PATH_VARS = VAR('request_uri|uri|document_uri');

/**
 * A redirect target as the client reads it on `name`: $scheme, $host and $http_host filled in, $server_name with the
 * block's first name (nginx's, not the one asked for), and a relative (`/path`, `$request_uri`) or scheme-relative
 * (`//host/path`) target resolved against the listener's own origin. to is the host it lands on, or null when no
 * host can be read: a variable inside the host (`https://a.test$arg_x` can land on a.test.anything) or a target that
 * is a variable (`$arg_next` can be any URL).
 */
function resolveTarget(raw, name, scheme, primary = name) {
    const target = raw.replace(VAR('scheme'), scheme).replace(VAR('server_name'), primary).replace(VAR('host|http_host'), name);
    const probe = target.replace(PATH_VARS, '/').replace(VAR('is_args'), '?');
    const abs = probe.match(/^([a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i);
    if (abs) {
        const relative = !abs[1];
        if (abs[2].includes('$')) return { target, to: null, relative };
        try { return { target, to: new URL((relative ? `${scheme}:` : '') + probe.replace(/\$\{?\w+\}?/g, '')).hostname.toLowerCase(), relative }; } catch { return { target, to: null, relative }; }
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(probe)) { try { return { target, to: new URL(probe).hostname.toLowerCase(), relative: false }; } catch { return { target, to: null, relative: false }; } }
    if (probe.startsWith('$')) return { target, to: null, relative: true };
    return { target, to: name, relative: true };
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

/**
 * A certificate lineage may only be the name's own or its parent's (a wildcard reaches one label down, no further).
 * certbot names a lineage it issued again `<name>-0001`, `-0002`, …: that is still the name's own directory.
 */
const certFits = (name, lineage) => {
    const base = String(lineage || '').replace(/-\d{4}$/, '');
    return !!base && (name === base || name.slice(name.indexOf('.') + 1) === base);
};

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
        // A manifest that lists one domain twice is one claim, not two.
        const claims = [...new Map(r.claims.map((c) => [`${c.kind}:${c.id}`, c])).values()]
            .sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));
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
    // A wildcard is no host of its own, but what it serves must still be owned: `*.x` and `.x` are x's subdomains
    // (`.x` is x itself as well), `x.*` is x under any zone. A regex name (`~…`) and the catch-all `_` say nothing.
    // A block with no host of its own (only wildcards under an owned zone, a regex, `_` or no name) still answers
    // for owned hosts, so its redirects are checked too: $host is then whichever host was asked for.
    const patternOnly = [];
    for (const v of vhosts) {
        let named = false; let outsideAll = v.names.length > 0;
        for (const raw of v.names) {
            if (raw === '_' || raw === '' || raw.startsWith('~')) { outsideAll = false; continue; }
            const outside = () => problems.push(`${raw}: a vhost in ${v.file} for a host outside the owned zones`);
            if (raw.endsWith('.*')) { outside(); continue; }
            const name = raw.replace(/^\*?\./, '');
            if (name !== raw && (!name || name.includes('*') || !owned(name))) { outside(); continue; }
            outsideAll = false;
            if (raw.startsWith('*')) continue;
            if (!owned(name)) outside();
            named = true;
            if (!blocksOf.has(name)) blocksOf.set(name, []);
            if (!blocksOf.get(name).includes(v)) blocksOf.get(name).push(v);
        }
        if (!named && !outsideAll) patternOnly.push(v);
    }
    /** A problem for one redirect a block answers on name ($host), or null when it stays on the network. */
    const offNetwork = (label, name, v, rd, to) => {
        if (rd.inert || to === name) return null;   // never reached, or http → https / a path on the same name
        const where = rd.route === '*' ? '' : `${rd.route} `;
        if (to === null) return `${label}: ${v.file} redirects ${where}to ${rd.target}, a host this checkout cannot read`;
        if (!owned(to)) return `${label}: ${v.file} redirects ${where}off the network to ${rd.target}`;
        return null;
    };
    const ASKED = 'asked-for-host.invalid';   // stands for $host in a block that has no name of its own
    for (const v of patternOnly) {
        const label = v.names.length ? v.names.join(' ') : '(no server_name)';
        for (const rd of v.redirects) {
            const { to } = resolveTarget(rd.target, ASKED, v.tls ? 'https' : 'http', v.names[0] || '');
            const p = offNetwork(label, ASKED, v, rd, to);
            if (p) problems.push(p);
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
                const { target, to, relative } = resolveTarget(rd.target, name, scheme, v.names[0]);
                const entry = { file: v.file, line: v.line || null, scheme, listen, ports: v.ports, route: rd.route, code: rd.code, target, to, relative, inert: !!rd.inert, conditional: !!rd.conditional };
                r.redirects.push(entry);
                if (rd.front && !v.served) answer = entry;
                const p = offNetwork(name, name, v, rd, to);
                if (p) problems.push(p);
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
    // exitCode, not exit(): stdout into a pipe (`--json | jq`) is written in the background, and exit() cut it at 64 KiB.
    process.exitCode = inv.problems.length ? 1 : 0;
}

module.exports = { ROLES, parseListen, listenerId, resolveTarget, parseVhosts, buildInventory, localInventory };
