'use strict';
// Hosted agent generators (plan-agent-web item 17, design §8): POST a descriptor, get back the
// well-known files that site should publish — the same shapes our own sites serve from the Shared
// agent layer, generated here so any site, ours or someone else's, can publish identical files
// without Cloudflare. Only real surfaces appear: a relation/file is emitted only when the
// descriptor declares the endpoint behind it (the inventory rule), never a link to a 404.
//
// Intake normalizes ONCE (normalizeDescriptor): the site's home is resolved from home /
// canonical / site, names and every declared endpoint are type- and URL-validated, and the MCP
// url alias is canonicalized — manifest, catalog and cards then render from that one absolute,
// declared-only descriptor. (Before this, a site-only descriptor emitted relative links and no
// catalog anchor, an mcp:{} was advertised in the manifest without any url, the accepted
// mcp.endpoint alias vanished from the manifest, and undeclared llms/sitemap "feeds" appeared
// from Shared's home defaults.)
//
// Browser note: the generated files are static JSON for the site to serve itself, and this
// endpoint is a plain JSON POST — nothing here runs in a browser or needs browser permissions.
// A site that embeds these files from browser code still owes the usual secure-context and
// CORS compliance for the surfaces it advertises; that is the publishing site's concern, not
// the generator's.
const express = require('express');
const { domainToASCII } = require('node:url');
const { isIP } = require('node:net');
const { agentManifest } = require('openvibe-shared/agent-layer');
const { mcpCard: servedMcpCard } = require('openvibe-shared/agent-hospitality');

const bad = (message) => { const err = new Error(message); err.status = 400; return err; };
const abs = (home, value) => new URL(value, home).href;
// A declared endpoint must land on http(s): absolutizing alone happily passes ftp:, javascript:
// and friends through into the manifest (and a blank/whitespace value resolves to the homepage).
// Like the home, it must not embed credentials: the site publishes these files as they are.
function assertHttp(url, what) {
    const { protocol, username, password } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') throw bad(`${what} must be an http(s) URL or path`);
    if (username || password) throw bad(`${what} must not embed a username or password`);
}

