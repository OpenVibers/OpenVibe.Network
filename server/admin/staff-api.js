'use strict';
const cache = require('openvibe-shared/cache-policy');
/**
 * Staff APIs (roadmap WS-D task 4), from the staff capability map in openvibe-contracts:
 *
 *   GET /api/v1/staff/capabilities   the signed-in person's role, owner flag and staff capabilities
 *   GET /api/v1/staff/moderators     the network's staff (global moderators, admins, the owner) with
 *                                    their capabilities and since when (role_since); ?service=chat|live|community|space|pastes|calls keeps
 *                                    those who moderate it. For staff holding staff.moderation.logs, or a
 *                                    service token with network.staff.read (Contracts 0.47.0).
 *
 * Role assignment stays PUT /api/admin/users/:id/role (audited; only the owner grants or changes admin).
 */
const express = require('express');
const { staff } = require('openvibe-contracts');
const { staffClaims } = require('../auth/staff-claims');
const { isOwner, ownerSubject } = require('../auth/owner-guard');

// Which staff capability moderates a service; anything else is general content moderation.
const MODERATES = { chat: 'staff.moderation.chat', live: 'staff.moderation.channels', community: 'staff.moderation.discussions', space: 'staff.moderation.discussions', pastes: 'staff.moderation.pastes', calls: 'staff.moderation.calls' };

/**
 * Who the owner is comes from this service's setting (OWNER_SUBJECT), not from the role column (0173): when it points at
 * somebody else, the one it pointed at and the one it points at now both hold another role from then on, so both get a new
 * role_since. At boot and before every staff list, so a transfer and its way back are two changes even when nobody looked in
 * between. Concurrent callers flip a row once: the second update finds it no longer matching.
 */
async function recordOwner(db, env = process.env) {
    const pin = ownerSubject(env);
    await db.prepare("UPDATE users SET owner_seen = NOT owner_seen, role_since = GREATEST(clock_timestamp(), role_since + interval '1 microsecond') WHERE (owner_seen AND subject_id IS DISTINCT FROM ?) OR (NOT owner_seen AND subject_id = ?)")
        .run(pin, pin);
}

async function staffList(db, { service = null } = {}) {
    const need = service ? (MODERATES[service] || 'staff.content.moderate') : null;
    await recordOwner(db);
    // role_since to the microsecond, as it is kept: a JavaScript Date would cut it to the millisecond and two times could read the same.
    return (await db.prepare("SELECT id, username, display_name, role, to_char(role_since AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS role_since, subject_id FROM users WHERE role IN ('global_mod', 'admin') AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND merged_into IS NULL AND deleted_at IS NULL ORDER BY role DESC, username")
        .all())
        .map((u) => {
            const owner = u.role === 'admin' && isOwner(u);
            return { subject: u.subject_id || null, username: u.username, display_name: u.display_name || u.username, role: owner ? 'owner' : u.role, is_owner: owner, capabilities: staff.capabilitiesOf({ role: u.role, is_owner: owner }),
                // Since when they hold the role reported here (0172, 0173), the owner's too: a role taken away and given back,
                // and ownership moved away and back, is another time.
                role_since: u.role_since || null };
        })
        .filter((s) => !need || s.capabilities.includes(need));
}

function createStaffApi({ db, requireAuth, guard }) {
    const r = express.Router();
    r.get('/capabilities', requireAuth, (req, res) => {
        const claims = staffClaims(req.user);
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        res.json({ role: claims.is_owner ? 'owner' : req.user.role || 'user', is_owner: !!claims.is_owner, staff_map: staff.map.version, capabilities: claims.staff_caps || [] });
    });
    const serviceGuard = guard('network.staff.read');
    const list = async (req, res) => {
        const service = typeof req.query.service === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(req.query.service) ? req.query.service : null;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        res.json({ service, staff: await staffList(db, { service }) });
    };
    r.get('/moderators', (req, res, next) => {
        // A service token (sub svc:*) goes through the capability guard; a person must be staff.
        const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        let sub = '';
        try { sub = JSON.parse(Buffer.from(bearer.split('.')[1] || '', 'base64url').toString('utf8')).sub || ''; } catch { /* not a JWT */ }
        // The guards call back after this handler returned: a failure in list() goes to next(err).
        if (String(sub).startsWith('svc:')) return serviceGuard(req, res, () => list(req, res).catch(next));
        return requireAuth(req, res, () => {
            if (!staff.can(staffClaims(req.user), 'staff.moderation.logs')) return res.status(403).json({ error: 'forbidden', detail: 'staff.moderation.logs required' });
            return list(req, res).catch(next);
        });
    });
    return r;
}

module.exports = { createStaffApi, staffList, recordOwner, MODERATES };
