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
const { isOwner } = require('../auth/owner-guard');

// Which staff capability moderates a service; anything else is general content moderation.
const MODERATES = { chat: 'staff.moderation.chat', live: 'staff.moderation.channels', community: 'staff.moderation.discussions', space: 'staff.moderation.discussions', pastes: 'staff.moderation.pastes', calls: 'staff.moderation.calls' };

async function staffList(db, { service = null } = {}) {
    const need = service ? (MODERATES[service] || 'staff.content.moderate') : null;
    const people = await db.prepare("SELECT id, username, display_name, role, role_since, subject_id FROM users WHERE role IN ('global_mod', 'admin') AND COALESCE(is_banned, 0) = 0 AND COALESCE(is_anon, 0) = 0 AND merged_into IS NULL AND deleted_at IS NULL ORDER BY role DESC, username").all();
    // Since when each person holds their *reported* role (0173): the owner pin lives in this service's own setting,
    // where no trigger can see it, so a reported role taken away and given back through a pin transfer starts again
    // here. A first sighting, or one different from what is stored, starts now; anything else keeps the stored time.
    // A ban, a deletion or a merge takes the person off this list and bumps role_since (0172), so the later of the two wins.
    const subjects = [...new Set(people.map((u) => u.subject_id).filter(Boolean))];
    const tenure = new Map();
    if (subjects.length) {
        const marks = await db.prepare(`SELECT subject_id, reported_role, since FROM staff_reported_tenure WHERE subject_id IN (${subjects.map(() => '?').join(', ')})`).all(...subjects);
        for (const m of marks) tenure.set(m.subject_id, m);
    }
    const out = [];
    for (const u of people) {
        const owner = u.role === 'admin' && isOwner(u);
        const reported = owner ? 'owner' : u.role;
        let start = u.role_since;
        if (u.subject_id) {
            const prev = tenure.get(u.subject_id);
            if (!prev || prev.reported_role !== reported) {
                const written = await db.prepare('INSERT INTO staff_reported_tenure (subject_id, reported_role, since) VALUES (?, ?, clock_timestamp()) '
                    + 'ON CONFLICT (subject_id) DO UPDATE SET reported_role = EXCLUDED.reported_role, since = clock_timestamp() RETURNING since').get(u.subject_id, reported);
                start = written.since;
            } else if (prev.since && (!start || new Date(prev.since) > new Date(start))) {
                start = prev.since;
            }
        }
        out.push({ subject: u.subject_id || null, username: u.username, display_name: u.display_name || u.username, role: reported, is_owner: owner, capabilities: staff.capabilitiesOf({ role: u.role, is_owner: owner }),
            // Who the owner is comes from this service's own setting, not from a role, so there is no such time for the owner.
            role_since: !owner && start ? new Date(start).toISOString() : null });
    }
    return out.filter((s) => !need || s.capabilities.includes(need));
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

module.exports = { createStaffApi, staffList, MODERATES };
