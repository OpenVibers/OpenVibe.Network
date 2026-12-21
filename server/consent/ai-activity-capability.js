'use strict';
/**
 * The dedicated service capability for the current AI activity and lender consent check (plan-ai-activity-1217).
 *
 * openvibe-contracts 0.483.0 predates network.ai_activity.read, so until this service pins a release carrying the
 * capability, register the same active first-party manifest in the shared catalog object. That keeps issuance,
 * capability checks and grants-admin in agreement while leaving the original content/likeness consent purposes
 * (and network.consent.read) untouched. The manifest lives in docs/capabilities-proposal/network.ai_activity.read.json.
 */
const { capabilities } = require('openvibe-contracts');

const CAPABILITY = Object.freeze({
    id: 'network.ai_activity.read',
    version: '1.0',
    owner: 'network',
    status: 'active',
    visibility: 'first-party',
    description: 'Read a person\'s current AI activity and lender naming choices (show_ai_activity, show_me_as_lender) in bounded batches for approved AI activity producers, separate from the content and likeness consent purposes.',
    permissions: ['network:read'],
    resourceConstraints: ['none'],
    quotaClass: 'identity-read',
    events: [],
    implementedBy: ['POST /internal/consent/ai-activity/check'],
});
const APPROVED_CALLERS = Object.freeze(['live', 'ai', 'blog', 'bot', 'media']);

if (!capabilities.get(CAPABILITY.id)) {
    capabilities.manifests.push({
        ...CAPABILITY,
        permissions: [...CAPABILITY.permissions],
        resourceConstraints: [...CAPABILITY.resourceConstraints],
        events: [...CAPABILITY.events],
        implementedBy: [...CAPABILITY.implementedBy],
    });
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

module.exports = { ...CAPABILITY, approvedCallers: APPROVED_CALLERS };
