'use strict';
/**
 * Known in stream chats: a person's linked Twitch, Kick, YouTube or Discord account may tell OpenVibe.Chat
 * "this chatter is me", so a line they write there wears their OpenVibe look, days in a row and notes, and they are one
 * entry in the people list wherever they are.
 *
 * Only what the person linked AND turned on is ever answered:
 *   - the link is the place's own sign-in (server/auth/providers, one outside account is one person: linked_accounts
 *     UNIQUE (service, service_user_id)); a name that merely looks the same is never matched;
 *   - linked_accounts.in_chats_at is off (NULL) until the person turns it on for that account on /my; a different
 *     account linked in its stead starts off again, and unlinking removes it;
 *   - a deleted, merged or banned account answers nothing.
 * A link that is off answers exactly like no link, so Chat learns nothing about who has linked what.
 *
 *   PUT  /api/auth/connect/:id/in-chats { on }         the person's own switch (mounted by providers/routes.js)
 *   POST /internal/identity/chatters { platform, ids } svc:chat only (identity.subject.resolve)
 *        → { people: { "<platform's id>": "usr_…" } }   only the ids that are known; at most 100 a call
 */
const express = require('express');

const PLATFORMS = ['twitch', 'kick', 'youtube', 'discord'];
const MAX_IDS = 100;
const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;

const isPlatform = (p) => PLATFORMS.includes(p);

/** Turn it on or off for the person's own linked account of that place. → { in_chats } | null when nothing is linked. */
async function setShown(db, userId, platform, on) {
    if (!isPlatform(platform)) return null;
    const row = await db.prepare(`UPDATE linked_accounts SET in_chats_at = ${on ? 'ov_now()' : 'NULL'}
        WHERE user_id = ? AND service = ? RETURNING in_chats_at`).get(userId, platform);
    return row ? { in_chats: row.in_chats_at != null } : null;
}

/** The subjects of the chatters who are known, by the place's own id: a Map of id → subject id. */
async function chatters(db, platform, ids) {
    const out = new Map();
    const list = [...new Set((ids || []).map(String).filter((id) => ID_RE.test(id)))].slice(0, MAX_IDS);
    if (!isPlatform(platform) || !list.length) return out;
    const rows = await db.prepare(`SELECT l.service_user_id, u.subject_id FROM linked_accounts l JOIN users u ON u.id = l.user_id
        WHERE l.service = ? AND l.service_user_id IN (${list.map(() => '?').join(', ')}) AND l.in_chats_at IS NOT NULL
          AND u.subject_id IS NOT NULL AND u.deleted_at IS NULL AND u.merged_into IS NULL AND coalesce(u.is_banned, 0) = 0`).all(platform, ...list);
    for (const r of rows) out.set(r.service_user_id, r.subject_id);
    return out;
}

/** /internal/identity/chatters: Chat's question only. */
function internalRouter() {
    const r = express.Router();
    r.use((req, res, next) => (req.principal && req.principal.sub === 'svc:chat' ? next() : res.status(403).json({ error: 'Chat service only' })));
    r.post('/', express.json({ limit: '16kb' }), async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const b = req.body || {};
        const platform = String(b.platform || '').toLowerCase();
        if (!isPlatform(platform) || !Array.isArray(b.ids)) return res.status(400).json({ error: `platform (${PLATFORMS.join(', ')}) and ids are required` });
        if (b.ids.length > MAX_IDS) return res.status(413).json({ error: `at most ${MAX_IDS} ids a call` });
        try {
            res.json({ people: Object.fromEntries(await chatters(req.app.locals.db, platform, b.ids)) });
        } catch {
            res.status(503).json({ error: 'identity unavailable' });
        }
    });
    return r;
}

module.exports = { PLATFORMS, MAX_IDS, ID_RE, isPlatform, setShown, chatters, internalRouter };
