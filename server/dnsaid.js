'use strict';
/**
 * DNS for AI Discovery (draft-mozleywilliams-dawn-dnsaid-00): the conventional
 * _index._agents name points to a real HTTPS registry; exact leaf names resolve
 * separately. _agents is an OpenVibe convenience alias, not a wildcard.
 * Use RFC 9460 SvcParams for transport. The Common draft's proto/path keys have
 * no assigned SVCB numbers; publish their DNS-SD TXT form instead of making up
 * mandatory keys. Registry payloads are outside the DNS-AID draft.
 */
const { isIP } = require('node:net');

const REGISTRY_PATH = '/api/v1/registry/dns-aid';
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const FQDN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
// Preserve case and '/' without allowing a raw comma, quote or backslash to change the list.
const ALPN_RE = /^(?:[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]){1,255}$/;
const PROTOCOL_RE = /^[A-Za-z][A-Za-z0-9-]*$/;
const PATH_RE = /^\/(?:[A-Za-z0-9._~!$&'()*+,;=:@%\-]+(?:\/[A-Za-z0-9._~!$&'()*+,;=:@%\-]*)*)?$/;
const BAD_ESCAPE = /%(?![0-9a-f]{2})/i;

function cleanZone(zone) {
    if (typeof zone !== 'string') throw new TypeError('dnsaid: invalid zone');
    const z = zone.trim().replace(/\.$/, '').toLowerCase();
    if (!FQDN_RE.test(z) || isIP(z)) throw new TypeError('dnsaid: invalid zone');
    return z;
}

/** Wire-format length of a dotted name (each label length-prefixed, root null byte). */
function wireOctets(name) {
    const labels = String(name).replace(/\.$/, '');
    return labels ? labels.split('.').reduce((n, label) => n + Buffer.byteLength(label, 'utf8') + 1, 1) : 1;
}

function checkNameLength(name, what) {
    const octets = wireOctets(name);
    if (octets > 255) throw new TypeError('dnsaid: ' + what + ' name too long (' + octets + ' octets > 255)');
}

function quoteTXT(text) {
    return '"' + Array.from(Buffer.from(text, 'utf8'), (b) => {
        if (b === 34 || b === 92) return '\\' + String.fromCharCode(b);
        if (b < 32 || b > 126) return '\\' + String(b).padStart(3, '0');
        return String.fromCharCode(b);
    }).join('') + '"';
}

/** Master-file TXT strings for one logical value; split before escaping. */
function txtSegments(text) {
    const chunks = [];
    let chunk = '';
    let bytes = 0;
    // Don't split a UTF-8 scalar or a percent-escaped octet. Each DNS master-file
    // escape is emitted after splitting, so it always stays inside one string.
    for (const [atom] of String(text).matchAll(/%[0-9a-f]{2}|./gisu)) {
        const size = Buffer.byteLength(atom, 'utf8');
        if (bytes + size > 255) { chunks.push(chunk); chunk = ''; bytes = 0; }
        chunk += atom;
        bytes += size;
    }
    chunks.push(chunk);
    return chunks.map(quoteTXT).join(' ');
}

function cleanLabel(value, what) {
    const label = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!LABEL_RE.test(label)) throw new TypeError('dnsaid: invalid ' + what);
    return label;
}

function cleanEndpoint(ep) {
    if (!ep || typeof ep !== 'object' || Array.isArray(ep)) throw new TypeError('dnsaid: endpoint must be an object');
    const name = cleanLabel(ep.name, 'endpoint name');
    const service = ep.service === undefined ? name : cleanLabel(ep.service, 'service');
    if (Buffer.byteLength('_' + service, 'utf8') > 63) throw new TypeError('dnsaid: invalid service (the _<service> label exceeds 63 octets)');
    const target = typeof ep.target === 'string' ? ep.target.trim().replace(/\.$/, '').toLowerCase() : '';
    if (!FQDN_RE.test(target) || isIP(target)) throw new TypeError('dnsaid: invalid target');
    const port = ep.port === undefined ? 443 : ep.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('dnsaid: invalid port');
    if (!Array.isArray(ep.alpn) || !ep.alpn.length) throw new TypeError('dnsaid: invalid alpn for ' + name);
    const alpn = Array.from(ep.alpn, (a) => {
        if (typeof a !== 'string' || !ALPN_RE.test(a)) throw new TypeError('dnsaid: invalid alpn for ' + name);
        return a;
    });
    if (new Set(alpn).size !== alpn.length) throw new TypeError('dnsaid: duplicate alpn for ' + name);

    const path = ep.path === undefined ? null : ep.path;
    if (ep.path !== undefined && (typeof path !== 'string' || path.length > 250 || !PATH_RE.test(path)
        || BAD_ESCAPE.test(path) || path.split('/').some((p) => /^\.{1,2}$/.test(p.replace(/%2e/gi, '.'))))) {
        throw new TypeError('dnsaid: invalid path for ' + name);
    }
    const protocol = ep.protocol === undefined ? (service === 'mcp' ? 'mcp' : null) : ep.protocol;
    if ((protocol !== null || ep.protocol !== undefined)
        && (typeof protocol !== 'string' || protocol.length > 249 || !PROTOCOL_RE.test(protocol))) {
        throw new TypeError('dnsaid: invalid protocol for ' + name);
    }
    if (service === 'mcp' && protocol !== 'mcp') throw new TypeError('dnsaid: invalid protocol for MCP service ' + name);
    if (protocol && protocol.toLowerCase() === 'mcp' && !path) throw new TypeError('dnsaid: MCP path is required for ' + name);
    return { name, service, target, port, alpn, path, protocol };
}

