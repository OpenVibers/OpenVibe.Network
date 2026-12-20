'use strict';
/**
 * DNS-AID records generator (plan-agent-web-1220 item 16, design §7; draft-mozleywilliams-dnsop-dnsaid):
 * from one zone's agent/MCP endpoints, the records Diagnostics discovers over DoH:
 *
 *   _agents.<zone>                       SVCB 0 _index._agents.<zone>.            (registry pointer)
 *   <agent>._<service>._agents.<zone>    SVCB 1 <target>. alpn="…" port=… mandatory=alpn,port[,key65001,key65002]
 *                                            (+ key65001="proto=…" / key65002="path=…" when advertised)
 *   _index._agents.<zone>                SVCB 1 <primary target>. …               (alias follow-up lands here)
 *   _index._agents.<zone>                TXT  "v=1 <agent>._<service>,…"          (the index)
 *
 * Discovery end to end: query the parent `_agents.<zone>` SVCB — the AliasMode pointer a parent
 * query can actually return — follow it to `_index._agents.<zone>`, read the TXT index of leaf
 * owner names, then read each leaf's SVCB (and its companion TXT for protocol/path). Publication
 * stays with the DNS runbook (Network#1559); this module only renders records nobody can
 * hand-edit inconsistently.
 *
 *   const { dnsAidRecords } = require('./dnsaid');
 *   dnsAidRecords('openvibe.network', [
 *       { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
 *       { name: 'svc-a', service: 'mcp', target: 'svc.example.net', alpn: ['h2'], path: '/mcp', protocol: 'mcp' },
 *   ]);
 *
 * The leaf is `<name>._<service>._agents.…`; an endpoint without `service` advertises under its
 * own name as the service, so the legacy `{name:'mcp'}` leaf is `mcp._mcp._agents.…`. Names, targets, ports, ALPN ids, paths and
 * protocols are type-checked strictly (no coercion: a boolean port or a scalar ALPN is a caller
 * error, not port 1 or "h,2"), ALPN ids are preserved exactly (case included, `http/1.1` is a
 * legal id), and every final owner name plus TXT segment is length-validated/octet-split.
 * Invalid endpoints throw — a generator that silently drops one would publish a lying zone.
 */

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const FQDN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
// RFC 7301 ALPN ids are length-prefixed octet strings; in SVCB presentation an id may not carry
// the list separator, the quoting character, or non-printable bytes. '/' and mixed case are legal.
const ALPN_RE = /^(?:[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]){1,255}$/;
const PROTOCOL_RE = /^[A-Za-z0-9][A-Za-z0-9.+\/-]*$/;

function cleanZone(zone) {
    if (typeof zone !== 'string') throw new TypeError(`dnsaid: invalid zone ${JSON.stringify(zone)}`);
    const z = zone.trim().replace(/\.$/, '').toLowerCase();
    if (!FQDN_RE.test(z)) throw new TypeError(`dnsaid: invalid zone ${JSON.stringify(zone)}`);
    return z;
}

/** Wire-format length of a dotted name (each label length-prefixed, root null byte): at most 255. */
function wireOctets(name) {
    return String(name).split('.').reduce((n, label) => n + Buffer.byteLength(label, 'utf8') + 1, 1);
}

function checkNameLength(name, what) {
    if (wireOctets(name) > 255) {
        throw new TypeError(`dnsaid: ${what} name too long (${wireOctets(name)} octets > 255): ${name.slice(0, 40)}…`);
    }
}

