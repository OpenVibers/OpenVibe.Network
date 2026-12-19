'use strict';
/**
 * The unified anon number for an address: the one Live's chat shows as `anon123` (POST /internal/resolve-anon) and, since
 * 12-18, the presence panel's guests across the network (the owner: "remove all guest # use anon number system instead …
 * like how they are on openvibe.live … across the network"). One place allocates them, so a person keeps one number on
 * every site, in chat and in the footer.
 *
 *   resolveAnon(db, ip) → { id, anon_number, display_name, is_new }
 *
 * Existing: the address's logged anon (the oldest), else the anon first made from it; new: the next number. anon_number is
 * UNIQUE, so two new guests at once can collide on MAX+1: creation runs one at a time in this process and retries.
 */
const { v4: uuidv4 } = require('uuid');

/** The same address form Live and Chat key their anon numbers by (chat-delivery.js normalizeIp). */
function normalizeIp(ip) {
    let s = String(ip || 'unknown').trim();
    if (!s) s = 'unknown';
    if (s === '::1') return '127.0.0.1';
    if (s.startsWith('::ffff:')) return s.slice(7);
    return s;
}

let creating = Promise.resolve();

async function existing(db, ip) {
    const byLog = await db.prepare(`
        SELECT a.* FROM anon_users a
        INNER JOIN anon_ip_log l ON l.anon_id = a.id
        WHERE l.ip = ?
        ORDER BY a.id ASC LIMIT 1
    `).get(ip);
    if (byLog) {
        await db.prepare('UPDATE anon_users SET last_seen = ov_now() WHERE id = ?').run(byLog.id);
        await db.prepare('UPDATE anon_ip_log SET last_seen = ov_now() WHERE anon_id = ? AND ip = ?').run(byLog.id, ip);
        return byLog;
    }
    const byIp = await db.prepare('SELECT * FROM anon_users WHERE ip = ? ORDER BY id ASC LIMIT 1').get(ip);
    if (byIp) {
        await db.prepare('UPDATE anon_users SET last_seen = ov_now() WHERE id = ?').run(byIp.id);
        try { await db.prepare('INSERT INTO anon_ip_log (anon_id, ip) VALUES(?, ?) ON CONFLICT DO NOTHING').run(byIp.id, ip); } catch { /* ok */ }
        return byIp;
    }
    return null;
}

async function create(db, ip) {
    let last = null;
    for (let i = 0; i < 4; i++) {
        const again = await existing(db, ip);   // another request may have made it while this one waited
        if (again) return { row: again, isNew: false };
        const maxNum = (await db.prepare('SELECT MAX(anon_number) as max FROM anon_users').get()).max || 0;
        const anonNumber = Number(maxNum) + 1;
        try {
            const result = await db.prepare('INSERT INTO anon_users (anon_number, session_token, ip, subject_id) VALUES (?, ?, ?, ?) RETURNING id')
                .run(anonNumber, uuidv4(), ip, require('./subjects').newGuestSubjectId());
            try { await db.prepare('INSERT INTO anon_ip_log (anon_id, ip) VALUES (?, ?)').run(result.lastInsertRowid, ip); } catch { /* ok */ }
            return { row: { id: result.lastInsertRowid, anon_number: anonNumber, display_name: null }, isNew: true };
        } catch (err) {
            last = err;   // another process took that number: read the max again
        }
    }
    throw last || new Error('anon number not allocated');
}

async function resolveAnon(db, rawIp) {
    const ip = normalizeIp(rawIp);
    const found = await existing(db, ip);
    let row = found, isNew = false;
    if (!found) {
        const run = creating.then(() => create(db, ip));
        creating = run.catch(() => {});
        ({ row, isNew } = await run);
    }
    return { id: row.id, anon_number: Number(row.anon_number), display_name: row.display_name || `Anonymous #${row.anon_number}`, is_new: isNew };
}

/** Reuse an already logged chat identity without refreshing it or loading a token.
 *  Do not scan the unindexed creation address of every chat user on passive page views: the chat
 *  allocator adds the indexed log entry when that guest actually uses chat.
 */
async function lookupAnonNumber(db, rawIp) {
    const ip = normalizeIp(rawIp);
    if (ip === 'unknown') return null;
    const row = await db.prepare(`
        SELECT a.anon_number FROM anon_ip_log l JOIN anon_users a ON a.id = l.anon_id
        WHERE l.ip = ? ORDER BY a.id ASC LIMIT 1
    `).get(ip);
    const n = Number(row && row.anon_number);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
}

module.exports = { resolveAnon, lookupAnonNumber, normalizeIp };
