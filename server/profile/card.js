'use strict';
const express = require('express');
const { SUBJECT_RE, publicSubject, profileUrl, avatarUrl } = require('./links');
const levels = require('../levels/store');
const follows = require('../identity/follows');
const aiTraining = require('../identity/ai-training');
const codeLinks = require('../identity/code-links');
const { staff } = require('openvibe-contracts');
const { SITES } = require('../frame/sites');
const TTL_MS = 30_000;
const MAX_CACHE = 2000;
const FIELDS = ['display_name', 'avatar_url', 'live', 'level', 'streak', 'badges_count', 'followers', 'active_sites', 'channel_url'];
const defaults = () => Object.fromEntries(FIELDS.map(k => [k, k !== 'active_sites']));
const object = value => { try { return typeof value === 'string' ? JSON.parse(value) : (value || {}); } catch { return {}; } };

function createUserCards({ db, profiles, selfToken = () => null, questUrl = 'http://127.0.0.1:4980', liveUrl = 'http://127.0.0.1:3000', fetchImpl = (...args) => fetch(...args), now = Date.now, identify = null }) {
    const cache = new Map();
    const pending = new Map();
    async function enabled() {
        const row = await db.prepare("SELECT value FROM site_settings WHERE key = 'user_card_enabled'").get();
        return row?.value === 'true';
    }
    async function json(base, path, token) {
        const response = await fetchImpl(String(base).replace(/\/+$/, '') + path, {
            headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
            signal: AbortSignal.timeout(2000), redirect: 'error',
        });
        if (!response.ok) throw new Error('Card source unavailable');
        return response.json();
    }
    async function policy(user) {
        const row = await db.prepare(`SELECT u.card_visibility, u.history_paused, u.history_keep_private, u.history_keep_mature,
            l.leaderboard, p.show_status, p.state FROM users u LEFT JOIN person_levels l ON l.user_id = u.id
            LEFT JOIN person_presence p ON p.subject_id = u.subject_id WHERE u.id = ?`).get(user.id);
        const visible = { ...defaults(), ...object(row.card_visibility) };
        const places = object(user.public_page_places);
        if (!Number(user.profile_public)) for (const key of FIELDS.slice(2)) visible[key] = false;
        if (places.live === false) { visible.live = false; visible.channel_url = false; }
        if (row.show_status === 0 || row.show_status === '0' || row.state === 'invisible') visible.live = false;
        if (row.leaderboard === false) visible.level = false;
        if (Number(row.history_paused) || Number(row.history_keep_private) || Number(row.history_keep_mature)) visible.active_sites = false;
        // A private profile's card carries no code links; public is part of the rules, so turning it off changes the key.
        return { visible, places, public: Number(user.profile_public) === 1 };
    }
    async function build(user, rules) {
        const { visible, places, public: isPublic } = rules;
        const out = { username: user.username, profile_url: profileUrl(user.username) };
        if (visible.display_name) out.display_name = user.display_name || user.username;
        if (visible.avatar_url) out.avatar_url = avatarUrl(user);
        const tasks = [];
        const hasSubject = SUBJECT_RE.test(user.subject_id || '');
        // §Z.3 (11-13): the subject, so the card's name wears its effect, hat and badge (Shared OV.names). A private
        // profile's card stays the bare minimum, as profile@1 does.
        if (publicSubject(user)) {
            out.subject = user.subject_id;
            out.identity_version = user.identity_version;
        }
        if (visible.level) tasks.push(levels.total(db, user.id).then(value => { out.level = value.level; }));
        if (visible.followers && hasSubject) tasks.push(follows.count(db, 'user', user.subject_id).then(value => { out.followers = Number(value); }));
        if (visible.badges_count && hasSubject) tasks.push(json(questUrl, `/api/v1/profiles/${encodeURIComponent(user.subject_id)}/badges`, selfToken('openvibe.quest', ['quest.badge.read'])).then(value => {
            if (Array.isArray(value.badges)) out.badges_count = value.badges.length;
        }).catch(() => {}));
        if (visible.streak && hasSubject) tasks.push(json(questUrl, `/api/v1/profiles/${encodeURIComponent(user.subject_id)}/streak`, selfToken('openvibe.quest', ['quest.badge.read'])).then(value => {
            if (Number.isSafeInteger(value.streak) && value.streak >= 0) out.streak = value.streak;
        }).catch(() => {}));
        if (hasSubject && (visible.live || visible.channel_url)) tasks.push(json(liveUrl, `/api/streams/channel/by-subject/${user.subject_id}?vodLimit=1&clipLimit=1`).then(value => {
            if (!value.channel || (value.channel.subject_id || value.channel.subject) !== user.subject_id || !Array.isArray(value.streams)) return;
            const url = `https://openvibe.live/u/${user.subject_id}`;
            if (visible.channel_url) out.channel_url = url;
            if (visible.live) out.live = { now: value.streams.length > 0, ...(value.streams.length ? { site: 'live', url } : {}) };
        }).catch(() => {}));
        if (visible.active_sites) tasks.push(db.prepare(`SELECT DISTINCT service FROM user_history
            WHERE user_id = ? AND updated_at >= (now() - interval '7 days')::text`).all(user.id).then(rows => {
            const services = new Set(rows.map(r => r.service));
            out.active_sites = SITES.filter(s => (services.has(s.id) || services.has(s.service)) && s.host
                && places[s.id] !== false && !(places.media === false && ['media-hub', 'pics', 'video'].includes(s.id)))
                .map(s => ({ id: s.id, name: s.name, url: `https://${s.host}` }));
        }));
        // Profiles linked by a code (server/identity/code-links.js shown), the same badges /@name draws; none on a
        // private profile, none when they cannot be read.
        tasks.push((isPublic ? codeLinks.shown(db, user.id) : Promise.resolve([])).catch(() => []).then(value => { out.code_links = value; }));
        await Promise.all(tasks);
        return out;
    }
    async function read(username) {
        const found = await profiles.find(username);
        if (!found) return null;
        if (found.moved) return { moved: found.moved };
        return readUser(found.user);
    }
    async function readUser(user) {
        // Recheck privacy and account eligibility on every read, including cache hits. A privacy change
        // changes the key immediately; an in-flight old build cannot overwrite the new policy's value.
        const rules = await policy(user);
        const key = JSON.stringify([user.id, user.subject_id, user.identity_version, user.username, user.display_name, rules]);
        const hit = cache.get(key);
        if (hit && now() - hit.at < TTL_MS) return hit.value;
        if (pending.has(key)) return pending.get(key);
        const task = build(user, rules).then(value => {
            cache.set(key, { at: now(), value });
            if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
            return value;
        }).finally(() => pending.delete(key));
        pending.set(key, task);
        return task;
    }
    // What the viewer can do with the person on the card (ask 287). Action descriptors are
    // plain data Shared renders: { id, label, href } opens somewhere, { id, label, method, path,
    // state } calls a Network route with the viewer's token (a report also carries its body).
    // Computed per request with the viewer's token — never cached, never stored. Without a
    // viewer (or for the viewer's own card) the card keeps only Profile/Channel.
    const staffCan = (viewer, capability) => !!(viewer && viewer.staff && staff.can(viewer.staff, capability));
    async function actionsFor(viewer, card) {
        // Only a public subject may appear in a link or action payload. Never let a delayed click
        // bind to a new owner of an old handle; omit subject actions for private/legacy profiles.
        const subject = card.subject;
        const acts = [{ id: 'profile', label: 'Profile', href: subject ? `https://openvibe.network/u/${subject}` : card.profile_url }];
        if (card.channel_url) acts.push({ id: 'channel', label: 'Channel', href: card.channel_url });
        if (!subject || !viewer?.subject || viewer.subject === subject) return acts;
        const blocks = require('../identity/blocks');
        const reports = require('../identity/user-reports');
        const [iBlocked, blockedMe] = await Promise.all([
            blocks.isBlocked(db, viewer.subject, subject),
            blocks.isBlocked(db, subject, viewer.subject),
        ]);
        const report = { id: 'report', label: 'Report', method: 'POST', path: '/api/v1/me/reports', body: { target: subject, reason: 'other', detail: '' }, state: { reported: await reports.hasOpen(db, viewer.subject, subject).catch(() => false) } };
        if (blockedMe && !iBlocked) return [...acts,
            { id: 'block', label: 'Block', method: 'PUT', path: `/api/v1/me/blocks/${subject}`, state: { blocked: false } },
            report];
        if (iBlocked) return [...acts,
            { id: 'unblock', label: 'Unblock', method: 'DELETE', path: `/api/v1/me/blocks/${subject}`, state: { blocked: true } },
            report];
        const follows = require('../identity/follows');
        const mutes = require('../identity/mutes');
        const friends = require('../identity/friends');
        const [following, muted, friendship] = await Promise.all([
            follows.status(db, 'channel', subject, viewer.subject).then((s) => !!s.following).catch(() => false),
            mutes.isMuted(db, viewer.subject, subject).catch(() => false),
            friends.stateOf(db, viewer.subject, subject).catch(() => 'none'),
        ]);
        const out = [...acts,
            // 12-19 (the owner: the one person card "lets you DM them, voice call"): Message opens the conversation with this
            // person (Chat finds or starts it), Call opens it ringing them (Chat's 1:1 call; ?call=1 asks to ring on open).
            // The account (subject) beside the name (review of #1528): Chat opens the conversation with that account, so a
            // link made before a rename never reaches whoever holds the name now.
            { id: 'message', label: 'Message', href: `https://openvibe.chat/messages/new?to=${encodeURIComponent(card.username)}&subject=${subject}` },
            { id: 'call', label: 'Call', href: `https://openvibe.chat/messages/new?to=${encodeURIComponent(card.username)}&subject=${subject}&call=1` },
            following
                ? { id: 'unfollow', label: 'Unfollow', method: 'DELETE', path: `/api/v1/me/follows/channel/${subject}`, state: { following: true } }
                : { id: 'follow', label: 'Follow', method: 'PUT', path: `/api/v1/me/follows/channel/${subject}`, state: { following: false } },
        ];
        if (friendship === 'friends') out.push({ id: 'unfriend', label: 'Unfriend', method: 'DELETE', path: `/api/v1/me/friends/${subject}`, state: { friendship } });
        else if (friendship === 'pending') out.push({ id: 'cancel-request', label: 'Requested', method: 'DELETE', path: `/api/v1/me/friends/${subject}`, state: { friendship } });
        else out.push({ id: 'add-friend', label: friendship === 'requested' ? 'Accept' : 'Add friend', method: 'PUT', path: `/api/v1/me/friends/${subject}`, state: { friendship } });
        out.push({ id: 'tip', label: 'Tip', href: `https://openvibe.tips/u/${subject}` });
        if (card.live && card.live.now === true && card.live.url) out.push({ id: 'watch', label: 'Watch together', href: card.live.url });
        out.push(muted
            ? { id: 'unmute', label: 'Unmute', method: 'DELETE', path: `/api/v1/me/mutes/${subject}`, state: { muted: true } }
            : { id: 'mute', label: 'Mute', method: 'PUT', path: `/api/v1/me/mutes/${subject}`, state: { muted: false } });
        out.push({ id: 'block', label: 'Block', method: 'PUT', path: `/api/v1/me/blocks/${subject}`, state: { blocked: false } });
        out.push(report);
        // Staff tools by capability (the role map lives in Contracts' staff-roles, not in this
        // read): moderators with the moderation log can jump to the queue that names this person.
        // 12-19 (Maticus, staff: the name pop lacked "admin stuff"): the person in the admin Users tab, which is the
        // owner's only (requireOwner), found by account (a username can change or be reused; the subject cannot).
        if (viewer && viewer.owner === true) {
            out.push({ id: 'staff-person', label: 'In admin', href: `https://openvibe.network/admin#users?search=${encodeURIComponent(subject)}` });
        }
        if (staffCan(viewer, 'staff.moderation.logs')) {
            out.push({ id: 'staff-review', label: 'Review queue', href: 'https://openvibe.network/admin/review' });
            // The admin panel's User reports tab, filtered to this person (it was the raw JSON queue).
            out.push({ id: 'staff-reports', label: 'User reports', href: `https://openvibe.network/admin#user-reports?target=${encodeURIComponent(subject)}` });
        }
        return out;
    }
    const handle = fn => async (req, res, next) => { try { await fn(req, res); } catch (e) { next(e); } };
    const api = handle(async (req, res) => {
        res.set('Cache-Control', 'no-store'); // Never let a browser/CDN outlive a privacy change.
        if (!await enabled()) return res.status(503).json({ error: 'user_card.disabled' });
        // Bind rendering and actions to the same server-side snapshot.
        const found = await profiles.find(req.params.username);
        if (!found) return res.status(404).json({ error: 'user_card.not_found' });
        if (found.moved) return res.redirect(307, `/api/v1/people/${encodeURIComponent(found.moved)}/card`);
        const [value, viewer] = await Promise.all([
            readUser(found.user),
            typeof identify === 'function' ? Promise.resolve().then(() => identify(req)).catch(() => null) : null,
        ]);
        const actions = await actionsFor(viewer, value);
        // "Use my public posts for AI training" off: the card says no training, as /@name does. Read per request, after
        // the build and outside its 30 s cache, so a switch turned off while the card was built still counts; a read that
        // fails counts as off (server/identity/ai-training.js).
        if (await aiTraining.offFor(db, found.user.id)) aiTraining.noTrainingHeaders(res);
        return res.json({ ...value, actions });
    });
    function settings(requireAuth) {
        const router = express.Router();
        router.use(requireAuth, (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
        router.get('/', handle(async (req, res) => {
            const row = await db.prepare('SELECT card_visibility FROM users WHERE id = ?').get(req.user.id);
            res.json({ ...defaults(), ...object(row.card_visibility) });
        }));
        router.put('/', handle(async (req, res) => {
            if (!req.body || Array.isArray(req.body) || !Object.keys(req.body).length || Object.entries(req.body).some(([k, v]) => !FIELDS.includes(k) || typeof v !== 'boolean')) {
                return res.status(400).json({ error: 'user_card.invalid_visibility' });
            }
            await db.prepare('UPDATE users SET card_visibility = card_visibility || ?::jsonb WHERE id = ?').run(JSON.stringify(req.body), req.user.id);
            const row = await db.prepare('SELECT card_visibility FROM users WHERE id = ?').get(req.user.id);
            res.json({ ...defaults(), ...object(row.card_visibility) });
        }));
        return router;
    }
    return { api, settings, read };
}
module.exports = { createUserCards, TTL_MS, MAX_CACHE };