/** Zone-file TXT presentation: character-strings of at most 255 octets each, space-separated. */
function txtSegments(text) {
    const chunks = [];
    let rest = String(text);
    while (Buffer.byteLength(rest, 'utf8') > 255) {
        let cut = 255;
        while (cut > 0 && (rest.charCodeAt(cut) & 0xc0) === 0x80) cut--; // never split a UTF-8 sequence (names here are ASCII; be exact anyway)
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    chunks.push(rest);
    return chunks.map((c) => `"${c}"`).join(' ');
}

function cleanLabel(value, what) {
    if (typeof value !== 'string') throw new TypeError(`dnsaid: invalid ${what} ${JSON.stringify(value)}`);
    const label = value.trim().toLowerCase();
    if (!LABEL_RE.test(label)) throw new TypeError(`dnsaid: invalid ${what} ${JSON.stringify(value)}`);
    return label;
}

function cleanEndpoint(ep) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) throw new TypeError('dnsaid: endpoint must be an object');
    const name = cleanLabel(ep.name, 'endpoint name');
    if (name === '_index') throw new TypeError(`dnsaid: invalid endpoint name ${JSON.stringify(ep.name)}`);
    const service = ep.service == null ? name : cleanLabel(ep.service, 'service');
    if (Buffer.byteLength(`_${service}`, 'utf8') > 63) {
        throw new TypeError(`dnsaid: invalid service ${JSON.stringify(ep.service)} (the _<service> label exceeds 63 octets)`);
    }
    if (typeof ep.target !== 'string') throw new TypeError(`dnsaid: invalid target ${JSON.stringify(ep.target)}`);
    const target = ep.target.trim().replace(/\.$/, '').toLowerCase();
    if (!FQDN_RE.test(target)) throw new TypeError(`dnsaid: invalid target ${JSON.stringify(ep.target)}`);
    let port = null;
    if (ep.port != null) {
        if (typeof ep.port !== 'number' || !Number.isInteger(ep.port) || ep.port < 1 || ep.port > 65535) {
            throw new TypeError(`dnsaid: invalid port ${JSON.stringify(ep.port)}`);
        }
        port = ep.port;
    }
    if (!Array.isArray(ep.alpn) || !ep.alpn.length) throw new TypeError(`dnsaid: invalid alpn for endpoint ${name}`);
    const alpn = ep.alpn.map((a) => {
        if (typeof a !== 'string' || !ALPN_RE.test(a)) throw new TypeError(`dnsaid: invalid alpn for endpoint ${name}`);
        return a;
    });
    let path = null;
    if (ep.path != null) {
        if (typeof ep.path !== 'string' || !ep.path.startsWith('/')
            || !/^[\x21-\x7e]+$/.test(ep.path) || /["\\]/.test(ep.path)
            || Buffer.byteLength(ep.path, 'utf8') > 255) {
            throw new TypeError(`dnsaid: invalid path for endpoint ${name}`);
        }
        path = ep.path;
    }
    let protocol = null;
    if (ep.protocol != null) {
        if (typeof ep.protocol !== 'string' || !PROTOCOL_RE.test(ep.protocol)) {
            throw new TypeError(`dnsaid: invalid protocol for endpoint ${name}`);
        }
        protocol = ep.protocol;
    }
    return { name, service, target, port, alpn, path, protocol };
}

/** The records for one zone's endpoints: pointer first, sorted leaves (companion TXT after its
 *  leaf), index last. */
function dnsAidRecords(zone, endpoints) {
    const z = cleanZone(zone);
    if (!Array.isArray(endpoints) || !endpoints.length) throw new TypeError('dnsaid: at least one endpoint is required');
    const clean = endpoints.map(cleanEndpoint).sort((a, b) => `${a.name}._${a.service}`.localeCompare(`${b.name}._${b.service}`));
    const seen = new Set();
    for (const ep of clean) {
        const key = `${ep.name}._${ep.service}`;
        if (seen.has(key)) throw new TypeError(`dnsaid: duplicate endpoint ${key}`);
        seen.add(key);
    }
    const parent = `_agents.${z}`;
    const indexName = `_index._agents.${z}`;
    checkNameLength(parent, 'pointer');
    checkNameLength(indexName, 'index');
    const records = [
        // The registry pointer: a parent query at _agents.<zone> returns this AliasMode and the
        // client follows it to the index — child leaves are never answers to the parent query.
        { name: parent, type: 'SVCB', value: `0 ${indexName}.` },
    ];
    for (const ep of clean) {
        const leaf = `${ep.name}._${ep.service}._agents.${z}`;
        checkNameLength(leaf, 'leaf');
        const port = ep.port == null ? 443 : ep.port;
        const extraKeys = [];
        if (ep.protocol != null) extraKeys.push(`key65001="proto=${ep.protocol}"`);
        if (ep.path != null) extraKeys.push(`key65002="path=${ep.path}"`);
        const mandatory = ['alpn', 'port', ...(ep.protocol != null ? ['key65001'] : []), ...(ep.path != null ? ['key65002'] : [])];
        records.push({
            name: leaf,
            type: 'SVCB',
            value: `1 ${ep.target}. alpn="${ep.alpn.join(',')}" port=${port} mandatory=${mandatory.join(',')}${extraKeys.length ? ` ${extraKeys.join(' ')}` : ''}`,
        });
    }
    const primary = clean[0];
    records.push({
        name: indexName,
        type: 'SVCB',
        value: `1 ${primary.target}. alpn="${primary.alpn.join(',')}" port=${primary.port == null ? 443 : primary.port} mandatory=alpn,port`,
    });
    records.push({
        name: indexName,
        type: 'TXT',
        value: txtSegments(`v=1 ${clean.map((ep) => `${ep.name}._${ep.service}`).join(',')}`),
    });
    return records;
}

/** Zone-file text for the records: one `name. TYPE value` line each, pointer first, index last. */
function zoneText(zone, endpoints) {
    return dnsAidRecords(zone, endpoints)
        .map((r) => `${r.name}. ${r.type} ${r.value}`)
        .join('\n') + '\n';
}

module.exports = { dnsAidRecords, zoneText, cleanZone, wireOctets, txtSegments };
