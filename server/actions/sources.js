'use strict';
/**
 * The Action Center's sources, declared by type (plan 61). A source names its service, the capability Network signs
 * for and the route it reads, and each declaration is checked against the released openvibe-contracts:
 *
 *   - the service is in openvibe-contracts' services, and common.action-item@1 and network.me-actions-result@1 both
 *     name it (otherwise every item it sends would be dropped, or the answer would break its own schema);
 *   - the capability is active, belongs to that service and answers common.action-list-result@1;
 *   - the route is one of that capability's `GET` routes.
 *
 * So a new agent product joins the queue by publishing that capability in openvibe-contracts and an operator adding
 * its name to OV_ACTIONS_SOURCES (comma-separated, empty by default), with its base URL in OV_<SERVICE>_INTERNAL_URL
 * or, if that is unset, its contracts manifest's internalOrigin. Nothing in Network's code changes. A declaration that
 * does not pass is refused with a reason, logged at boot, and makes every answer partial: it is never read as "nothing
 * to show".
 */
const contracts = require('openvibe-contracts');

const BUILT_IN = Object.freeze(['actor', 'codes', 'ai', 'domains']);
const LIST_SCHEMA = 'common.action-list-result@1';
const SERVICE_RE = /^[a-z][a-z0-9]{1,30}$/;
const PATH_RE = /^\/api\/v1\/[a-z0-9_-]+(\/[a-z0-9_-]+)*$/;

const refuse = (reason) => Object.assign(new Error(reason), { code: 'actions.source_refused' });
const enumOf = (c, id, pick) => { try { const v = pick(c.schema(id)); return Array.isArray(v) ? v : []; } catch { return []; } };
const itemServices = (c = contracts) => enumOf(c, 'common.action-item@1', (s) => s.properties.service.enum);
const sourceNames = (c = contracts) => enumOf(c, 'network.me-actions-result@1', (s) => s.properties.sources.propertyNames.enum);

/** One declaration { service, cap?, path? } → a frozen { service, audience, cap, path }, or throws with the reason. */
function defineSource(decl, { contracts: c = contracts } = {}) {
    const service = String((decl && decl.service) || '');
    if (!SERVICE_RE.test(service) || service === 'network') throw refuse(`"${service.slice(0, 40)}" cannot be a source`);
    if (!c.services.get(service)) throw refuse(`${service} is not a service in openvibe-contracts`);
    if (!itemServices(c).includes(service)) throw refuse(`common.action-item@1 does not name ${service}, so its items would be dropped`);
    if (!sourceNames(c).includes(service)) throw refuse(`network.me-actions-result@1 has no source named ${service}`);
    const cap = String(decl.cap || `${service}.actions.read`);
    const m = c.capabilities.get(cap);
    if (!m) throw refuse(`openvibe-contracts has no capability ${cap}`);
    if (m.owner !== service) throw refuse(`${cap} belongs to ${m.owner}, not ${service}`);
    if (m.status !== 'active') throw refuse(`${cap} is ${m.status}, not active`);
    if (m.outputSchema !== LIST_SCHEMA) throw refuse(`${cap} does not answer ${LIST_SCHEMA}`);
    const routes = (m.implementedBy || []).filter((r) => /^GET \//.test(r)).map((r) => r.slice(4));
    const path = String(decl.path || (routes.length === 1 ? routes[0] : ''));
    if (!PATH_RE.test(path) || !routes.includes(path)) throw refuse(`${cap} is not implemented by GET ${path.slice(0, 80) || '(no route)'}`);
    return Object.freeze({ service, audience: `openvibe.${service}`, cap, path });
}

/** A base URL an operator may name: http(s), no user or password, no query, no fragment. */
function baseUrl(raw) {
    let u;
    try { u = new URL(String(raw || '')); } catch { return null; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) return null;
    return u.href.replace(/\/+$/, '');
}

/**
 * The sources for this process: the four built in, then OV_ACTIONS_SOURCES in its order. → { sources, refused, urls }
 * urls has a base for every accepted source; refused is [{ service, reason }].
 */
function sourcesFrom(env = process.env, { contracts: c = contracts, log = console } = {}) {
    const names = [...BUILT_IN];
    for (const name of String(env.OV_ACTIONS_SOURCES || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
        if (!names.includes(name)) names.push(name);
    }
    const sources = []; const refused = []; const urls = {};
    for (const service of names) {
        try {
            const source = defineSource({ service }, { contracts: c });
            const manifest = c.services.get(service);
            const url = baseUrl(env[`OV_${service.toUpperCase()}_INTERNAL_URL`] || (manifest && manifest.internalOrigin));
            if (!url) throw refuse(`${service} has no usable base URL (OV_${service.toUpperCase()}_INTERNAL_URL)`);
            sources.push(source); urls[service] = url;
        } catch (err) {
            refused.push({ service: service.slice(0, 40), reason: err.message });
            log.warn(`[Actions] source ${service.slice(0, 40)} refused: ${err.message}`);
        }
    }
    return { sources, refused, urls };
}

module.exports = { BUILT_IN, LIST_SCHEMA, defineSource, sourcesFrom, baseUrl, sourceNames };