// A2A gRPC interfaces are addressed as "hostname:port" (AgentInterface.url), not as a URL.
const GRPC_ADDRESS = /^(\[[0-9a-f:.]+\]|[^\s/?#@:[\]\\%]+):(\d{1,5})$/i;
const CAPABILITY_FLAGS = ['streaming', 'pushNotifications', 'stateTransitionHistory', 'extendedAgentCard'];
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const PROTOCOL_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?$/;
const dnsHost = (value) => {
    const host = value.replace(/\.$/, '');
    return host.length <= 253 && host.split('.').every((label) => DNS_LABEL.test(label));
};

function homeUrl(value) {
    const raw = value.trim();
    const invalid = () => bad('descriptor.home (or site) must be a valid http(s) URL or hostname');
    if (/[\s\\]/.test(raw)) throw invalid();
    let url;
    try {
        // WHATWG URL alone repairs missing authorities or accepts paths after an inferred scheme.
        if (/^https?:\/\/[^/?#]+/i.test(raw)) {
            url = new URL(raw);
        } else if (!/[:/?#@%]/.test(raw)) {
            const host = domainToASCII(raw);
            // A public site's shorthand is a DNS hostname, not a relative name or path.
            if (!dnsHost(host) || (!/[.。．｡]/.test(raw) && host !== 'localhost') || (isIP(host) && host !== raw)) throw invalid();
            url = new URL(`https://${host}`);
        }
    } catch {
        throw invalid();
    }
    if (!url || url.username || url.password || !(dnsHost(url.hostname) || url.hostname.startsWith('['))) throw invalid();
    return url;
}

const STRING_ENDPOINTS = ['api', 'openapi', 'docs', 'llms', 'llmsFull', 'sitemap', 'status'];
// Manifest relations Shared defaults from home alone; a hosted descriptor that never declared
// them must not advertise them (fields are stripped from the generated manifest below).
const FEED_FIELDS = ['llms', 'llmsFull', 'sitemap'];

function normalizeDescriptor(descriptor) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) throw bad('descriptor must be an object');
    if (typeof descriptor.name !== 'string' || !descriptor.name.trim()) throw bad('descriptor.name is required');
    const siteRaw = [descriptor.home, descriptor.canonical, descriptor.site].find((v) => typeof v === 'string' && v.trim());
    if (!siteRaw) throw bad('descriptor.home (or site) is required');
    const site = homeUrl(siteRaw);
    const home = site.href;
    // The same canonical hostname feeds both manifest.site and the returned site.
    const d = { ...descriptor, home, site: site.hostname };
    for (const field of ['purpose', 'version']) {
        if (d[field] != null && typeof d[field] !== 'string') throw bad(`descriptor.${field} must be a string`);
    }
    for (const field of STRING_ENDPOINTS) {
        if (d[field] == null) continue;
        if (typeof d[field] !== 'string') throw bad(`descriptor.${field} must be a string URL or path`);
        const value = d[field].trim();
        if (!value) throw bad(`descriptor.${field} must not be blank`);
        let absolute;
        try { absolute = abs(home, value); } catch { throw bad(`descriptor.${field} must be a valid URL or path`); }
        assertHttp(absolute, `descriptor.${field}`);
        d[field] = absolute;
    }
    if (d.mcp != null) {
        if (typeof d.mcp !== 'object' || Array.isArray(d.mcp)) throw bad('descriptor.mcp must be an object');
        const candidates = [d.mcp.url, d.mcp.endpoint].filter((v) => v != null);
        if (candidates.some((v) => typeof v !== 'string')) throw bad('descriptor.mcp.url must be a string URL or path');
        const url = candidates.map((v) => v.trim()).find(Boolean);
        if (!url) throw bad('descriptor.mcp.url (or endpoint) is required when mcp is declared');
        let absolute;
        try { absolute = abs(home, url); } catch { throw bad('descriptor.mcp.url must be a valid URL or path'); }
        assertHttp(absolute, 'descriptor.mcp.url');
        d.mcp = { ...d.mcp, url: absolute };
        delete d.mcp.endpoint; // canonicalized to url above — never advertise the alias twice
        if (d.mcp.transport != null) {
            if (typeof d.mcp.transport !== 'string' || !d.mcp.transport.trim()) throw bad('descriptor.mcp.transport must be a non-blank string');
            d.mcp.transport = d.mcp.transport.trim();
        }
    }
    if (d.agent != null) {
        if (typeof d.agent !== 'object' || Array.isArray(d.agent)) throw bad('descriptor.agent must be an object');
        if (typeof d.agent.url !== 'string' || !d.agent.url.trim()) throw bad('descriptor.agent.url is required when agent is declared');
        const protocolVersion = typeof d.agent.protocolVersion === 'string' ? d.agent.protocolVersion.trim() : '';
        if (!PROTOCOL_VERSION.test(protocolVersion)) throw bad('descriptor.agent.protocolVersion is required (for example, 1.0 or 0.3.0)');
        // One canonical protocolBinding (A2A enum); aliases and casing normalize to it, and the
        // legacy `protocol` field carries the same canonical value (see agentCard).
        let protocol = 'JSONRPC';
        if (d.agent.protocol != null) {
            if (typeof d.agent.protocol !== 'string' || !d.agent.protocol.trim()) throw bad('descriptor.agent.protocol must be a non-blank string');
            protocol = { JSONRPC: 'JSONRPC', GRPC: 'GRPC', 'HTTP+JSON': 'HTTP+JSON', 'HTTP+REST': 'HTTP+JSON' }[d.agent.protocol.trim().toUpperCase()];
            if (!protocol) throw bad('descriptor.agent.protocol must be JSONRPC, GRPC or HTTP+JSON');
        }
        const url = agentAddress(home, d.agent.url.trim(), protocol);
        const capabilities = agentCapabilities(d.agent.capabilities);
        const modes = {};
        for (const f of ['defaultInputModes', 'defaultOutputModes']) {
            if (d.agent[f] == null) continue;
            const value = d.agent[f];
            if (!Array.isArray(value) || !value.length || value.some((m) => typeof m !== 'string' || !m.trim())) {
                throw bad(`descriptor.agent.${f} must be a non-empty array of non-blank media types`);
            }
            modes[f] = value.map((m) => m.trim());
        }
        const skillIds = new Set();
        const skills = d.agent.skills ?? [];
        if (!Array.isArray(skills)) throw bad('descriptor.agent.skills must be an array');
        const cleanSkills = skills.map((skill, i) => {
            const field = `descriptor.agent.skills[${i}]`;
            if (!skill || typeof skill !== 'object' || Array.isArray(skill)) throw bad(`${field} must be an object`);
            const clean = { ...skill };
            for (const f of ['id', 'name', 'description']) {
                if (typeof skill[f] !== 'string' || !skill[f].trim()) throw bad(`${field}.${f} is required`);
                clean[f] = skill[f].trim();
            }
            if (skillIds.has(clean.id)) throw bad(`${field}.id must be unique`);
            skillIds.add(clean.id);
            for (const f of ['tags', 'examples', 'inputModes', 'outputModes']) {
                if (f !== 'tags' && skill[f] == null) continue;
                if (!Array.isArray(skill[f]) || skill[f].some((value) => typeof value !== 'string' || !value.trim())) {
                    throw bad(`${field}.${f} must be an array of non-blank strings`);
                }
                clean[f] = skill[f].map((value) => value.trim());
            }
            return clean;
        });
        d.agent = { ...d.agent, ...modes, url, protocol, protocolVersion, capabilities, skills: cleanSkills };
    }
    return d;
}

// An A2A interface address is checked against its binding: HTTP bindings need an absolute HTTPS
// URL; gRPC also takes the spec's "hostname:port" form (which URL parsing would misread as a
// scheme). Neither may carry credentials.
function agentAddress(home, raw, protocol) {
    const grpc = protocol === 'GRPC' && GRPC_ADDRESS.exec(raw);
    if (grpc) {
        const port = Number(grpc[2]);
        let host;
        try { host = new URL(`https://${grpc[1]}`).hostname; } catch { host = ''; }
        if (!host || !(host.startsWith('[') || dnsHost(host)) || port < 1 || port > 65535) {
            throw bad('descriptor.agent.url for GRPC must be hostname:port or an HTTPS URL');
        }
        return `${host}:${port}`;
    }
    let url;
    try { url = abs(home, raw); } catch { throw bad('descriptor.agent.url must be a valid URL or path'); }
    const endpoint = new URL(url);
    if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) {
        throw bad(protocol === 'GRPC' ? 'descriptor.agent.url for GRPC must be hostname:port or an HTTPS URL'
            : 'descriptor.agent.url must resolve to an HTTPS URL');
    }
    return url;
}

// Declared A2A capabilities are the publisher's to state: kept as given once their types check.
function agentCapabilities(value) {
    if (value == null) return {};
    if (typeof value !== 'object' || Array.isArray(value)) throw bad('descriptor.agent.capabilities must be an object');
    for (const flag of CAPABILITY_FLAGS) {
        if (value[flag] != null && typeof value[flag] !== 'boolean') throw bad(`descriptor.agent.capabilities.${flag} must be a boolean`);
    }
    if (value.extensions != null) {
        if (!Array.isArray(value.extensions) || value.extensions.some((e) => !e || typeof e !== 'object' || Array.isArray(e) || typeof e.uri !== 'string' || !e.uri.trim())) {
            throw bad('descriptor.agent.capabilities.extensions must be an array of objects with a uri');
        }
    }
    return { ...value };
}

// RFC 9727 API Catalog: a linkset over what the (normalized) descriptor really serves. Mirrors the
// Shared agent-layer builder so a hosted-generated catalog matches a self-served one in shape.
// Takes a normalized descriptor (generateFiles normalizes once and passes it down).
function apiCatalog(d) {
    const m = agentManifest(d);
    const metadata = {};
    if (m.openapi) metadata['service-desc'] = [{ href: m.openapi, type: 'application/vnd.oai.openapi+json', title: `${m.name || 'OpenVibe'} API` }];
    if (m.docs) metadata['service-doc'] = [{ href: m.docs, type: 'text/html', title: 'Documentation' }];
    if (d.status) metadata.status = [{ href: d.status, type: 'text/html', title: 'Status' }];
    const homeEntry = { anchor: m.home, self: [{ href: m.home, type: 'text/html' }] };
    // RFC 9727 (Appendix A.1): the description, docs and status describe the API, so they hang on
    // the callable API's anchor; a client looking up that endpoint finds them there. Without a
    // declared API they describe the site and stay on the home anchor.
    if (!m.api) return { linkset: [{ anchor: m.home, ...metadata, self: homeEntry.self }] };
    const apiEntry = { anchor: m.api, ...metadata, self: [{ href: m.api, type: 'application/json', title: `${m.name || 'OpenVibe'} API` }] };
    return { linkset: m.api === m.home ? [apiEntry] : [homeEntry, apiEntry] };
}

// MCP server card (design §3): only for a descriptor that declares an MCP endpoint, and in the
// shape Shared actually serves at /.well-known/mcp.json — a servers[] list (this site's own server
// first, then the network's), not a bespoke serverInfo/transport object no client here speaks.
function mcpCard(d) {
    if (!d.mcp) return null;
    const card = servedMcpCard(d);
    // servedMcpCard always points llms at /llms.txt; a hosted descriptor that never declared an
    // llms surface must not invent one, and a declared custom llms URL wins over the default path.
    if (d.llms) card.llms = d.llms; else delete card.llms;
    return card;
}

// A2A agent card (design §3): only where an A2A transport url is declared. Both interface
// spellings are emitted (supportedInterfaces is the current A2A name; interfaces is the 0.3
// rename) and skills is always present — an empty array when none are declared, since the A2A
// AgentCard requires the field.
function agentCard(d) {
    if (!d.agent) return null;
    const binding = d.agent.protocol || 'JSONRPC';
    const interfaces = [{ url: d.agent.url, protocolBinding: binding, protocolVersion: d.agent.protocolVersion, protocol: binding }];
    return {
        name: d.name,
        description: d.purpose || '',
        version: d.version || '1.0.0',
        supportedInterfaces: interfaces,
        interfaces,
        capabilities: d.agent.capabilities || {},
        defaultInputModes: d.agent.defaultInputModes || ['text/plain'],
        defaultOutputModes: d.agent.defaultOutputModes || ['text/plain'],
        skills: d.agent.skills || [],
    };
}

function generateFiles(descriptor) {
    const d = normalizeDescriptor(descriptor);
    const manifest = agentManifest(d);
    for (const feed of FEED_FIELDS) {
        if (d[feed] == null) delete manifest[feed];
    }
    const files = [
        { path: '/.well-known/agent.json', contentType: 'application/json', body: manifest },
        { path: '/.well-known/api-catalog', contentType: 'application/linkset+json', body: apiCatalog(d) },
    ];
    const mcp = mcpCard(d);
    if (mcp) {
        files.push({ path: '/.well-known/mcp.json', contentType: 'application/json', body: mcp });
        files.push({ path: '/.well-known/mcp/server-card.json', contentType: 'application/json', body: mcp });
    }
    const card = agentCard(d);
    if (card) files.push({ path: '/.well-known/agent-card.json', contentType: 'application/json', body: card });
    return {
        site: manifest.site,
        files: files.map((f) => ({ path: f.path, contentType: f.contentType, body: JSON.stringify(f.body, null, 2) + '\n' })),
    };
}

// The generator owns its body: server/index.js mounts claimBody() at MOUNT ahead of the global
// parsers and skips them for any request it marks. The claim is the same Express mount and route
// as router(), so it matches exactly the paths Express sends to the generator (an extra slash at
// the mount boundary, a trailing slash, any casing) — a hand-written path pattern drifts from that.
const MOUNT = '/api/v1/agent';
const ROUTE = '/generate';
const OWNS_BODY = Symbol('agent-generate owns body');
function claimBody() {
    const r = express.Router();
    r.all(ROUTE, (req, res, next) => { req[OWNS_BODY] = true; next(); });
    return r;
}
const ownsBody = (req) => req[OWNS_BODY] === true;

function router() {
    const r = express.Router();
    // The 64 KiB cap is enforced HERE, and the global 1mb JSON and form parsers skip what
    // claimBody() marked, so neither can run first and widen the cap or turn a form into a
    // descriptor. Oversize posts answer 413 JSON; malformed JSON answers 400 JSON — never the
    // HTML error page.
    r.post(ROUTE, express.json({ limit: '64kb' }), (req, res) => {
        try {
            res.json(generateFiles(req.body));
        } catch (err) {
            res.status(err.status || 400).json({ error: err.message });
        }
    });
    r.use((err, req, res, next) => {
        if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'descriptor exceeds the 64 KiB limit' });
        if (err) return res.status(400).json({ error: err.message });
        return next(err);
    });
    return r;
}

module.exports = { generateFiles, apiCatalog, mcpCard, agentCard, router, normalizeDescriptor, MOUNT, claimBody, ownsBody };
