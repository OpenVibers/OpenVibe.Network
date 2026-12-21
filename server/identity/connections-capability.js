'use strict';
/**
 * The dedicated service capability for linked accounts (plan-restream-accounts-1220 B1).
 *
 * openvibe-contracts 0.482.0 (the release this service currently pins) predates network.connections.use, so an owner
 * could not grant it through grants-admin and capabilities.check would answer capability.unknown for a legitimate
 * service token. The manifest lives in docs/capabilities-proposal/network.connections.use.json for the next Contracts
 * release; until this service pins that release, register the same active, first-party capability in the shared
 * catalog object so normal issuance, grants-admin and capability checks all agree on it. Once Contracts ships it,
 * capabilities.get() already finds it and this module only re-exports the id.
 */
const { capabilities } = require('openvibe-contracts');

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

if (!capabilities.get(CAPABILITY.id)) {
    capabilities.manifests.push({ ...CAPABILITY, permissions: [...CAPABILITY.permissions], implementedBy: [...CAPABILITY.implementedBy] });
    const get = capabilities.get.bind(capabilities);
    capabilities.get = (id) => (id === CAPABILITY.id ? CAPABILITY : get(id));
    const check = capabilities.check.bind(capabilities);
    capabilities.check = (claims, capabilityId, opts) => {
        if (capabilityId !== CAPABILITY.id) return check(claims, capabilityId, opts);
        if (!capabilities.grants(claims && claims.cap, CAPABILITY.id)) {
            return { allowed: false, code: 'capability.denied', reason: `${CAPABILITY.id} not granted` };
        }
        return { allowed: true, code: null, reason: null };
    };
}

module.exports = CAPABILITY;
