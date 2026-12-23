'use strict';
/**
 * The dedicated service capability for the current AI activity and lender consent check (plan-ai-activity-1217).
 *
 * The capability manifest itself lives in OpenVibe.Contracts (`network.ai_activity.read`, published in 0.484.0);
 * this module only binds Network's list of approved caller services to the catalog entry, so issuance, route
 * guards and grants-admin all use the released capability without a local registration. The original content and
 * likeness consent purposes (and `network.consent.read`) stay separate.
 */
const { capabilities } = require('openvibe-contracts');

const CAPABILITY_ID = 'network.ai_activity.read';
const CAPABILITY = capabilities.get(CAPABILITY_ID);
if (!CAPABILITY || CAPABILITY.owner !== 'network' || CAPABILITY.status !== 'active') {
    throw new Error(`openvibe-contracts is missing the active network capability ${CAPABILITY_ID}`);
}
const APPROVED_CALLERS = Object.freeze(['live', 'ai', 'blog', 'bot', 'media']);

module.exports = { ...CAPABILITY, approvedCallers: APPROVED_CALLERS };
