'use strict';
/**
 * One person, known everywhere (idea 7): a service asks which OpenVibe person a linked Twitch, Kick or YouTube account
 * is, so what that person writes there can wear their name, picture and look.
 *
 *   POST /internal/identity/linked-people { platform, accounts: [{ id?, name? }] }   at most 100 accounts a call
 *        network.identity.linked.read, granted to svc:chat only, with a limit per service
 *        → { people: [ null | { subject, username, display_name, avatar_url, proof: 'account' } ] }, one per account
 *
 * An account answers only when all of this holds, and every other case is the same null, so the caller never learns
 * that a hidden link exists:
 *   - it is linked by signing in there (server/auth/providers), found by the platform's own id, never by a name;
 *   - the person turned "Show as me in stream chats" on for that link (linked_accounts.in_chats_at, server/identity/
 *     in-chats.js): off until they do, and off again when another account is linked in its stead;
 *   - the link is one the profile shows (providers/presets shownPublicly) and has not lapsed;
 *   - the person (the account it was merged into, if it was) has a public profile and is not an anon, banned or deleted.
 * The name and picture follow the person's card choices (card_visibility): hidden there, null here.
 * A name alone answers null: no place linked by a code (server/identity/code-links.js) is Twitch, Kick or YouTube, and
 * a name is only ever matched for such a link.
 *
 * network.identity.linked_person.changed { platform, account_hash } tells a caller to forget its copy. The triggers of
 * migrations/0205_linked_people.sql note the accounts that may answer differently; drain() works each answer out
 * again and sends the event only when it differs from the one last shown, so an account that was never shown has no
 * event either. account_hash is the hex SHA-256 of "<platform>:<the platform's id>" (a key, not a secret).
 */
const crypto = require('crypto');
const express = require('express');
const { ids, assertValid } = require('openvibe-contracts');
const { createActorLimiter } = require('openvibe-sdk/limits');
const eventRelay = require('../developer/event-relay');
const presets = require('../auth/providers/presets');
const { SUBJECT_RE, avatarUrl } = require('../profile/links');
const { ID_RE } = require('./in-chats');

const CAPABILITY = require('./local-capability').register(Object.freeze({
    id: 'network.identity.linked.read',
    version: '1.0',
    owner: 'network',
    status: 'active',
    visibility: 'first-party',
    description: 'Which OpenVibe person a linked Twitch, Kick or YouTube account is, only where the person shows it and said so.',
    permissions: ['identity:read'],
    resourceConstraints: ['none'],
    quotaClass: 'standard',
    events: ['network.identity.linked_person.changed'],
    implementedBy: ['POST /internal/identity/linked-people'],
}));
const APPROVED_CALLERS = Object.freeze(['chat']);
const PLATFORMS = ['twitch', 'kick', 'youtube'];
const MAX_ACCOUNTS = 100;
const EVENT = 'network.identity.linked_person.changed';

const accountHash = (platform, id) => crypto.createHash('sha256').update(`${platform}:${id}`).digest('hex');
const object = (v) => { try { return typeof v === 'string' ? JSON.parse(v) : (v || {}); } catch { return {}; } };
const marks = (list) => list.map(() => '?').join(', ');

/** The answers for these platform ids: a Map of id → answer, only for the ones that answer. */
async function byIds(db, platform, list) {
    const out = new Map();
    const wanted = [...new Set(list.map(String).filter((id) => ID_RE.test(id)))];
    if (!PLATFORMS.includes(platform) || !presets.shownPublicly(platform) || !wanted.length) return out;
    const links = await db.prepare(`SELECT service_user_id, user_id FROM linked_accounts WHERE service = ? AND service_user_id IN (${marks(wanted)})
        AND in_chats_at IS NOT NULL AND lapsed IS NULL AND proof IS DISTINCT FROM 'code'`).all(platform, ...wanted);
    if (!links.length) return out;
    const starts = [...new Set(links.map((l) => Number(l.user_id)))];
    // The account a link was made on may have been merged into another: the person is where the chain ends.
    const people = await db.prepare(`WITH RECURSIVE chain(start_id, id, depth) AS (
            SELECT id, id, 0 FROM users WHERE id IN (${marks(starts)})
            UNION ALL SELECT c.start_id, u.merged_into, c.depth + 1 FROM chain c JOIN users u ON u.id = c.id WHERE u.merged_into IS NOT NULL AND c.depth < 5)
        SELECT DISTINCT ON (c.start_id) c.start_id, u.subject_id, u.username, u.display_name, u.profile_public, u.card_visibility,
            u.is_banned, u.is_anon, u.deleted_at, u.merged_into
        FROM chain c JOIN users u ON u.id = c.id ORDER BY c.start_id, c.depth DESC`).all(...starts);
    const byStart = new Map(people.map((p) => [Number(p.start_id), p]));
    for (const l of links) {
        const u = byStart.get(Number(l.user_id));
        if (!u || u.merged_into != null || u.deleted_at != null || Number(u.is_banned) || Number(u.is_anon)
            || !Number(u.profile_public) || !SUBJECT_RE.test(u.subject_id || '')) continue;
        const card = object(u.card_visibility);
        out.set(l.service_user_id, {
            subject: u.subject_id, username: u.username,
            display_name: card.display_name === false ? null : (u.display_name || u.username),
            avatar_url: card.avatar_url === false ? null : avatarUrl(u),
            proof: 'account',
        });
    }
    return out;
}

