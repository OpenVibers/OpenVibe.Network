'use strict';
/**
 * Who is calling the gateway (the MCP server and the pages behind it).
 *
 * Three kinds of caller, one person behind each:
 *
 *   the person's own session token      the person is signed in (the Apps page, their own scripts)
 *   a key the person made               one caller of their own (their Claude Code, a script on their
 *                                        laptop). The key is ovc_<id>_<secret>; only its hash is kept.
 *   a service token that names a person  a service acting for them (Codes, Actor): the token carries
 *                                        on_behalf_of, and the caller is the service.
 *
 * -> { ok: true, subject, caller, kind } | { ok: false, status, code, detail }
 */
const { serviceAuth } = require('openvibe-contracts');
const { verifySession } = require('../auth/session');
const callers = require('./callers');

/**
 * The account behind a key or a service token is still open: its users row is there and is not erased, merged into
 * another or banned (the same rule as first-party.js person()). A key outlives nothing: after erasure, a merge or a
 * ban it opens no app of the person's. A failed lookup throws; it never counts as an open account.
 */
async function openAccount(db, subject) {
    const user = await db.prepare('SELECT deleted_at, merged_into, is_banned FROM users WHERE subject_id = ?').get(String(subject || ''));
    return !!user && !user.deleted_at && !user.merged_into && !user.is_banned;
}
const CLOSED = { ok: false, status: 401, code: 'connect.unauthenticated', detail: 'the account behind this token is closed' };

const bearer = (req) => {
    const h = String(req.headers.authorization || '');
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
};

async function resolveCaller(db, req, { config, publicKey, issuer } = {}) {
    const token = bearer(req);
    if (!token) return { ok: false, status: 401, code: 'connect.unauthenticated', detail: 'a token is needed' };

    // A key the person made on the Apps page.
    if (token.startsWith(callers.KEY_PREFIX)) {
        const row = await callers.findByKey(db, token);
        if (!row) return { ok: false, status: 401, code: 'connect.unauthenticated', detail: 'that key is not known' };
        if (!await openAccount(db, row.subject)) return CLOSED;
        return { ok: true, subject: row.subject, caller: row, kind: 'key' };
    }

    // A service token that names a person.
    if (token.split('.').length === 3 && publicKey) {
        const v = serviceAuth.verifyServiceToken(token, { publicKey, issuer: issuer || (config && config.jwt && config.jwt.issuer), audience: 'openvibe.network' });
        if (v.ok && v.claims.on_behalf_of) {
            // The token must carry network.connect.act (Contracts 0.446.0): the consent Network checked when it named the
            // person (issueToken), so a service token minted for any other work never reaches the person's apps.
            if (!(Array.isArray(v.claims.cap) && v.claims.cap.includes('network.connect.act'))) {
                return { ok: false, status: 403, code: 'connect.not_consented', detail: 'this token may not act for a person in Connect' };
            }
            const person = String(v.claims.on_behalf_of);
            const service = String(v.claims.sub || '').replace(/^svc:/, '') || 'service';
            // A valid service token is not enough: a person's app credentials are reachable only by the services
            // Connect names (CONNECT_SERVICE_CALLERS, default codes and actor), and then only through the grants
            // that person gave that service.
            const allowed = String((config && config.connect && config.connect.serviceCallers) || process.env.CONNECT_SERVICE_CALLERS || 'codes,actor')
                .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
            if (!allowed.includes(service.toLowerCase())) {
                return { ok: false, status: 403, code: 'connect.service_not_allowed', detail: 'this service may not act for people in Connect' };
            }
            if (!await openAccount(db, person)) return CLOSED;
            const row = await callers.ensureServiceCaller(db, person, service, service);
            if (!row) return CLOSED;   // erased between the check and the write: no caller row is made for it
            return { ok: true, subject: person, caller: row, kind: 'service', service };
        }
    }

    // The person's own session.
    if (publicKey && config) {
        const out = await verifySession(token, { db, publicKey, config });
        if (!out.error) {
            const subject = out.user.subject_id || out.user.subject || String(out.user.id);
            const row = await callers.ensurePersonCaller(db, subject, out.user.display_name || out.user.username || 'You');
            if (!row) return CLOSED;
            return { ok: true, subject, caller: row, kind: 'person', user: out.user };
        }
    }

    return { ok: false, status: 401, code: 'connect.unauthenticated', detail: 'that token is not accepted here' };
}

module.exports = { resolveCaller, bearer, openAccount };
