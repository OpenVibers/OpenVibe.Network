'use strict';
// Hosted agent generators (plan-agent-web item 17, design §8): POST a descriptor, get back the
// well-known files that site should publish — the same shapes our own sites serve from the Shared
// agent layer, generated here so any site, ours or someone else's, can publish identical files
// without Cloudflare. Only real surfaces appear: a relation/file is emitted only when the
// descriptor declares the endpoint behind it (the inventory rule), never a link to a 404.
const express = require('express');
const { agentManifest } = require('openvibe-shared/agent-layer');

const abs = (descriptor, value) => {
    if (!value) return value;
    const home = descriptor.home || descriptor.canonical;
    return home ? new URL(value, home).href : value;
};

// RFC 9727 API Catalog: a linkset over what the descriptor really serves. Mirrors the Shared
// agent-layer builder so a hosted-generated catalog matches a self-served one byte for byte
// in shape; switch to the Shared export once the pinned release carries it.
function apiCatalog(descriptor = {}) {
    const m = agentManifest(descriptor);
    const entry = {};
    if (m.home) entry.anchor = m.home;
    if (m.openapi) entry['service-desc'] = [{ href: m.openapi, type: 'application/vnd.oai.openapi+json', title: `${m.name || 'OpenVibe'} API` }];
    if (m.docs) entry['service-doc'] = [{ href: m.docs, type: 'text/html', title: 'Documentation' }];
    if (descriptor.status) entry.status = [{ href: abs(descriptor, descriptor.status), type: 'text/html', title: 'Status' }];
    if (m.home) entry.self = [{ href: m.home, type: 'text/html' }];
    return { linkset: [entry] };
}

// MCP server card (design §3): only for a descriptor that declares an MCP endpoint.
function mcpCard(descriptor = {}) {
    const endpoint = descriptor.mcp && abs(descriptor, descriptor.mcp.url || descriptor.mcp.endpoint);
    if (!endpoint) return null;
    const card = {
        serverInfo: { name: descriptor.name, version: descriptor.version || '1.0.0', description: descriptor.purpose || '' },
        transport: { type: 'streamable-http', endpoint },
        capabilities: {},
    };
    if (descriptor.mcp.auth) card.authentication = { scheme: descriptor.mcp.auth };
    return card;
}

// A2A agent card (design §3): only where an A2A transport url is declared.
function agentCard(descriptor = {}) {
    const url = descriptor.agent && abs(descriptor, descriptor.agent.url);
    if (!url) return null;
    const card = {
        name: descriptor.name,
        description: descriptor.purpose || '',
        version: descriptor.version || '1.0.0',
        supportedInterfaces: [{ url, protocol: descriptor.agent.protocol || 'JSONRPC' }],
        capabilities: {},
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
    };
    if (Array.isArray(descriptor.agent.skills) && descriptor.agent.skills.length) card.skills = descriptor.agent.skills;
    return card;
}

function generateFiles(descriptor) {
    if (!descriptor || typeof descriptor !== 'object' || Array.isArray(descriptor)) {
        const err = new Error('descriptor must be an object'); err.status = 400; throw err;
    }
    if (!descriptor.name) {
        const err = new Error('descriptor.name is required'); err.status = 400; throw err;
    }
    if (!descriptor.home && !descriptor.site && !descriptor.canonical) {
        const err = new Error('descriptor.home (or site) is required'); err.status = 400; throw err;
    }
    const manifest = agentManifest(descriptor);
    const files = [
        { path: '/.well-known/agent.json', contentType: 'application/json', body: manifest },
        { path: '/.well-known/api-catalog', contentType: 'application/linkset+json', body: apiCatalog(descriptor) },
    ];
    const mcp = mcpCard(descriptor);
    if (mcp) {
        files.push({ path: '/.well-known/mcp.json', contentType: 'application/json', body: mcp });
        files.push({ path: '/.well-known/mcp/server-card.json', contentType: 'application/json', body: mcp });
    }
    const card = agentCard(descriptor);
    if (card) files.push({ path: '/.well-known/agent-card.json', contentType: 'application/json', body: card });
    return {
        site: manifest.site,
        files: files.map((f) => ({ path: f.path, contentType: f.contentType, body: JSON.stringify(f.body, null, 2) + '\n' })),
    };
}

function router() {
    const r = express.Router();
    r.post('/generate', express.json({ limit: '64kb' }), (req, res) => {
        try {
            res.json(generateFiles(req.body));
        } catch (err) {
            res.status(err.status || 400).json({ error: err.message });
        }
    });
    return r;
}

module.exports = { generateFiles, apiCatalog, mcpCard, agentCard, router };