const binding = (ep) => '1 ' + ep.target + '. alpn="' + ep.alpn.join(',') + '" port=' + ep.port + ' mandatory=alpn,port';
function metadata({ protocol, path }) {
    const fields = ['txtvers=1'];
    if (protocol !== null && protocol !== undefined) fields.push('proto=' + protocol);
    if (path !== null && path !== undefined) fields.push('path=' + path);
    // RFC 6763 section 6: one key=value per character-string, not one free-form payload.
    // Each field is split (before escaping) into <=255-octet character-strings: a long or
    // multibyte path/protocol must not emit a single over-limit string.
    return fields.flatMap((f) => txtSegments(f)).join(' ');
}

function buildZone(zone, endpoints, { registry } = {}) {
    const z = cleanZone(zone);
    if (!Array.isArray(endpoints) || !endpoints.length) throw new TypeError('dnsaid: at least one endpoint is required');
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) throw new TypeError('dnsaid: an explicit registry is required');
    const registryEndpoint = cleanEndpoint({ name: 'index', target: registry.target, alpn: registry.alpn, port: registry.port });
    const parent = '_agents.' + z;
    const index = '_index.' + parent;
    checkNameLength(parent, 'pointer');
    checkNameLength(index, 'index');
    const clean = Array.from(endpoints, cleanEndpoint).map((ep) => ({ ...ep, owner: ep.name + '._' + ep.service + '.' + parent }))
        .sort((a, b) => a.owner.localeCompare(b.owner));
    const records = [{ name: parent, type: 'SVCB', value: '0 ' + index + '.' }];
    const seen = new Set();
    for (const ep of clean) {
        checkNameLength(ep.owner, 'leaf');
        if (seen.has(ep.owner)) throw new TypeError('dnsaid: duplicate endpoint ' + ep.owner);
        seen.add(ep.owner);
        records.push({ name: ep.owner, type: 'SVCB', value: binding(ep) });
        if (ep.path || ep.protocol) records.push({ name: ep.owner, type: 'TXT', value: metadata(ep) });
    }
    records.push({ name: index, type: 'SVCB', value: binding(registryEndpoint) });
    records.push({ name: index, type: 'TXT', value: metadata({ path: REGISTRY_PATH }) });
    return {
        records,
        registryEndpoint,
        catalog: { version: 1, zone: z, entries: clean.map(({ name, service, owner }) => ({ name, service, owner })) },
    };
}

function dnsAidRecords(zone, endpoints, options) {
    return buildZone(zone, endpoints, options).records;
}

function zoneText(zone, endpoints, options) {
    return dnsAidRecords(zone, endpoints, options).map((r) => r.name + '. ' + r.type + ' ' + r.value).join('\n') + '\n';
}

// The public registry and zone text use the same explicitly approved input.
function mountDnsAidRegistry(app, json, log = console) {
    if (!json) return false;
    let published;
    try {
        const { zone, endpoints, registry } = JSON.parse(json);
        published = buildZone(zone, endpoints, { registry });
    } catch {
        // A bad optional registry must not prevent Network starting or echo config.
        log.warn('[DNS-AID] Invalid NETWORK_DNSAID_REGISTRY_JSON; registry not mounted');
        return false;
    }
    const { registryEndpoint, catalog } = published;
    app.get(REGISTRY_PATH, (req, res, next) => {
        const host = String(req.headers.host || '').split(':')[0].toLowerCase();
        if (host !== registryEndpoint.target) return next();
        return res.set('Cache-Control', 'public, max-age=300').json(catalog);
    });
    return true;
}

module.exports = { dnsAidRecords, zoneText, cleanZone, wireOctets, txtSegments, mountDnsAidRegistry, REGISTRY_PATH };
