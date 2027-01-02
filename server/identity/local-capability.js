'use strict';
/**
 * A Network capability whose manifest is written (docs/capabilities-proposal/<id>.json) but not yet in the
 * openvibe-contracts release this service pins. Register the same active, first-party manifest in the shared catalog
 * object so issuance, grants-admin and capability checks all agree on it. Once Contracts ships it, capabilities.get()
 * already finds it and register() only hands back the manifest.
 */
const { capabilities } = require('openvibe-contracts');

function register(manifest) {
    const id = manifest.id;
    if (capabilities.get(id)) return manifest;
    capabilities.manifests.push({ ...manifest, permissions: [...manifest.permissions], implementedBy: [...manifest.implementedBy] });
    const get = capabilities.get.bind(capabilities);
    capabilities.get = (want) => (want === id ? manifest : get(want));
    const check = capabilities.check.bind(capabilities);
    capabilities.check = (claims, capabilityId, opts) => {
        if (capabilityId !== id) return check(claims, capabilityId, opts);
        if (!capabilities.grants(claims && claims.cap, id)) return { allowed: false, code: 'capability.denied', reason: `${id} not granted` };
        return { allowed: true, code: null, reason: null };
    };
    return manifest;
}

module.exports = { register };
