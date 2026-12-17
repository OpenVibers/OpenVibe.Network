'use strict';

const bcrypt = require('bcryptjs');
const { newUserSubjectId } = require('../identity/subjects');
const { canonical, policy, validation, setReuse } = require('../identity/username-policy');
const { isOwner, ownerSubject } = require('../auth/owner-guard');

async function hasAdmin(db) {
    return !!await db.prepare("SELECT 1 FROM users WHERE role = 'admin' LIMIT 1").get();
}

async function createFirstAdmin(db, username, password) {
    const bounds = policy();
    // Only the initial built-in 'admin' account may use the reserved handle. Do
    // not bypass any database hold, a configured length limit or a moderation lock.
    const name = canonical(username, bounds);
    if (!name || (name === 'admin' ? bounds.restricted.has(name) : validation(username, bounds)) ||
        typeof password !== 'string' || !password) return 'invalid';
    if (await hasAdmin(db)) return 'already_initialized';
    const hash = await bcrypt.hash(password, 10);
    // Only the initial bootstrap is serialized. Ordinary account creation is protected by
    // the registry, not by the bootstrap lock. Neither a conflict nor a restart rekeys a user.
    return db.tx(async () => {
        await db.prepare("SELECT pg_advisory_xact_lock(hashtext('network.first-admin'))").get();
        if (await hasAdmin(db)) return 'already_initialized';
        await setReuse(db, bounds);
        const user = await db.prepare(`
            INSERT INTO users (username, password_hash, display_name, role, profile_color, subject_id)
            VALUES (?, ?, ?, 'admin', '#8b5cf6', ?) ON CONFLICT DO NOTHING RETURNING id, subject_id
        `).get(name, hash, username, newUserSubjectId());
        if (!user) return 'name_unavailable';
        await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
            .run(null, 'bootstrap_admin', JSON.stringify({ targetId: user.id, targetSubject: user.subject_id }));
        return 'created';
    }, { retries: 1 }).catch((err) => {
        // A held or protected handle also blocks the bootstrap INSERT.
        if (err.code === '23505' && err.constraint === 'username_registry_pkey') return 'name_unavailable';
        throw err;
    });
}

async function ensureAdminUser(db, config, log = console) {
    if (!await hasAdmin(db)) {
        const production = config.nodeEnv === 'production';
        const username = config.admin.username || (!production ? 'admin' : null);
        const password = config.admin.password || (!production ? 'admin' : null);
        if (username && password) {
            const status = await createFirstAdmin(db, username, password);
            if (status !== 'created' && status !== 'already_initialized') log.warn('[Setup] Admin was not created. Check bootstrap settings; existing accounts are never elevated.');
        } else log.warn('[Setup] Configure ADMIN_USERNAME and ADMIN_PASSWORD to create the first admin.');
    }
    const pin = ownerSubject();
    const user = pin && await db.prepare(`SELECT subject_id, role, is_anon, is_banned, deleted_at, merged_into
        FROM users WHERE subject_id = ?`).get(pin);
    if (!isOwner(user)) log.warn('[Setup] OWNER_SUBJECT is not pinned to an active admin. Owner actions are disabled. See docs/security/owner-subject.md.');
}

module.exports = { createFirstAdmin, ensureAdminUser };
