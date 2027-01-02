'use strict';
/**
 * The dedicated service capability for linked accounts (plan-restream-accounts-1220 B1).
 *
 * openvibe-contracts 0.482.0 (the release this service currently pins) predates network.connections.use, so an owner
 * could not grant it through grants-admin and capabilities.check would answer capability.unknown for a legitimate
 * service token. The manifest lives in docs/capabilities-proposal/network.connections.use.json for the next Contracts
 * release; until this service pins that release, register the same active, first-party capability in the shared
 * catalog object (server/identity/local-capability.js) so normal issuance, grants-admin and capability checks all
 * agree on it.
 */
const CAPABILITY = Object.freeze({
    id: 'network.connections.use',
    version: '1.0',
    owner: 'network',
    status: 'active',
    visibility: 'first-party',
    description: 'Use a person\'s linked outside accounts with a live per-site, per-platform connections.use grant.',
    permissions: ['connections:use'],
    resourceConstraints: ['owner'],
    quotaClass: 'standard',
    events: [],
    implementedBy: [
        'GET /api/v1/connections',
        'POST /api/v1/connections',
        'PATCH /api/v1/connections/:id',
        'PUT /api/v1/connections/:id',
        'DELETE /api/v1/connections/:id',
    ],
});

module.exports = require('./local-capability').register(CAPABILITY);