/** One answer per account asked, in the same order: the person, or null. */
async function answers(db, platform, accounts) {
    const idOf = (a) => (a && typeof a === 'object' && typeof a.id === 'string' ? a.id : null);
    const found = await byIds(db, platform, accounts.map(idOf).filter(Boolean));
    return accounts.map((a) => found.get(idOf(a)) || null);
}

function internalRouter({ now = () => Date.now(), limits = { minute: 300, hour: 6000 } } = {}) {
    const r = express.Router();
    r.use((req, res, next) => (req.principal && APPROVED_CALLERS.includes(String(req.principal.sub || '').replace(/^svc:/, ''))
        ? next() : res.status(403).json({ error: 'not a service this is for' })));
    const perService = createActorLimiter({ now, standing: false, limits, actor: (req) => req.principal.sub,
        onLimited: (e) => console.warn(`[Linked people] ${e.actor}: over ${e.limit} per ${e.window}`) })(CAPABILITY.id);
    r.post('/', perService, express.json({ limit: '32kb' }), async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const b = req.body || {};
        const platform = String(b.platform || '').toLowerCase();
        if (!PLATFORMS.includes(platform) || !Array.isArray(b.accounts)) return res.status(400).json({ error: `platform (${PLATFORMS.join(', ')}) and accounts are required` });
        if (b.accounts.length > MAX_ACCOUNTS) return res.status(413).json({ error: `at most ${MAX_ACCOUNTS} accounts a call` });
        try {
            res.json({ people: await answers(req.app.locals.db, platform, b.accounts) });
        } catch {
            res.status(503).json({ error: 'identity unavailable' });
        }
    });
    return r;
}

const hashOf = (answer) => crypto.createHash('sha256').update(JSON.stringify(answer)).digest('hex');

/** Work out again the accounts the triggers noted; one event for each whose shown answer changed. → events queued */
async function drain(db, { limit = 500 } = {}) {
    const sent = await db.tx(async () => {
        // One drain at a time, in every process: two at once could each compare with the same last shown answer and
        // leave the older one recorded.
        await db.prepare("SELECT pg_advisory_xact_lock(hashtext('network.linked_people.drain'))").get();
        const noted = await db.prepare(`DELETE FROM linked_person_changes WHERE id IN (
            SELECT id FROM linked_person_changes ORDER BY id LIMIT ? FOR UPDATE SKIP LOCKED) RETURNING platform, account_id`).all(limit);
        let queued = 0;
        for (const platform of [...new Set(noted.map((n) => n.platform))]) {
            const list = [...new Set(noted.filter((n) => n.platform === platform).map((n) => n.account_id))];
            const now = await byIds(db, platform, list);
            const before = new Map((await db.prepare(`SELECT account_id, answer_hash FROM linked_people_shown WHERE platform = ? AND account_id IN (${marks(list)})`)
                .all(platform, ...list)).map((r) => [r.account_id, r.answer_hash]));
            for (const id of list) {
                const hash = now.has(id) ? hashOf(now.get(id)) : null;
                if (hash === (before.get(id) || null)) continue;
                if (hash) await db.prepare(`INSERT INTO linked_people_shown (platform, account_id, answer_hash) VALUES (?, ?, ?)
                    ON CONFLICT (platform, account_id) DO UPDATE SET answer_hash = excluded.answer_hash`).run(platform, id, hash);
                else await db.prepare('DELETE FROM linked_people_shown WHERE platform = ? AND account_id = ?').run(platform, id);
                const ms = Date.now(), account = accountHash(platform, id);
                const env = {
                    event_id: ids.newId('event', ms), event_type: EVENT, version: 1, source: 'network',
                    actor: { type: 'system', id: 'network' }, timestamp: new Date(ms).toISOString(), visibility: 'internal',
                    subject: { type: 'linked_account', id: `${platform}:${account}` }, payload: { platform, account_hash: account },
                };
                assertValid('events.event-envelope@1', env);
                await eventRelay.writerFor(db).enqueue(env);
                queued++;
            }
        }
        return queued;
    });
    if (sent) { const live = eventRelay.outboxFor(db); if (live) live.kick(); }
    return sent;
}

let timer = null;
function start(db, { intervalMs = 3000, log = console } = {}) {
    if (timer) return;
    timer = setInterval(async () => { try { await drain(db); } catch (err) { log.warn && log.warn('[Linked people]', err.message); } }, intervalMs);
    if (timer.unref) timer.unref();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

module.exports = { CAPABILITY, APPROVED_CALLERS, PLATFORMS, MAX_ACCOUNTS, EVENT, accountHash, answers, internalRouter, drain, start, stop };
