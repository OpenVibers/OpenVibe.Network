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
const { agentManifest } = require('openvibe-shared/agent-layer');
const { mcpCard: servedMcpCard } = require('openvibe-shared/agent-hospitality');

const bad = (message) => { const err = new Error(message); err.status = 400; return err; };
const abs = (home, value) => new URL(value, home).href;
// A declared endpoint must land on http(s): absolutizing alone happily passes ftp:, javascript:
// and friends through into the manifest (and a blank/whitespace value resolves to the homepage).
function assertHttp(url, what) {
    const { protocol } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') throw bad(`${what} must be an http(s) URL or path`);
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
    let home;
    try {
        const trimmed = siteRaw.trim();
        home = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`).href;
    } catch {
        throw bad('descriptor.home (or site) must be a valid http(s) URL or hostname');
    }
    if (!home.startsWith('http://') && !home.startsWith('https://')) throw bad('descriptor.home (or site) must be an http(s) URL or hostname');
    const d = { ...descriptor, home };
    // One canonical site form (hostname): site given as bare host, URL, or derived from
    // home/canonical all render identically in manifest.site and the returned site.
    d.site = new URL(home).hostname;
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
        let url;
        try { url = abs(home, d.agent.url.trim()); } catch { throw bad('descriptor.agent.url must be a valid URL or path'); }
        assertHttp(url, 'descriptor.agent.url');
        // One canonical protocolBinding (A2A enum); aliases and casing normalize to it, and the
        // legacy `protocol` field carries the same canonical value (see agentCard).
        let protocol = 'JSONRPC';
        if (d.agent.protocol != null) {
            if (typeof d.agent.protocol !== 'string' || !d.agent.protocol.trim()) throw bad('descriptor.agent.protocol must be a non-blank string');
            protocol = { JSONRPC: 'JSONRPC', GRPC: 'GRPC', 'HTTP+JSON': 'HTTP+JSON', 'HTTP+REST': 'HTTP+JSON' }[d.agent.protocol.trim().toUpperCase()];
            if (!protocol) throw bad('descriptor.agent.protocol must be JSONRPC, GRPC or HTTP+JSON');
        }
        if (d.agent.skills != null) {
            if (!Array.isArray(d.agent.skills)) throw bad('descriptor.agent.skills must be an array');
            d.agent.skills.forEach((skill, i) => {
                if (!skill || typeof skill !== 'object' || Array.isArray(skill)) throw bad(`descriptor.agent.skills[${i}] must be an object`);
                for (const f of ['id', 'name', 'description']) {
                    if (typeof skill[f] !== 'string' || !skill[f].trim()) throw bad(`descriptor.agent.skills[${i}].${f} is required`);
                }
                if (!Array.isArray(skill.tags) || skill.tags.some((t) => typeof t !== 'string')) throw bad(`descriptor.agent.skills[${i}].tags must be an array of strings`);
            });
        }
        d.agent = { ...d.agent, url, protocol };
    }
    return d;
}

// RFC 9727 API Catalog: a linkset over what the (normalized) descriptor really serves. Mirrors the
// Shared agent-layer builder so a hosted-generated catalog matches a self-served one in shape.
// Takes a normalized descriptor (generateFiles normalizes once and passes it down).
function apiCatalog(d) {
    const m = agentManifest(d);
    const entry = { anchor: m.home };
    if (m.openapi) entry['service-desc'] = [{ href: m.openapi, type: 'application/vnd.oai.openapi+json', title: `${m.name || 'OpenVibe'} API` }];
    if (m.docs) entry['service-doc'] = [{ href: m.docs, type: 'text/html', title: 'Documentation' }];
    if (d.status) entry.status = [{ href: d.status, type: 'text/html', title: 'Status' }];
    entry.self = [{ href: m.home, type: 'text/html' }];
    const linkset = [entry];
    // An API declared without an OpenAPI description (or docs) is still a service the catalog
    // must name: it gets its own entry anchored at the API base rather than vanishing.
    if (m.api && !m.openapi) linkset.push({ anchor: m.api, self: [{ href: m.api, type: 'application/json', title: `${m.name || 'OpenVibe'} API` }] });
    return { linkset };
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
    const interfaces = [{ url: d.agent.url, protocolBinding: binding, protocol: binding }];
    return {
        name: d.name,
        description: d.purpose || '',
        version: d.version || '1.0.0',
        supportedInterfaces: interfaces,
        interfaces,
        capabilities: {},
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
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

function router() {
    const r = express.Router();
    // The 64 KiB cap is enforced HERE, and server/index.js exempts this route from the global
    // 1mb parser so the wider parser cannot run first and silently widen the cap. Oversize
    // posts answer 413 JSON; malformed JSON answers 400 JSON — never the HTML error page.
    r.post('/generate', express.json({ limit: '64kb' }), (req, res) => {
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

module.exports = { generateFiles, apiCatalog, mcpCard, agentCard, router, normalizeDescriptor };
