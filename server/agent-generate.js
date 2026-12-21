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
    for (const field of ['purpose', 'version']) {
        if (d[field] != null && typeof d[field] !== 'string') throw bad(`descriptor.${field} must be a string`);
    }
    for (const field of STRING_ENDPOINTS) {
        if (d[field] == null) continue;
        if (typeof d[field] !== 'string' || !d[field]) throw bad(`descriptor.${field} must be a string URL or path`);
        try { d[field] = abs(home, d[field]); } catch { throw bad(`descriptor.${field} must be a valid URL or path`); }
    }
    if (d.mcp != null) {
        if (typeof d.mcp !== 'object' || Array.isArray(d.mcp)) throw bad('descriptor.mcp must be an object');
        const url = d.mcp.url || d.mcp.endpoint;
        if (typeof url !== 'string' || !url) throw bad('descriptor.mcp.url (or endpoint) is required when mcp is declared');
        try { d.mcp = { ...d.mcp, url: abs(home, url) }; } catch { throw bad('descriptor.mcp.url must be a valid URL or path'); }
        delete d.mcp.endpoint; // canonicalized to url above — never advertise the alias twice
    }
    if (d.agent != null) {
        if (typeof d.agent !== 'object' || Array.isArray(d.agent)) throw bad('descriptor.agent must be an object');
        if (typeof d.agent.url !== 'string' || !d.agent.url) throw bad('descriptor.agent.url is required when agent is declared');
        if (d.agent.protocol != null && typeof d.agent.protocol !== 'string') throw bad('descriptor.agent.protocol must be a string');
        let url;
        try { url = abs(home, d.agent.url); } catch { throw bad('descriptor.agent.url must be a valid URL or path'); }
        if (d.agent.skills != null) {
            if (!Array.isArray(d.agent.skills)) throw bad('descriptor.agent.skills must be an array');
            d.agent.skills.forEach((skill, i) => {
                if (!skill || typeof skill !== 'object' || typeof skill.id !== 'string' || !skill.id || typeof skill.name !== 'string' || !skill.name) {
                    throw bad(`descriptor.agent.skills[${i}] requires id and name`);
                }
            });
        }
        d.agent = { ...d.agent, url };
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
    return { linkset: [entry] };
}

// MCP server card (design §3): only for a descriptor that declares an MCP endpoint, and in the
// shape Shared actually serves at /.well-known/mcp.json — a servers[] list (this site's own server
// first, then the network's), not a bespoke serverInfo/transport object no client here speaks.
function mcpCard(d) {
    if (!d.mcp) return null;
    return servedMcpCard(d);
}

// A2A agent card (design §3): only where an A2A transport url is declared. Both interface
// spellings are emitted (supportedInterfaces is the current A2A name; interfaces is the 0.3
// rename) and skills is always present — an empty array when none are declared, since the A2A
// AgentCard requires the field.
function agentCard(d) {
    if (!d.agent) return null;
    const interfaces = [{ url: d.agent.url, protocol: d.agent.protocol || 'JSONRPC' }];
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
