'use strict';
/**
 * DNS-AID records generator (plan-agent-web-1220 item 16, design §7): from one zone's agent/MCP
 * endpoints, the SVCB records Diagnostics reads over DoH — one leaf per endpoint under
 * `_agents.<zone>`, plus the `_index._agents.<zone>` TXT index naming them. Publication stays with
 * the DNS runbook (Step 5/6); this module only renders records nobody can hand-edit inconsistently.
 *
 *   const { dnsAidRecords } = require('./dnsaid');
 *   dnsAidRecords('openvibe.network', [
 *       { name: 'agent', target: 'openvibe.network', alpn: ['h2'] },
 *       { name: 'mcp', target: 'openvibe.network', port: 8443 },
 *   ]);
 *   // [ { name: 'agent._agents.openvibe.network', type: 'SVCB',
 *   //     value: '1 openvibe.network. alpn="h2"' }, ...,
 *   //   { name: '_index._agents.openvibe.network', type: 'TXT', value: '"v=1 agent,mcp"' } ]
 *
 * Names are DNS labels; targets are FQDNs (a trailing dot is added). Invalid endpoints are caller
 * errors and throw — a generator that silently drops an endpoint would publish a zone that lies.
 */

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const FQDN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const ALPN_RE = /^[a-z0-9][a-z0-9._-]{0,30}$/i;

function cleanZone(zone) {
    const z = String(zone || '').trim().replace(/\.$/, '').toLowerCase();
    if (!FQDN_RE.test(z)) throw new TypeError(`dnsaid: invalid zone ${JSON.stringify(zone)}`);
    return z;
}

function cleanEndpoint(ep) {
    if (!ep || typeof ep !== 'object') throw new TypeError('dnsaid: endpoint must be an object');
    const name = String(ep.name || '').trim().toLowerCase();
    if (!LABEL_RE.test(name) || name === '_index') throw new TypeError(`dnsaid: invalid endpoint name ${JSON.stringify(ep.name)}`);
    const target = String(ep.target || '').trim().replace(/\.$/, '').toLowerCase();
    if (!FQDN_RE.test(target)) throw new TypeError(`dnsaid: invalid target ${JSON.stringify(ep.target)}`);
    const port = ep.port == null ? null : Number(ep.port);
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
        throw new TypeError(`dnsaid: invalid port ${JSON.stringify(ep.port)}`);
    }
    const alpn = ep.alpn == null ? [] : [...ep.alpn].map((a) => String(a).trim().toLowerCase());
    if (!alpn.length || alpn.some((a) => !ALPN_RE.test(a))) {
        throw new TypeError(`dnsaid: invalid alpn for endpoint ${name}`);
    }
    return { name, target, port, alpn };
}

/** The records for one zone's endpoints, sorted by endpoint name, index last. */
function dnsAidRecords(zone, endpoints) {
    const z = cleanZone(zone);
    if (!Array.isArray(endpoints) || !endpoints.length) throw new TypeError('dnsaid: at least one endpoint is required');
    const clean = endpoints.map(cleanEndpoint).sort((a, b) => a.name.localeCompare(b.name));
    const seen = new Set();
    for (const ep of clean) {
        if (seen.has(ep.name)) throw new TypeError(`dnsaid: duplicate endpoint ${ep.name}`);
        seen.add(ep.name);
    }
    const records = clean.map((ep) => {
        const params = [`alpn="${ep.alpn.join(',')}"`];
        if (ep.port !== null && ep.port !== 443) params.push(`port=${ep.port}`);
        return {
            name: `${ep.name}._agents.${z}`,
            type: 'SVCB',
            value: `1 ${ep.target}. ${params.join(' ')}`,
        };
    });
    records.push({
        name: `_index._agents.${z}`,
        type: 'TXT',
        value: `"v=1 ${clean.map((ep) => ep.name).join(',')}"`,
    });
    return records;
}

/** Zone-file text for the records: one `name. TYPE value` line each, index last. */
function zoneText(zone, endpoints) {
    return dnsAidRecords(zone, endpoints)
        .map((r) => `${r.name}. ${r.type} ${r.value}`)
        .join('\n') + '\n';
}

module.exports = { dnsAidRecords, zoneText, cleanZone };
