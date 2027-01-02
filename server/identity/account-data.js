'use strict';
const cache = require('openvibe-shared/cache-policy');
/**
 * Account export and deletion (roadmap WS-B task 7, ADR-033; Contracts 0.71.0).
 *
 * Export. The signed-in person starts a job (POST /api/v1/account/export: one open at a time, one a day). Network
 * queues network.account.export_requested; each service holding network.account.export.contribute pushes its part
 * (POST /internal/account-exports/:id/parts, network.account-export-part@1: JSON files of the subject's own rows).
 * When every expected service has answered, or at the 30-minute deadline, Network adds its own part and writes one
 * zip: README.txt, network/…, <service>/…. It stays downloadable by the same person for 7 days, then it is deleted.
 *
 * Deletion. A fresh sign-in (auth_time within 10 minutes) and the username typed out schedule it 30 days ahead
 * (POST /api/v1/account/deletion); until then the account works and DELETE cancels it. At the date, ONE transaction
 * erases what Network owns:
 *   - providers, sessions, OAuth tokens and codes, reset and verification tokens;
 *   - modules, follows and blocks both ways, notifications, preferences, push subscriptions, effects;
 *   - history, username history, the sign-in IP log and email log;
 *   - their cards in the network feed (feed_items), which no read lists and no later write stores again;
 *   - creator analytics (creator_streams: the person's stream titles, times and counts);
 *   - project memberships; a project the person owns passes to another owner or admin, else it is archived and
 *     its apps revoked;
 *   - the person's paired node principals, revoked and announced as network.link.revoked@1.
 * The OpenCoins balance is closed with one ledger entry (account_deleted); ledger rows stay. The user row becomes
 * a tombstone (username held without a public association, email, password and profile cleared, deleted_at), as do accounts merged into it;
 * the subject is never reused and resolves as deleted. Its tokens are revoked strictly, and network.account.deleted
 * is queued. Each service erases its own rows and confirms (POST /internal/account-deletions/:id/confirmations,
 * network.account-deletion-confirmation@1); staff (staff.users.manage) see what is still outstanding.
 */
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ids, validate, staff } = require('openvibe-contracts');
const eventRelay = require('../developer/event-relay');
const agents = require('../developer/agents');
const wallet = require('../coins/wallet');
const revocation = require('../auth/revocation');
const { protectedOwner } = require('../auth/owner-guard');
const zip = require('../utils/zip');

const EXPORT_DEADLINE_MS = 30 * 60 * 1000;
const EXPORT_KEEP_MS = 7 * 86400000;
const EXPORT_EVERY_MS = 24 * 3600 * 1000;
const PART_MAX_BYTES = 20 * 1024 * 1024;
const GRACE_MS = 30 * 86400000;
const FRESH_SIGN_IN_S = 10 * 60;
const ROW_LIMIT = 5000;
const CONTRIBUTE = 'network.account.export.contribute';
const CONFIRM = 'network.account.deletion.confirm';
const SELF_AUDIENCE = 'openvibe.network';
const ID_RE = { exp: /^exp_[0-9A-HJKMNP-TV-Z]{26}$/, del: /^del_[0-9A-HJKMNP-TV-Z]{26}$/ };
// Columns never exported: secrets, their hashes, one-time codes, push keys.
const SECRET_COL = /(^|_)(token|secret|hash|password|code|p256dh|auth|keys?)($|_)/i;

class AccountDataError extends Error {
    constructor(status, code, detail, extra) { super(detail); this.status = status; this.code = code; this.extra = extra; }
}

const iso = (ms) => new Date(ms).toISOString();

async function ensureSchema(db) { /* the schema is migrations/NNNN_*.sql (plan T2); nothing is created at runtime */ }

const tableExists = async (db, name) => !!await db.prepare("SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?").get(name);
const columnsOf = async (db, table) => (await db.prepare('SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?').all(table)).map((c) => c.column_name);

/** The services expected to answer: every principal holding the capability for Network. */
async function expectedServices(db, capability) {
    if (!await tableExists(db, 'principal_grants')) return [];
    return (await db.prepare(`SELECT DISTINCT client_id FROM principal_grants WHERE capability = ? AND audience = ? AND revoked_at IS NULL
                       AND (expires_at IS NULL OR expires_at > ov_now()) ORDER BY client_id`).all(capability, SELF_AUDIENCE)).map((r) => r.client_id);
}

function envelope(type, payload, subject, at) {
    const env = {
        event_id: ids.newId('event', Date.parse(at)), event_type: type, version: 1, source: 'network',
        actor: { type: 'user', id: subject }, timestamp: at, visibility: 'internal', subject: { type: 'user', id: subject }, payload,
    };
    const v = validate('events.event-envelope@1', env);
    const pv = validate(`${type}@1`, payload);
    if (!v.valid || !pv.valid) throw new Error(`account-data: bad ${type}: ${JSON.stringify((v.errors || []).concat(pv.errors || [])).slice(0, 300)}`);
    return env;
}

function kick(db) { try { const live = eventRelay.outboxFor(db); if (live) live.kick(); } catch { /* the relay polls anyway */ } }

function assertPerson(user) {
    if (!user || user.is_anon) throw new AccountDataError(400, 'account.guest', 'a guest account has nothing to export or delete');
    if (user.deleted_at) throw new AccountDataError(410, 'account.deleted', 'this account was deleted');
    if (!ids.isSubjectId('user', user.subject_id)) throw new AccountDataError(400, 'account.no_subject', 'this account has no subject');
}

// ── Export ─────────────────────────────────────────────────────

async function exportView(db, row) {
    const parts = await db.prepare('SELECT service, files, bytes FROM account_export_parts WHERE export_id = ? ORDER BY service').all(row.id);
    const got = new Map(parts.map((p) => [p.service, p]));
    const built = row.services ? JSON.parse(row.services) : null;
    const services = built || [...new Set([...JSON.parse(row.expected || '[]'), ...got.keys()])].sort().map((s) => (got.has(s)
        ? { service: s, status: 'received', files: got.get(s).files, bytes: got.get(s).bytes }
        : { service: s, status: row.status === 'pending' ? 'waiting' : 'missing' }));
    const out = { export_id: row.id, status: row.status, requested_at: row.requested_at, deadline: row.deadline, services };
    if (row.ready_at) out.ready_at = row.ready_at;
    if (row.expires_at) out.expires_at = row.expires_at;
    if (row.size_bytes != null) out.size_bytes = row.size_bytes;
    return out;
}

/** The person starts an export → { status: 201|200, body: network.account-export@1 }. */
async function startExport(db, user, { now = Date.now() } = {}) {
    await ensureSchema(db);
    assertPerson(user);
    const open = await db.prepare("SELECT * FROM account_exports WHERE user_id = ? AND status = 'pending' ORDER BY requested_at DESC LIMIT 1").get(user.id);
    if (open) return { status: 200, row: open, body: await exportView(db, open) };
    const recent = await db.prepare("SELECT requested_at FROM account_exports WHERE user_id = ? AND status != 'failed' AND requested_at > ? ORDER BY requested_at DESC LIMIT 1")
        .get(user.id, iso(now - EXPORT_EVERY_MS));
    if (recent) {
        const retry = Math.ceil((Date.parse(recent.requested_at) + EXPORT_EVERY_MS - now) / 1000);
        throw new AccountDataError(429, 'export.too_soon', 'one export a day: the last one is still available below', { retry_after: retry });
    }
    const id = `exp_${ids.ulid(now)}`;
    const requestedAt = iso(now);
    const deadline = iso(now + EXPORT_DEADLINE_MS);
    const expected = await expectedServices(db, CONTRIBUTE);
    await db.tx(async () => {
        await db.prepare('INSERT INTO account_exports (id, user_id, subject, expected, requested_at, deadline) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, user.id, user.subject_id, JSON.stringify(expected), requestedAt, deadline);
        await eventRelay.writerFor(db).enqueue(envelope('network.account.export_requested', { export_id: id, subject: user.subject_id, requested_at: requestedAt, deadline }, user.subject_id, requestedAt));
    });
    kick(db);
    const row = await db.prepare('SELECT * FROM account_exports WHERE id = ?').get(id);
    return { status: 201, row, body: await exportView(db, row) };
}

/** A service's part → network.account-data-receipt@1. */
async function receivePart(db, exportId, service, body, { now = Date.now() } = {}) {
    await ensureSchema(db);
    const v = validate('network.account-export-part@1', body);
    if (!v.valid) throw new AccountDataError(400, 'export.invalid_part', JSON.stringify(v.errors).slice(0, 300));
    const row = ID_RE.exp.test(String(exportId)) ? await db.prepare('SELECT * FROM account_exports WHERE id = ?').get(exportId) : null;
    if (!row) throw new AccountDataError(404, 'export.not_found', 'no such export');
    if (body.subject !== row.subject) throw new AccountDataError(400, 'export.wrong_subject', "the part's subject is not the export's");
    if (row.status !== 'pending' || now > Date.parse(row.deadline)) throw new AccountDataError(409, 'export.closed', 'this export was already built');
    const names = body.files.map((f) => f.name);
    if (new Set(names).size !== names.length) throw new AccountDataError(400, 'export.duplicate_file', 'two files with the same name');
    const text = JSON.stringify(body);
    const bytes = Buffer.byteLength(text);
    if (bytes > PART_MAX_BYTES) throw new AccountDataError(413, 'export.part_too_large', 'a part is at most 20 MB');
    // The export may have been built since it was read above: check again under the row's lock as the part is written,
    // so a receipt is only ever given for a part the archive will hold (maybeBuild takes the same lock to commit).
    const had = await db.tx(async () => {
        const cur = await db.prepare('SELECT status FROM account_exports WHERE id = ? FOR UPDATE').get(row.id);
        if (!cur || cur.status !== 'pending') throw new AccountDataError(409, 'export.closed', 'this export was already built');
        const was = !!await db.prepare('SELECT 1 FROM account_export_parts WHERE export_id = ? AND service = ?').get(row.id, service);
        await db.prepare('INSERT INTO account_export_parts (export_id, service, received_at, files, bytes, body) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (export_id, service) DO UPDATE SET received_at = excluded.received_at, files = excluded.files, bytes = excluded.bytes, body = excluded.body')
            .run(row.id, service, iso(now), body.files.length, bytes, text);
        return was;
    });
    return { id: row.id, service, received_at: iso(now), replaced: had };
}

/** Rows about a person from one table, secrets left out, newest first, at most ROW_LIMIT. */
async function rowsOf(db, table, where, params, { omit = [] } = {}) {
    if (!await tableExists(db, table)) return { rows: [], truncated: false };
    const cols = (await columnsOf(db, table)).filter((c) => !SECRET_COL.test(c) && !omit.includes(c));
    if (!cols.length) return { rows: [], truncated: false };
    // Newest first: the `seq` identity when the table has one (migrations 0003), else the primary key.
    const order = cols.includes('seq') ? 'ORDER BY seq DESC ' : cols.includes('id') ? 'ORDER BY id DESC ' : '';
    const rows = await db.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE ${where} ${order}LIMIT ${ROW_LIMIT + 1}`).all(...params);
    return { rows: rows.slice(0, ROW_LIMIT), truncated: rows.length > ROW_LIMIT };
}

/** The root account and every account folded into it, directly or through another folded account, in id order. */
async function foldedAccountIds(db, userId) {
    return await db.prepare(`WITH RECURSIVE tree(id) AS (
        SELECT id FROM users WHERE id = ?
        UNION
        SELECT u.id FROM users u JOIN tree t ON u.merged_into = t.id
    ) SELECT id FROM tree ORDER BY id`).pluck().all(userId);
}
/** Every subject of the root account and its direct/nested folded accounts (one export or erasure covers them all). */
async function foldedSubjects(db, userId) {
    const rows = await db.prepare(`WITH RECURSIVE tree(id, subject_id) AS (
        SELECT id, subject_id FROM users WHERE id = ?
        UNION
        SELECT u.id, u.subject_id FROM users u JOIN tree t ON u.merged_into = t.id
    ) SELECT id, subject_id FROM tree ORDER BY id`).all(userId);
    return [...new Set(rows.map((r) => r.subject_id).filter(Boolean))];
}

/**
 * Levels (W3-RIGHTS-03): the person's own experience and totals, and those still held under every account folded into
 * it, directly or through another folded account. These are the same rows erasure deletes. A fold moves no Levels row,
 * so each row appears once, under the account that earned it (its user_id): nothing is counted twice.
 *
 * The account's own rows keep their own ROW_LIMIT, exactly as before folded history was exported, so a fold never
 * costs the person history their export already held. The folded accounts' rows share one more ROW_LIMIT (the archive
 * stays bounded however many accounts were folded), and a cut in either part marks the file. The fold set is a
 * subquery, never a parameter list, and every read is in one read-only snapshot: an award or fold that commits
 * meanwhile shows in the totals and the events together or in neither.
 */
async function levelsPart(db, userId) {
    const folded = `user_id IN (WITH RECURSIVE tree(id) AS (
        SELECT id FROM users WHERE merged_into = ?
        UNION
        SELECT u.id FROM users u JOIN tree t ON u.merged_into = t.id
    ) SELECT id FROM tree WHERE id <> ?)`;
    return db.tx(async () => {
        const ownEvents = await rowsOf(db, 'experience_events', 'user_id = ?', [userId]);
        const foldedEvents = await rowsOf(db, 'experience_events', folded, [userId, userId]);
        const ownTotals = await rowsOf(db, 'person_levels', 'user_id = ?', [userId]);
        const foldedTotals = await rowsOf(db, 'person_levels', folded, [userId, userId]);
        const totals = { rows: [...ownTotals.rows, ...foldedTotals.rows], truncated: ownTotals.truncated || foldedTotals.truncated };
        return {
            content: { totals, events: [...ownEvents.rows, ...foldedEvents.rows] },
            truncated: ownEvents.truncated || foldedEvents.truncated || totals.truncated,
        };
    }, { isolation: 'repeatable read', readOnly: true });
}

/** Network's own part: { files: [{ name, content }], truncated: [] }. */
async function networkPart(db, userId) {
    const u = await db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    const files = [];
    const truncated = [];
    const cutFile = (name) => { if (!truncated.includes(name)) truncated.push(name); };
    const add = (name, content, cut) => { files.push({ name, content }); if (cut) cutFile(name); };
    // A limited read that lands inside a file (W3-RIGHTS-02): a cut there marks that file, so Network is never called
    // complete while one of its files holds only the first ROW_LIMIT rows.
    const rowsFor = async (name, table, where, params, opts) => { const r = await rowsOf(db, table, where, params, opts); if (r.truncated) cutFile(name); return r; };
    const keep = ['id', 'username', 'email', 'display_name', 'avatar_url', 'bio', 'role', 'profile_color', 'created_at', 'updated_at', 'last_seen',
        'email_verified', 'email_verified_at', 'name_effect', 'particle_effect', 'history_paused', 'history_agents_allowed', 'history_keep_private', 'history_keep_mature', 'history_agents_read_at', 'history_agents_read_items', 'history_agents_reads', 'history_agents_forget_seq', 'history_agents_forget_at', 'history_ai_allowed', 'history_ai_read_at', 'history_ai_read_items', 'card_visibility', 'subject_id',
        'ai_training_opt_out', 'ai_training_revision', 'profile_pics_share'];
    const account = {};
    for (const k of keep) if (k in u) account[k] = u[k];
    add('account.json', account);
    const byUser = async (name, table, opts) => { const r = await rowsOf(db, table, 'user_id = ?', [u.id], opts); add(name, r.rows, r.truncated); };
    await byUser('sign_in_providers.json', 'linked_accounts');
    await byUser('link_codes.json', 'link_codes');
    // Profiles linked by a code that an account merged into this one still holds: the person's too (code-links.js held),
    // and erased with them below.
    const mergedIds = (await foldedAccountIds(db, u.id)).filter((id) => Number(id) !== Number(u.id));
    if (mergedIds.length) {
        const r = await rowsOf(db, 'linked_accounts', `proof = 'code' AND user_id IN (${mergedIds.map(() => '?').join(',')})`, mergedIds);
        add('code_links_merged.json', r.rows, r.truncated);
    }
    await byUser('sessions.json', 'user_sessions');
    const subjects = await foldedSubjects(db, u.id);
    if (subjects.length) {
        // Linked streaming/outside accounts (plan-restream B1): metadata only, never the encrypted credential, for
        // the person and every account folded into it directly or through another folded account.
        const inS = `(${subjects.map(() => '?').join(',')})`;
        const connections = await rowsOf(db, 'connections', `subject_id IN ${inS}`, subjects, { omit: ['secret_enc'] });
        add('connections.json', connections.rows, connections.truncated);
        const grants = await rowsOf(db, 'connection_grants', `subject_id IN ${inS}`, subjects);
        add('connection_grants.json', grants.rows, grants.truncated);
        // Domains proven for a private network (plan 167): the domain and its state; the TXT value is left out.
        const meshDomains = await rowsOf(db, 'mesh_domains', `subject IN ${inS}`, subjects);
        add('mesh_domains.json', meshDomains.rows, meshDomains.truncated);
        // The names proposed for their machines under those domains (stored only, never published).
        const meshNames = await rowsOf(db, 'mesh_names', `subject IN ${inS}`, subjects);
        add('mesh_names.json', meshNames.rows, meshNames.truncated);
    }
    for (const table of ['user_mfa', 'mfa_recovery_codes', 'mfa_challenges', 'mfa_devices', 'user_passkeys', 'passkey_challenges']) {
        await byUser(`${table}.json`, table, { omit: ['generation', 'challenge', 'binding', 'public_key', 'passkey_handle'] });
    }
    await byUser('oauth_grants.json', 'oauth_tokens');
    await byUser('notifications.json', 'notifications');
    // Live go-live notice bookkeeping (stream_live_announcements, stream_live_ends, stream_live_locks): keyed by
    // this account's Network user id, with the display name/end times and per-streamer serialization rows.
    // The column is the person's own numeric account id, not a credential (never filtered by the secret-name regex).
    const liveBookkeeping = async (table) => await tableExists(db, table)
        ? await db.prepare(`SELECT * FROM ${table} WHERE streamer_key = ? ORDER BY 1`).all(String(u.id)) : [];
    add('stream-live.json', {
        announcements: await liveBookkeeping('stream_live_announcements'),
        ends: await liveBookkeeping('stream_live_ends'),
        locks: await liveBookkeeping('stream_live_locks'),
    });
    // Group conversations (plan §AD.19): the groups they are in and what they said there.
    if (u.subject_id) {
        add('groups.json', (await rowsFor('groups.json', 'frame_group_members', "kind = 'person' AND subject = ?", [u.subject_id])).rows);
        const said = await rowsOf(db, 'frame_group_messages', "by_subject = ? AND from_kind = 'person'", [u.subject_id]);
        add('group-messages.json', said.rows, said.truncated);
    }
    const prefs = (await rowsFor('preferences.json', 'user_preferences', 'user_id = ?', [u.id])).rows[0] || null;
    add('preferences.json', {
        display: prefs,
        notifications: (await rowsFor('preferences.json', 'notification_preferences', 'user_id = ?', [u.id])).rows,
        quiet_hours: (await rowsFor('preferences.json', 'notification_quiet_hours', 'user_id = ?', [u.id])).rows[0] || null,
        effects: (await rowsFor('preferences.json', 'user_effects', 'user_id = ?', [u.id])).rows,
        push_devices: (await rowsFor('preferences.json', 'push_subscriptions', 'user_id = ?', [u.id], { omit: ['endpoint'] })).rows,
        theme_history: (await rowsFor('preferences.json', 'user_theme_history', 'user_id = ?', [u.id])).rows,
        theme_site_overrides: (await rowsFor('preferences.json', 'user_theme_site_overrides', 'user_id = ?', [u.id])).rows,
    });
    // The menu's "Choose your feeds" (2026-11-07): the choice sits in the preferences row above; its own file makes
    // it readable without opening preferences.json. Never chosen reads as { on: null }, exactly as the route answers.
    let feeds = prefs && prefs.menu_feeds;
    if (typeof feeds === 'string') { try { feeds = JSON.parse(feeds); } catch { feeds = null; } }
    add('menu-feeds.json', feeds && typeof feeds === 'object' && Array.isArray(feeds.order) && Array.isArray(feeds.off)
        ? feeds : feeds && Array.isArray(feeds.on) ? { order: feeds.on, off: [], updated_at: feeds.updated_at || null }
            : { order: [], off: [], updated_at: null });
    let home = prefs && prefs.home_screen;
    if (typeof home === 'string') { try { home = JSON.parse(home); } catch { home = null; } }
    add('home-screen.json', home && typeof home === 'object' && Array.isArray(home.home) && Array.isArray(home.folders)
        ? home : { home: [], folders: [], updated_at: null });
    // People's own controls (2026-11-11): every layout they made, the active one included, with the
    // catalog fields the store keeps. A share token is exported as the token: it is the person's own link.
    add('layouts.json', await tableExists(db, 'ui_layouts')
        ? (await db.prepare(`SELECT id, surface, surface_version, device, name, doc, active, sharing, share_token, published_at, revision, created_at, updated_at
                             FROM ui_layouts WHERE subject_id = ? ORDER BY created_at`).all(u.subject_id)).map((r) => ({
            ...r, doc: typeof r.doc === 'string' ? (() => { try { return JSON.parse(r.doc); } catch { return r.doc; } })() : r.doc, active: !!r.active,
        })) : []);
    await byUser('history.json', 'user_history');
    // P1 raw requests collected under this account or one folded into it (nested folds too, as erasure deletes them);
    // omit cross-request pseudonyms from the personal ZIP.
    if (await tableExists(db, 'analytics_p1_events')) {
        const raw = await require('../analytics/p1-store').exportFor(db, subjects, ROW_LIMIT);
        add('analytics-requests.json', raw.rows, raw.truncated);
    }
    // The Dock's state (the Dock plan 2026-10-30, K-D1): the little floating surface every OpenVibe site draws.
    for (const [file, table] of [['action-failure-dismissals.json', 'action_failure_dismissals'], ['action-retries.json', 'action_retry_results'],
        ['speech-allowance.json', 'speech_allowance_pauses']]) {
        const kept = await rowsFor(file, table, 'subject = ?', [u.subject_id]);
        add(file, kept.rows, kept.truncated);
    }
    add('dock.json', await tableExists(db, 'dock_states')
        ? await db.prepare('SELECT subject, state, updated_at FROM dock_states WHERE subject = ?').all(u.subject_id) : []);
    // The consent registry (L24): every choice and every change, the person's own rows (revoked ones included).
    add('consents.json', await require('../consent').exportOf(db, u.subject_id));
    add('username_legacy_display.json', (await rowsFor('username_legacy_display.json', 'username_legacy_display', 'user_id = ?', [u.id])).rows);
    add('username_history.json', (await rowsFor('username_history.json', 'username_history', 'user_id = ?', [u.id], { omit: ['changed_by'] })).rows);
    await byUser('username_made_up.json', 'username_made_up');
    await byUser('profile_changes.json', 'user_profile_changes');
    await byUser('sign_in_log.json', 'ip_log');
    await byUser('emails_sent.json', 'email_delivery_log');
    const experience = await levelsPart(db, u.id);
    add('experience.json', experience.content, experience.truncated);
    const coins = await rowsOf(db, 'coin_transactions', 'user_id = ?', [u.id]);
    add('opencoins.json', { balance: (await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(u.id) || { balance: 0 }).balance, ledger: coins.rows }, coins.truncated);
    add('modules.json', await tableExists(db, 'user_modules') ? (await db.prepare('SELECT namespace, version, revision, data, updated_at FROM user_modules WHERE subject_id = ? ORDER BY namespace').all(u.subject_id))
        .map((m) => { let data = m.data; try { data = JSON.parse(m.data); } catch { /* kept as text */ } return { ...m, data }; }) : []);
    const follows = await rowsOf(db, 'user_follows', 'follower_subject = ?', [u.subject_id]);
    const followers = await tableExists(db, 'user_follows') ? (await db.prepare("SELECT COUNT(*) AS n FROM user_follows WHERE target_id = ? AND active = 1").get(u.subject_id)).n : 0;
    add('follows.json', { following: follows.rows, followers_count: followers }, follows.truncated);
    add('blocks.json', (await rowsFor('blocks.json', 'user_blocks', 'blocker_subject = ?', [u.subject_id])).rows);
    // Topic alerts (R1220-0931-3): the topics they follow, the items they were alerted about once, and the feed items a
    // service named them as the author of — for the person and every account folded into it.
    {
        const ids = await foldedAccountIds(db, u.id);
        const inU = `(${ids.map(() => '?').join(',')})`;
        const followsT = await rowsOf(db, 'topic_follows', `user_id IN ${inU}`, ids);
        const sent = await rowsOf(db, 'topic_alert_sent', `user_id IN ${inU}`, ids);
        const daily = await rowsOf(db, 'topic_alert_daily', `user_id IN ${inU}`, ids);
        const authored = subjects.length
            ? await rowsOf(db, 'feed_item_authors', `actor_subject IN (${subjects.map(() => '?').join(',')})`, subjects)
            : { rows: [], truncated: false };
        add('topic-alerts.json', { follows: followsT.rows, alerted: sent.rows, daily_counts: daily.rows, authored: authored.rows },
            followsT.truncated || sent.truncated || daily.truncated || authored.truncated);
    }
    // Saved, across the network (plan 10.1): what they saved on every site.
    const saved = await rowsOf(db, 'saved_items', 'user_id = ?', [u.id]);
    add('saved.json', saved.rows, saved.truncated);
    // One-time confirmations (12-12, ov-gate): what they confirmed once and when (18+ is the account's own flag, above).
    add('confirmations.json', (await rowsFor('confirmations.json', 'person_confirmations', 'user_id = ?', [u.id])).rows);
    // Ask 287: who they muted and friended, and the reports they filed. These are the person's own
    // rows; a report about them names them as the target, so it is not their export.
    add('mutes.json', (await rowsFor('mutes.json', 'user_mutes', 'muter_subject = ?', [u.subject_id])).rows);
    add('friends.json', (await rowsFor('friends.json', 'user_friends', 'user_subject = ?', [u.subject_id])).rows);
    add('reports.json', (await rowsFor('reports.json', 'user_reports', 'reporter_subject = ?', [u.subject_id])).rows);
    // Presence (plan X9): the chosen state, status line, emoji, switch and the heartbeat times. No last seen
    // beyond the heartbeat the person's own tabs sent.
    add('presence.json', (await rowsFor('presence.json', 'person_presence', 'subject_id = ?', [u.subject_id])).rows);
    // Sharing (design 2026-11-06): the same rows erasure deletes, for the person and every folded account: what was
    // shared with them, what they shared and with whom, the ownership transfers either way and their @name checks.
    const inShare = `(${subjects.map(() => '?').join(',')})`;
    const shareRows = async (table, where, twice) => subjects.length
        ? await rowsFor('sharing.json', table, where, twice ? [...subjects, ...subjects] : subjects) : { rows: [], truncated: false };
    const sharedWithMe = await shareRows('share_grants', `recipient_subject IN ${inShare}`);
    const sharedByMe = await shareRows('share_grants', `owner_subject IN ${inShare}`);
    const transfers = await shareRows('share_transfers', `from_subject IN ${inShare} OR to_subject IN ${inShare}`, true);
    // The @name checks are keyed by account, not subject: every folded account's checks, as erasure deletes them.
    const accountIds = await foldedAccountIds(db, u.id);
    const nameChecks = await rowsFor('sharing.json', 'share_name_checks', `user_id IN (${accountIds.map(() => '?').join(',')})`, accountIds);
    add('sharing.json', {
        shared_with_me: sharedWithMe.rows, shared_by_me: sharedByMe.rows, transfers: transfers.rows, name_checks: nameChecks.rows,
    });
    // The latest version Network kept of each of their Today streams (the events consumer's today_event_states).
    add('today_streams.json', (await rowsFor('today_streams.json', 'today_event_states', 'owner_subject = ?', [u.subject_id])).rows);
    // The OpenVibe exit's rows (server/link/exit.js) for the person and every account folded into it, the same rows
    // erasure deletes. Their bytes through an exit, one row a day (kept two days):
    const inExit = `(${subjects.map(() => '?').join(',')})`;
    const exitRows = async (name, table, where, opts) => (subjects.length ? (await rowsFor(name, table, `${where} IN ${inExit}`, subjects, opts)).rows : []);
    add('browsing_exit.json', await exitRows('browsing_exit.json', 'link_exit_usage', "scope = 'person' AND holder"));
    // The abuse log's streams of theirs (the last 30 days, or longer under a complaint's hold). Whether and when a
    // complaint holds a row, and its words, are staff's handling of someone else's report: they stay out.
    add('browsing_exit_log.json', await exitRows('browsing_exit_log.json', 'link_exit_log', 'owner_subject', { omit: ['held_for', 'held_at'] }));
    add('developer_projects.json', {
        owned: (await rowsFor('developer_projects.json', 'dev_projects', 'owner_subject = ?', [u.subject_id])).rows,
        memberships: (await rowsFor('developer_projects.json', 'dev_project_members', 'subject_id = ?', [u.subject_id], { omit: ['added_by'] })).rows,
        // The agents that act for this person (WS-Z2); who revoked one may be someone else, so revoked_by stays out.
        agents: (await rowsFor('developer_projects.json', 'dev_agents', 'owner_subject = ?', [u.subject_id], { omit: ['revoked_by'] })).rows,
    });
    add('moderation.json', (await rowsFor('moderation.json', 'moderation_audit', 'target_subject = ?', [u.subject_id], { omit: ['actor_subject'] })).rows);
    return { files, truncated };
}

/**
 * What one service's part holds, in four separate words (W3-RIGHTS-02): missing (it did not answer), cut (it named
 * files cut at its limit), complete (it sent the list and named none) and received (it sent no list, so it said
 * neither). A part without a list is never called complete.
 */
function sectionState(s) {
    if (s.status !== 'received') return 'missing';
    if (!Array.isArray(s.truncated)) return 'received';
    return s.truncated.length ? 'cut' : 'complete';
}

function readme(row, sections, now) {
    const lines = [
        'OpenVibe account export',
        `Export ${row.id} for ${row.subject}, requested ${row.requested_at}, built ${iso(now)}.`,
        '',
        'Each folder is one service\'s part: the rows it keeps about you, as JSON. Secrets (passwords, tokens and their',
        'hashes) are never included. Media files themselves are downloaded from the links in the media part.',
        '',
    ];
    const by = (state) => sections.filter((s) => sectionState(s) === state).map((s) => s.service);
    const missing = by('missing');
    const cut = by('cut');
    if (missing.length) lines.push(`Missing services: ${missing.join(', ')}. They did not answer in time, so nothing of theirs is in this copy.`);
    if (cut.length) lines.push(`Cut files: ${cut.join(', ')} cut some files at a limit, so those files are not whole. Each is named below.`);
    if (!missing.length && !cut.length) {
        lines.push(by('received').length ? 'Every service answered, and none said a file was cut.' : 'Complete: every service sent all of its files.');
    }
    lines.push('');
    for (const s of sections) {
        const state = sectionState(s);
        const note = s.note ? ` (${s.note})` : '';
        if (state === 'missing') lines.push(`${s.service}: MISSING (it did not answer before ${row.deadline}; ask for a new export later)`);
        else if (state === 'cut') lines.push(`${s.service}: CUT, ${s.files} file(s); cut at the service's row limit: ${s.truncated.join(', ')}${note}`);
        else if (state === 'complete') lines.push(`${s.service}: COMPLETE, ${s.files} file(s)${note}`);
        else lines.push(`${s.service}: ${s.files} file(s); it does not say whether any file was cut${note}`);
    }
    return lines.join('\n') + '\n';
}

/** Build the archive when every expected service answered, at the deadline, or when forced. → true if built. */
async function maybeBuild(db, exportId, { dir, now = Date.now(), force = false, notify } = {}) {
    await ensureSchema(db);
    const row = await db.prepare('SELECT * FROM account_exports WHERE id = ?').get(exportId);
    if (!row || row.status !== 'pending') return false;
    const expected = JSON.parse(row.expected || '[]');
    const partsSql = 'SELECT service, received_at, files, bytes, body, md5(body) AS h FROM account_export_parts WHERE export_id = ? ORDER BY service';
    const parts = await db.prepare(partsSql).all(row.id);
    const seen = (list) => JSON.stringify(list.map((p) => [p.service, p.received_at, p.h]));
    const got = new Set(parts.map((p) => p.service));
    if (!force && now < Date.parse(row.deadline) && !expected.every((s) => got.has(s))) return false;
    let tmp = null;
    try {
        const own = await networkPart(db, row.user_id);
        const sections = [{ service: 'network', status: 'received', files: own.files.length, truncated: own.truncated }];
        const entries = own.files.map((f) => ({ name: `network/${f.name}`, data: JSON.stringify(f.content, null, 2) }));
        for (const p of parts) {
            const b = JSON.parse(p.body || '{"files":[]}');
            // A part's list is kept as sent (each name once); a part without one stays without one.
            sections.push({ service: p.service, status: 'received', files: b.files.length, truncated: Array.isArray(b.truncated) ? [...new Set(b.truncated)] : undefined, note: b.note });
            for (const f of b.files) entries.push({ name: `${p.service}/${f.name}`, data: JSON.stringify(f.content, null, 2) });
        }
        for (const s of expected) if (!got.has(s)) sections.push({ service: s, status: 'missing' });
        entries.unshift({ name: 'README.txt', data: readme(row, sections, now) });
        const buf = zip.build(entries, { date: new Date(now) });
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const file = path.join(dir, `${row.id}.zip`);
        tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        fs.writeFileSync(tmp, buf, { mode: 0o600 });
        const status = expected.every((s) => got.has(s)) ? 'ready' : 'partial';
        const services = sections.map((s) => (s.status === 'received'
            ? { service: s.service, status: 'received', files: s.files, bytes: s.service === 'network' ? Buffer.byteLength(JSON.stringify(own.files)) : parts.find((p) => p.service === s.service).bytes,
                ...(Array.isArray(s.truncated) ? { truncated: [...new Set(s.truncated)].slice(0, 64) } : {}) }
            : { service: s.service, status: 'missing' }));
        const anyCut = sections.some((s) => sectionState(s) === 'cut');
        // Commit only if this build is still the export's: another build (the last part's request, a second part at
        // the same moment, the sweep) may have finished first, or a part may have arrived while this one ran. Then
        // this archive is dropped, the other build's file is left alone and nobody is told twice; a newer part is
        // built by its own request's call (or the next sweep).
        const won = await db.tx(async () => {
            const cur = await db.prepare('SELECT status FROM account_exports WHERE id = ? FOR UPDATE').get(row.id);
            if (!cur || cur.status !== 'pending') return false;
            if (seen(await db.prepare(partsSql).all(row.id)) !== seen(parts)) return false;
            await db.prepare('UPDATE account_exports SET status = ?, ready_at = ?, expires_at = ?, size_bytes = ?, services = ? WHERE id = ?')
                .run(status, iso(now), iso(now + EXPORT_KEEP_MS), buf.length, JSON.stringify(services), row.id);
            await db.prepare('UPDATE account_export_parts SET body = NULL WHERE export_id = ?').run(row.id);
            fs.renameSync(tmp, file);
            tmp = null;
            return true;
        });
        if (!won) return false;
        if (notify) {
            try {
                notify(row.user_id, { title: 'Your data export is ready', message: `${status === 'ready' ? '' : 'Some services did not answer in time; the archive says which. '}${anyCut ? 'Some files were cut at a limit; the archive names them. ' : ''}Download it from your account page within 7 days.` });
            } catch { /* the page shows it anyway */ }
        }
        return true;
    } catch (e) {
        // Only a build still pending fails: a build another call already finished stays as it is.
        await db.prepare("UPDATE account_exports SET status = 'failed', error = ? WHERE id = ? AND status = 'pending'").run(String(e.message).slice(0, 300), row.id);
        console.error('[AccountData] export build failed:', row.id, e.message);
        return false;
    } finally {
        if (tmp) { try { fs.rmSync(tmp, { force: true }); } catch { /* nothing to remove */ } }
    }
}

async function exportFile(db, user, exportId, { dir, now = Date.now() } = {}) {
    await ensureSchema(db);
    const row = ID_RE.exp.test(String(exportId)) ? await db.prepare('SELECT * FROM account_exports WHERE id = ? AND user_id = ?').get(exportId, user.id) : null;
    if (!row) throw new AccountDataError(404, 'export.not_found', 'no such export');
    if (row.status === 'pending') throw new AccountDataError(409, 'export.pending', 'this export is still being gathered');
    if (!['ready', 'partial'].includes(row.status) || Date.parse(row.expires_at) < now) throw new AccountDataError(410, 'export.expired', 'this export is no longer available');
    return { row, file: path.join(dir, `${row.id}.zip`) };
}

// ── Deletion ───────────────────────────────────────────────────

function deletionView(row) {
    const out = { deletion_id: row.id, status: row.status, requested_at: row.requested_at, delete_after: row.delete_after };
    if (row.cancelled_at) out.cancelled_at = row.cancelled_at;
    if (row.deleted_at) out.deleted_at = row.deleted_at;
    return out;
}

// All four operations (rename, schedule, cancel and erase) lock users first.
// A request may have waited behind a rename: compare against the live row, not req.user.
async function scheduleDeletion(db, user, claims, confirmUsername, { now } = {}) {
    await ensureSchema(db);
    assertPerson(user);
    return db.tx(async () => {
        const current = await db.prepare(`SELECT id, subject_id, username, role, is_anon, is_banned, deleted_at, merged_into
            FROM users WHERE id = ? FOR UPDATE`).get(user.id);
        assertPerson(current);
        if (current.subject_id !== user.subject_id || current.merged_into || current.is_banned) {
            throw new AccountDataError(403, 'deletion.unavailable', 'this account is unavailable');
        }
        if (protectedOwner(current)) throw new AccountDataError(403, 'deletion.owner', "the owner's account cannot be deleted here");
        const open = await db.prepare("SELECT * FROM account_deletions WHERE user_id = ? AND status = 'scheduled'").get(current.id);
        if (open) return { status: 200, body: deletionView(open) };
        const at = now ?? Date.now();
        const age = at / 1000 - Number(claims?.auth_time);
        if (!Number.isFinite(age) || age < -5 || age > FRESH_SIGN_IN_S) {
            throw new AccountDataError(401, 'deletion.sign_in_again', 'sign in again (within the last 10 minutes) to delete this account');
        }
        // Permit legacy spelling verbatim, but never fold non-ASCII lookalikes or trim a different value.
        if (typeof confirmUsername !== 'string' || (confirmUsername !== current.username &&
            (/[^A-Za-z0-9_]/.test(confirmUsername) || confirmUsername.toLowerCase() !== current.username.toLowerCase()))) {
            throw new AccountDataError(400, 'deletion.confirm_username', 'type your username exactly to confirm');
        }
        const row = await db.prepare(`INSERT INTO account_deletions (id, user_id, subject, requested_at, delete_after)
            VALUES (?, ?, ?, ?, ?) RETURNING *`).get('del_' + ids.ulid(at), current.id, current.subject_id, iso(at), iso(at + GRACE_MS));
        return { status: 201, body: deletionView(row) };
    });
}

async function cancelDeletion(db, userId, { now, requestId, operator, reason } = {}) {
    await ensureSchema(db);
    return db.tx(async () => {
        const rows = await db.prepare(`SELECT id, subject_id, role, is_banned FROM users WHERE id IN (?, ?)
            AND deleted_at IS NULL AND merged_into IS NULL AND COALESCE(is_anon, 0) = 0 ORDER BY id FOR UPDATE`)
            .all(userId, operator?.id ?? userId);
        if (!rows.some(row => row.id === userId && (operator || !row.is_banned))) return null;
        if (operator) {
            const live = rows.find(row => row.id === operator.id);
            if (!live || live.is_banned || live.subject_id !== operator.subject_id ||
                !staff.can(require('../auth/staff-claims').staffClaims(live), 'staff.users.manage')) {
                throw new AccountDataError(403, 'forbidden', 'staff.users.manage required');
            }
            if (!requestId || typeof reason !== 'string' || reason.trim().length < 10) {
                throw new AccountDataError(400, 'deletion.reason_required', 'a specific request and a written reason are required');
            }
        }
        const by = operator ? 'staff:' + (operator.subject_id || operator.id) : 'person';
        const released = await db.prepare(`SELECT 1 FROM account_restart_tokens
            WHERE user_id = ? AND used_at IS NOT NULL LIMIT 1`).get(userId);
        if (released) throw new AccountDataError(409, 'deletion.restart_in_progress',
            'This account is being deleted after its address was released for a new account.');
        // A delayed staff action for a cancelled request cannot cancel a replacement.
        const row = await db.prepare(`UPDATE account_deletions SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?
            WHERE user_id = ? AND status = 'scheduled' ${requestId ? 'AND id = ?' : ''} RETURNING *`)
            .get(iso(now ?? Date.now()), by, userId, ...(requestId ? [requestId] : []));
        if (!row) return null;
        if (operator) await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
            .run(operator.id, 'account_deletion_cancelled', JSON.stringify({ deletion_id: row.id, subject: row.subject, reason: reason.slice(0, 500) }));
        return deletionView(row);
    });
}

/** Mail a one-use proof to the verified primary address before releasing it for a new account. */
async function requestRestart(db, user, claims, emailService, baseUrl, { now = Date.now() } = {}) {
    assertPerson(user);
    const age = now / 1000 - Number(claims?.auth_time);
    if (!Number.isFinite(age) || age < -5 || age > FRESH_SIGN_IN_S) {
        throw new AccountDataError(401, 'deletion.sign_in_again', 'Sign in again, then choose Start a new account.');
    }
    const row = await db.prepare(`SELECT u.id, u.email, u.email_verified, d.id AS deletion_id FROM users u
        JOIN account_deletions d ON d.user_id = u.id AND d.status = 'scheduled'
        WHERE u.id = ? AND u.deleted_at IS NULL`).get(user.id);
    if (!row || !row.email || !row.email_verified) {
        throw new AccountDataError(409, 'deletion.restart_unavailable', 'This account needs a verified address and a scheduled deletion.');
    }
    const anotherHolder = await db.prepare(`SELECT 1 FROM users WHERE lower(email) = lower(?) AND id <> ? AND deleted_at IS NULL
        UNION SELECT 1 FROM account_emails ae JOIN users owner ON owner.id = ae.user_id
        WHERE lower(ae.email) = lower(?) AND ae.user_id <> ? AND ae.verified = 1 AND owner.deleted_at IS NULL LIMIT 1`)
        .get(row.email, row.id, row.email, row.id);
    if (anotherHolder) throw new AccountDataError(409, 'deletion.address_shared',
        'This address is also verified on another account. Sign in to that account by username and choose which account should keep the address.');
    const recent = await db.prepare('SELECT created_at FROM account_restart_tokens WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').get(user.id);
    if (recent && Date.parse(recent.created_at) > now - 10 * 60_000) {
        throw new AccountDataError(429, 'deletion.restart_wait', 'Please wait ten minutes before asking for another link.');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await db.prepare('INSERT INTO account_restart_tokens (token_hash, user_id, email, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(hash, row.id, row.email, iso(now), iso(now + 60 * 60_000));
    const url = `${String(baseUrl).replace(/\/$/, '')}/login?restart=${encodeURIComponent(token)}`;
    const sent = await emailService.sendAccountRestartEmail({ to: row.email, url });
    if (!sent) throw new AccountDataError(503, 'deletion.restart_mail_unavailable', 'The email could not be sent. Please try again later.');
    return { sent: true };
}

async function finishRestart(db, token, { now = Date.now() } = {}) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(String(token || ''))) return false;
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    return db.tx(async () => {
        const proof = await db.prepare('SELECT * FROM account_restart_tokens WHERE token_hash = ? FOR UPDATE').get(hash);
        if (!proof || proof.used_at || Date.parse(proof.expires_at) <= now) return false;
        const user = await db.prepare('SELECT id, email, email_verified FROM users WHERE id = ? AND deleted_at IS NULL FOR UPDATE').get(proof.user_id);
        const deletion = await db.prepare("SELECT id FROM account_deletions WHERE user_id = ? AND status = 'scheduled'").get(proof.user_id);
        if (!user || !deletion || !user.email_verified || user.email?.toLowerCase() !== proof.email.toLowerCase()) return false;
        await db.prepare('UPDATE users SET email = NULL, email_verified = 0 WHERE id = ?').run(user.id);
        await db.prepare('DELETE FROM account_emails WHERE user_id = ? AND lower(email) = lower(?)').run(user.id, proof.email);
        await db.prepare('UPDATE account_restart_tokens SET used_at = ? WHERE token_hash = ?').run(iso(now), hash);
        return true;
    });
}

/** Erase a due account once and queue network.account.deleted. Null means the work item is obsolete or not due. */
async function erase(db, candidate, { now = Date.now() } = {}) {
    const at = iso(now);
    // A merge that changes the account set while this waits for the locks rolls the transaction back (dropping every
    // lock) and it starts again here, so it never locks a second, different set on top of the first (the order the
    // Levels owner fence also keeps). Inside a caller's transaction it cannot release those locks: the error goes up.
    for (let attempt = 1; ; attempt++) {
        try { return await eraseOnce(db, candidate, at, now); }
        catch (e) { if (e?.code !== 'deletion.accounts_changed' || attempt >= 3 || db.inTransaction?.()) throw e; }
    }
}
async function eraseOnce(db, candidate, at, now) {
    const committed = await db.tx(async () => {
        const erased = {};
        const count = (k, n) => { if (n) erased[k] = (erased[k] || 0) + n; };
        const memberIds = await foldedAccountIds(db, candidate.user_id);
        if (!memberIds.length) return null;
        const locked = await db.prepare(`SELECT * FROM users WHERE id IN (${memberIds.map(() => '?').join(',')}) ORDER BY id FOR UPDATE`)
            .all(...memberIds);
        const user = locked.find(u => u.id === candidate.user_id);
        if (!user || user.deleted_at || user.merged_into) return null;
        const subject = user.subject_id;
        // The sweep result is a hint. A cancellation or competing worker may have won.
        const deletion = await db.prepare(`SELECT * FROM account_deletions
            WHERE id = ? AND user_id = ? AND subject = ? AND status = 'scheduled' AND delete_after <= ? FOR UPDATE`)
            .get(candidate.id, user.id, subject, at);
        if (!deletion) return null;
        // Re-read membership after the lock wait. If a merge changed the set (including a nested fold),
        // let the next sweep lock it in order rather than appending a lower ID.
        const members = await foldedAccountIds(db, user.id);
        if (members.length !== locked.length || members.some((id, i) => id !== locked[i].id)) {
            throw new AccountDataError(409, 'deletion.accounts_changed', 'Account membership changed during erasure. Try again.');
        }
        const folded = locked.filter(u => u.id !== user.id);
        // A pin may have changed since scheduling. Never erase a protected account, including an alias.
        if (protectedOwner(user) || folded.some((u) => protectedOwner(u))) {
            throw new AccountDataError(403, 'deletion.owner', "the owner's account cannot be deleted here");
        }
        const subjects = [...new Set([subject, ...folded.map((f) => f.subject_id).filter(Boolean)])];
        const userIds = [user.id, ...folded.map((f) => f.id)];
        const inU = `(${userIds.map(() => '?').join(',')})`;
        const inS = `(${subjects.map(() => '?').join(',')})`;
        const userKeys = userIds.map(String);
        const inK = `(${userKeys.map(() => '?').join(',')})`;
        const del = async (table, where, params, key = table) => { if (await tableExists(db, table)) count(key, (await db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(...params)).changes); };

        await require('./usernames').retire(db, locked, now);
        // The log's rows that name no account (a link or a reset sent to the address, a bounce's stand-in row) went to the
        // person's addresses: they go too, unless another live account still holds that address. Read before the loop
        // below removes account_emails.
        const addresses = [...new Set([...locked.map((u) => u.email), ...(await tableExists(db, 'account_emails')
            ? await db.prepare(`SELECT email FROM account_emails WHERE user_id IN ${inU}`).pluck().all(...userIds) : [])]
            .filter(Boolean).map((e) => String(e).toLowerCase()))];
        if (addresses.length) await del('email_delivery_log', `user_id IS NULL AND LOWER(recipient) IN (${addresses.map(() => '?').join(',')})
            AND NOT EXISTS (SELECT 1 FROM users o WHERE LOWER(o.email) = LOWER(recipient) AND o.deleted_at IS NULL AND o.id NOT IN ${inU})
            AND NOT EXISTS (SELECT 1 FROM account_emails ae JOIN users o ON o.id = ae.user_id WHERE LOWER(ae.email) = LOWER(recipient)
                AND ae.verified = 1 AND o.deleted_at IS NULL AND ae.user_id NOT IN ${inU})`, [...addresses, ...userIds, ...userIds]);
        // The account's email addresses go too (their per-app grants with them, ON DELETE CASCADE): a deleted account
        // does not stay verified for an address, so the person can use it again on a new account.
        for (const t of ['account_restart_tokens', 'username_legacy_display', 'username_made_up', 'username_receipts', 'username_eligibility', 'username_pending', 'user_passkeys', 'passkey_challenges', 'mfa_recovery_codes', 'mfa_challenges', 'mfa_devices', 'user_mfa', 'link_codes', 'linked_accounts', 'user_sessions', 'oauth_tokens', 'oauth_codes', 'email_verification_tokens', 'account_emails', 'password_reset_tokens', 'notifications',
            'notification_preferences', 'notification_quiet_hours', 'notification_digest_runs', 'user_preferences', 'user_effects', 'push_subscriptions', 'user_history', 'username_history', 'user_profile_changes',
            'ip_log', 'email_delivery_log', 'user_theme_history', 'user_theme_site_overrides']) await del(t, `user_id IN ${inU}`, userIds);
        await del('stream_live_ends', `streamer_key IN ${inK}`, userKeys, 'stream_live_ends');
        await del('stream_live_locks', `streamer_key IN ${inK}`, userKeys, 'stream_live_locks');
        await del('stream_live_announcements', `streamer_key IN ${inK}`, userKeys, 'stream_live_announcements');
        await del('experience_events', `user_id IN ${inU}`, userIds);
        await del('saved_items', `user_id IN ${inU}`, userIds, 'saved_items');
        await del('person_confirmations', `user_id IN ${inU}`, userIds, 'confirmations');
        await del('person_levels', `user_id IN ${inU}`, userIds);
        await del('chat_app_pending_links', `confirmed_by IN ${inU}`, userIds);
        // Notifications this person sent others stay, without their name or picture.
        if (await tableExists(db, 'notifications')) await db.prepare(`UPDATE notifications SET sender_id = NULL, sender_name = 'Deleted account', sender_avatar = NULL WHERE sender_id IN ${inU}`).run(...userIds);
        if (await tableExists(db, 'analytics_events')) await db.prepare(`UPDATE analytics_events SET user_id = NULL WHERE user_id IN ${inU}`).run(...userIds);
        // A guest this person joined (POST /api/auth/anon/:token/link) stays a guest, no longer tied to the deleted account,
        // so the same person signing up again can link it.
        count('guest_links', (await db.prepare(`UPDATE anon_users SET linked_user_id = NULL, linked_at = NULL WHERE linked_user_id IN ${inU}`).run(...userIds)).changes);
        await del('analytics_p1_events', `account IN ${inS}`, subjects);
        await del('creator_streams', `creator_subject IN ${inS}`, subjects, 'creator_streams');
        await del('user_modules', `subject_id IN ${inS}`, subjects, 'modules');
        await del('person_presence', `subject_id IN ${inS}`, subjects, 'presence');
        // Linked accounts and their per-site grants (plan-restream B1): credentials are gone with the person and
        // every folded account, never left active for a tombstoned subject.
        await del('connections', `subject_id IN ${inS}`, subjects, 'connections');
        await del('connection_grants', `subject_id IN ${inS}`, subjects, 'connection_grants');
        // Domains proven for a private network (plan 167): the proof goes with the person.
        await del('mesh_names', `subject IN ${inS}`, subjects, 'mesh_names');
        await del('mesh_domains', `subject IN ${inS}`, subjects, 'mesh_domains');
        // Connect (server/connect/): the sealed app logins and keys, every caller (its keys and grants: connect_grants
        // cascades), the approvals, standing rules, call log and daily counters of the person and every folded account.
        // A key of theirs answers 401 after this (connect/auth.js openAccount), and a call already under way writes no
        // row back (callers.NOT_ERASED).
        if (await tableExists(db, 'connect_credentials')) for (const s of subjects) count('connect_credentials', (await require('../connect/vault').eraseFor(db, s)).erased);
        await del('connect_callers', `subject IN ${inS}`, subjects, 'connect_callers');
        for (const t of ['connect_approvals', 'connect_rules', 'connect_log', 'connect_usage_daily']) await del(t, `subject IN ${inS}`, subjects);
        // The consent registry (L24): the account's active choices are revoked (and its aliases' too), but the rows
        // stay as proof of what was allowed and when; they hold no content. The events go out after this commit.
        const consentEvents = await require('../consent').revokeForDeletion(db, subjects, { at });
        // The Dock's state (the Dock plan 2026-10-30, K-D1): the person's own row, gone with them.
        await del('action_failure_dismissals', `subject IN ${inS}`, subjects, 'action_failure_dismissals');
        await del('action_retry_results', `subject IN ${inS}`, subjects, 'action_retry_results');
        await del('speech_allowance_pauses', `subject IN ${inS}`, subjects, 'speech_allowance_pauses');
        await del('dock_states', `subject IN ${inS}`, subjects, 'dock_states');
        // Group conversations (plan §AD.19): their places in groups and the runs kept for them go; what they said is
        // emptied (the thread keeps its order for the others), and agent answers they started no longer name them.
        await del('frame_group_members', `kind = 'person' AND subject IN ${inS}`, subjects, 'group_memberships');
        await del('frame_group_runs', `subject IN ${inS}`, subjects, 'group_runs');
        if (await tableExists(db, 'frame_group_messages')) {
            count('group_messages', (await db.prepare(`UPDATE frame_group_messages SET text = CASE WHEN from_kind = 'person' THEN '' ELSE text END,
                files = CASE WHEN from_kind = 'person' THEN '[]'::jsonb ELSE files END, by_subject = NULL WHERE by_subject IN ${inS}`).run(...subjects)).changes);
        }
        // People's own controls (2026-11-11): the layouts they made, and their share links, go with them.
        await del('ui_layouts', `subject_id IN ${inS}`, subjects, 'ui_layouts');
        await del('user_follows', `follower_subject IN ${inS} OR target_id IN ${inS}`, [...subjects, ...subjects], 'follows');
        // Topic alerts (R1220-0931-3): the users rows stay as tombstones, so their ON DELETE CASCADE never runs here; the
        // follows and the once-per-item claims go explicitly, for the person and every folded account, and so does any
        // authorship a service recorded for them.
        await del('topic_follows', `user_id IN ${inU}`, userIds, 'topic_follows');
        await del('topic_alert_sent', `user_id IN ${inU}`, userIds, 'topic_alerts');
        await del('topic_alert_daily', `user_id IN ${inU}`, userIds, 'topic_alert_daily');
        await del('feed_item_authors', `actor_subject IN ${inS}`, subjects, 'feed_item_authors');
        // The kept versions of their Today streams (the events consumer's today_event_states): gone with the streamer.
        await del('today_event_states', `owner_subject IN ${inS}`, subjects, 'today_event_states');
        // Their daily bytes through an OpenVibe exit (server/link/exit.js); the exit's own total names nobody and stays.
        await del('link_exit_usage', `scope = 'person' AND holder IN ${inS}`, subjects, 'browsing_exit');
        // Their streams in the exit's abuse log, except those a complaint holds: those stay until it is released.
        await del('link_exit_log', `held_for IS NULL AND owner_subject IN ${inS}`, subjects, 'browsing_exit_log');
        // Their cards in the network feed (a Live "<name> went live: …" card keeps the name in its title, and its first
        // frame): gone with them, with the saved place of a removed Today card of theirs and the handles that named them.
        // A collector's write after this finds the account erased and stores nothing (feed/store.js erasedActor).
        await del('feed_today_tombstones', `source_id IN (SELECT source_id FROM feed_items WHERE source_service = 'today'
            AND source_type = 'event' AND actor_subject IN ${inS})`, subjects, 'feed_today_tombstones');
        await del('feed_items', `actor_subject IN ${inS}`, subjects, 'feed_items');
        await del('feed_channel_people', `subject_id IN ${inS}`, subjects, 'feed_channel_people');
        await del('feed_quest_people', `subject IN ${inS}`, subjects, 'feed_quest_people');
        await del('user_blocks', `blocker_subject IN ${inS} OR blocked_subject IN ${inS}`, [...subjects, ...subjects], 'blocks');
        await del('user_mutes', `muter_subject IN ${inS} OR muted_subject IN ${inS}`, [...subjects, ...subjects], 'mutes');
        await del('user_friends', `user_subject IN ${inS} OR friend_subject IN ${inS}`, [...subjects, ...subjects], 'friends');
        // Reports by or about the person go. user_report_intake stays: a count per month and reason naming nobody, which
        // the public transparency counts read, so this erasure cannot be seen there (server/identity/report-transparency.js).
        await del('user_reports', `reporter_subject IN ${inS} OR target_subject IN ${inS}`, [...subjects, ...subjects], 'reports');
        // Sharing (design 2026-11-06): Network's index of what was shared with or by them, the transfers either way
        // (a pending offer from or to them no longer waits in anyone's list) and their @name checks. A late share
        // event naming an erased account is refused (server/sharing/store.anyErased), so none of it comes back.
        await del('share_grants', `recipient_subject IN ${inS} OR owner_subject IN ${inS}`, [...subjects, ...subjects], 'share_grants');
        await del('share_transfers', `from_subject IN ${inS} OR to_subject IN ${inS}`, [...subjects, ...subjects], 'share_transfers');
        await del('share_name_checks', `user_id IN ${inU}`, userIds, 'share_name_checks');
        // The person's agents first (WS-Z2), then the agents of the projects archived below.
        // Their projects' locks first, as agent creation takes them (developer/store.lockProject): no agent of theirs is created after this.
        if (await tableExists(db, 'dev_projects')) {
            await db.prepare(`SELECT p.id FROM dev_projects p JOIN dev_project_members m ON m.project_id = p.id WHERE m.subject_id IN ${inS} ORDER BY p.id FOR NO KEY UPDATE OF p`).all(...subjects);
        }
        if (await tableExists(db, 'dev_agents')) count('agents_revoked', await agents.revokeWhere(db, `owner_subject IN ${inS}`, subjects, { actor: 'system:network', reason: 'account_deleted' }));
        if (await tableExists(db, 'dev_projects')) {
            for (const p of await db.prepare(`SELECT id FROM dev_projects WHERE owner_subject IN ${inS} AND archived_at IS NULL`).all(...subjects)) {
                const heir = await db.prepare(`SELECT subject_id FROM dev_project_members WHERE project_id = ? AND subject_id NOT IN ${inS} AND role IN ('owner', 'admin')
                                         ORDER BY CASE role WHEN 'owner' THEN 0 ELSE 1 END, added_at LIMIT 1`).get(p.id, ...subjects);
                if (heir) { await db.prepare('UPDATE dev_projects SET owner_subject = ? WHERE id = ?').run(heir.subject_id, p.id); count('projects_passed_on', 1); continue; }
                for (const a of await db.prepare('SELECT id FROM dev_apps WHERE project_id = ? AND revoked_at IS NULL').all(p.id)) {
                    await db.prepare("UPDATE dev_apps SET revoked_at = ?, revoked_by = 'account_deleted' WHERE id = ?").run(at, a.id);
                    await db.prepare("UPDATE dev_credentials SET revoked_at = ?, revoked_by = 'account_deleted' WHERE app_id = ? AND revoked_at IS NULL").run(at, a.id);
                }
                if (await tableExists(db, 'dev_agents')) count('agents_revoked', await agents.revokeWhere(db, 'project_id = ?', [p.id], { actor: 'system:network', reason: 'project_archived' }));
                await db.prepare("UPDATE dev_projects SET archived_at = ?, archived_by = 'account_deleted' WHERE id = ?").run(at, p.id);
                if (await tableExists(db, 'dev_project_secrets')) count('secrets_shredded', await require('../developer/secrets').shredProject(db, p.id));
                count('projects_archived', 1);
            }
            await del('dev_project_members', `subject_id IN ${inS}`, subjects, 'project_memberships');
        }
        // The person's paired machines (plan T2): each is revoked with the account and announced as
        // network.link.revoked@1 in this same transaction, so a service holding a machine's session stops it at once.
        const nodePrincipals = require('../registry/link-principals');
        count('nodes_revoked', await nodePrincipals.revokeOwnedBy(db, subjects, { actor: { type: 'user', id: subject }, now }));
        // An agent thread can contain another person's message too. Remove the shared thread and its open tasks
        // when either participant deletes their account; no agent or machine can continue it afterwards.
        for (const sid of subjects) {
            await db.prepare('DELETE FROM agent_tasks WHERE thread_id IN (SELECT id FROM agent_threads WHERE from_owner = ? OR to_owner = ?)').run(sid, sid);
            await db.prepare('DELETE FROM agent_threads WHERE from_owner = ? OR to_owner = ?').run(sid, sid);
            count('agents_deleted', (await db.prepare('DELETE FROM agent_directory WHERE owner_subject = ?').run(sid)).changes);
            await db.prepare('DELETE FROM link_access_audit WHERE from_owner = ? OR to_owner = ?').run(sid, sid);
        }
        // OpenCoins: loyalty (ADR-012). The balance closes with one ledger entry; the ledger stays.
        for (const id of userIds) {
            const bal = (await db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(id) || { balance: 0 }).balance;
            if (bal > 0) {
                await wallet.debit(db, { user_id: id, app_id: 'network', amount: bal, reason: 'account_deleted', ref: deletion.id, idempotency_key: `delete:${deletion.id}:${id}` });
                count('opencoins_closed', bal);
            }
        }
        // Ask 273: the "since I last looked" cursors are ephemeral UI state: gone with the account.
        await del('coin_balance_reads', `user_id IN ${inU}`, userIds, 'coin_balance_reads');
        await del('channel_points_reads', `user_id IN ${inU}`, userIds, 'channel_points_reads');
        // The tombstones: the username is held without an account link, the rest cleared; the subject stays (never reused).
        const cols = await columnsOf(db, 'users');
        for (const id of userIds) {
            const u = await db.prepare('SELECT subject_id FROM users WHERE id = ?').get(id);
            const name = `deleted-${String(u.subject_id || id).slice(-12).toLowerCase()}`;
            const set = { username: name, email: null, password_hash: '!deleted', display_name: null, avatar_url: null, bio: '', card_visibility: '{}', profile_color: null, ban_reason: null,
                name_effect: null, particle_effect: null, email_verified: 0, email_verified_at: null, email_bounced_at: null, email_bounce_reason: null,
                // History's AI analysis (plan 372): the choice, when and how many it last looked at, and a run a retry
                // could replay (its key and the hash of what was sent) go with the person.
                history_ai_allowed: 0, history_ai_read_at: null, history_ai_read_items: 0, history_ai_pending_key: null, history_ai_pending_hash: null, history_ai_pending_at: null,
                deleted_at: at };
            const keys = Object.keys(set).filter((k) => cols.includes(k));
            await db.prepare(`UPDATE users SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => set[k]), id);
            count('accounts', 1);
        }
        // "Use my public posts for AI training" (network.ai_training.changed@1): a deletion is off for the account, at a
        // revision above every revision its ids had, queued here with the deletion so a site that only knew "on" stops
        // while it is still erasing. The tombstone keeps that revision; the check answers one above it.
        if (cols.includes('ai_training_revision')) {
            const revision = Math.max(0, ...locked.map((u) => Number(u.ai_training_revision) || 0)) + 1;
            await db.prepare('UPDATE users SET ai_training_opt_out = true, ai_training_revision = ? WHERE id = ?').run(revision, user.id);
            for (const s of subjects) await eventRelay.writerFor(db).enqueue(require('./ai-training').buildEnvelope({ subject: s, revision, use: false, at }));
        }
        await revocation.revokeTokens(db, user.id, { reason: 'account_deleted', actor: { type: 'user', id: subject }, strict: true });
        const expected = await expectedServices(db, CONFIRM);
        await db.prepare("UPDATE account_deletions SET status = 'deleted', deleted_at = ?, expected = ?, erased = ? WHERE id = ?")
            .run(at, JSON.stringify(expected), JSON.stringify(erased), deletion.id);
        const payload = { deletion_id: deletion.id, subject, requested_at: deletion.requested_at, deleted_at: at };
        const others = subjects.filter((s) => s !== subject).slice(0, 50);
        if (others.length) payload.aliases = others;
        await eventRelay.writerFor(db).enqueue(envelope('network.account.deleted', payload, subject, at));
        return { erased, consentEvents };
    });
    if (!committed) return null;
    // Never inside the transaction: a service that reads the event and asks again must see the revoked rows.
    await require('../consent').publish(db, committed.consentEvents);
    kick(db);
    return committed.erased;
}

/** A service confirms a deletion → network.account-data-receipt@1. */
async function receiveConfirmation(db, deletionId, service, body, { now = Date.now() } = {}) {
    await ensureSchema(db);
    const v = validate('network.account-deletion-confirmation@1', body);
    if (!v.valid) throw new AccountDataError(400, 'deletion.invalid_confirmation', JSON.stringify(v.errors).slice(0, 300));
    const row = ID_RE.del.test(String(deletionId)) ? await db.prepare('SELECT * FROM account_deletions WHERE id = ?').get(deletionId) : null;
    if (!row) throw new AccountDataError(404, 'deletion.not_found', 'no such deletion');
    if (body.subject !== row.subject) throw new AccountDataError(400, 'deletion.wrong_subject', "the confirmation's subject is not the deletion's");
    if (row.status !== 'deleted') throw new AccountDataError(409, 'deletion.not_deleted', 'this deletion has not happened');
    const had = !!await db.prepare('SELECT 1 FROM account_deletion_confirmations WHERE deletion_id = ? AND service = ?').get(row.id, service);
    await db.prepare('INSERT INTO account_deletion_confirmations (deletion_id, service, received_at, completed_at, erased, retained) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (deletion_id, service) DO UPDATE SET received_at = excluded.received_at, completed_at = excluded.completed_at, erased = excluded.erased, retained = excluded.retained')
        .run(row.id, service, iso(now), body.completed_at, JSON.stringify(body.erased), JSON.stringify(body.retained || {}));
    return { id: row.id, service, received_at: iso(now), replaced: had };
}

/** The periodic sweep: build exports past their deadline, delete expired archives, carry out due deletions. */
async function sweep(db, { dir, now = Date.now(), notify } = {}) {
    await ensureSchema(db);
    const out = { built: 0, expired: 0, deleted: 0 };
    for (const r of await db.prepare("SELECT id FROM account_exports WHERE status = 'pending' AND deadline <= ?").all(iso(now))) {
        if (await maybeBuild(db, r.id, { dir, now, force: true, notify })) out.built++;
    }
    for (const r of await db.prepare("SELECT id FROM account_exports WHERE status IN ('ready', 'partial') AND expires_at <= ?").all(iso(now))) {
        try { fs.rmSync(path.join(dir, `${r.id}.zip`), { force: true }); } catch { /* gone already */ }
        await db.prepare("UPDATE account_exports SET status = 'expired' WHERE id = ?").run(r.id);
        out.expired++;
    }
    for (const d of await db.prepare("SELECT * FROM account_deletions WHERE status = 'scheduled' AND delete_after <= ?").all(iso(now))) {
        try { const e = await erase(db, d, { now }); if (!e) continue; out.deleted++; console.log(`[AccountData] deleted account ${d.subject} (${d.id}): ${JSON.stringify(e)}`); }
        catch (e) { console.error('[AccountData] deletion failed:', d.id, e.message); }
    }
    return out;
}

function sendError(res, e) {
    if (e instanceof AccountDataError) {
        if (e.extra && e.extra.retry_after) res.set('Retry-After', String(e.extra.retry_after));
        return res.status(e.status).json({ error: e.code, detail: e.message, ...(e.extra || {}) });
    }
    console.error('[AccountData]', e);
    return res.status(500).json({ error: 'account_data.failed', detail: 'that did not work' });
}

/**
 * Routers: `me` under /api/v1/account (the person), `internal` under /internal (service tokens: contributeGuard,
 * confirmGuard) and `admin` under /api/admin/account-deletions (staff.users.manage).
 */
function routers({ requireAuth, staffClaims, contributeGuard, confirmGuard, dir, notify, emailService, baseUrl }) {
    const me = express.Router();
    me.use(express.json({ limit: '8kb' }));
    const noStore = (res) => res.set('Cache-Control', cache.htmlHeaders({ private: true }));
    me.post('/export', requireAuth, async (req, res) => {
        const db = req.app.locals.db;
        try {
            const out = await startExport(db, req.user);
            if (out.status === 201) setImmediate(async () => await maybeBuild(db, out.row.id, { dir, notify }));
            noStore(res).status(out.status).json(out.body);
        } catch (e) { sendError(res, e); }
    });
    me.get('/export', requireAuth, async (req, res) => {
        const db = req.app.locals.db; await ensureSchema(db);
        const rows = await db.prepare('SELECT * FROM account_exports WHERE user_id = ? ORDER BY requested_at DESC LIMIT 5').all(req.user.id);
        noStore(res).json({ exports: (await Promise.all(rows.map(async (r) => await exportView(db, r)))) });
    });
    me.get('/export/:id', requireAuth, async (req, res) => {
        const db = req.app.locals.db; await ensureSchema(db);
        const row = ID_RE.exp.test(req.params.id) ? await db.prepare('SELECT * FROM account_exports WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id) : null;
        if (!row) return res.status(404).json({ error: 'export.not_found' });
        noStore(res).json(await exportView(db, row));
    });
    me.get('/export/:id/download', requireAuth, async (req, res) => {
        try {
            const { row, file } = await exportFile(req.app.locals.db, req.user, req.params.id, { dir });
            if (!fs.existsSync(file)) return res.status(410).json({ error: 'export.expired' });
            const day = row.ready_at.slice(0, 10);
            noStore(res).set('Content-Type', 'application/zip')
                .set('Content-Disposition', `attachment; filename="openvibe-${String(req.user.username).replace(/[^A-Za-z0-9_.-]/g, '_')}-${day}.zip"`)
                .set('X-Content-Type-Options', 'nosniff');
            fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
        } catch (e) { sendError(res, e); }
    });
    me.get('/deletion', requireAuth, async (req, res) => {
        const db = req.app.locals.db; await ensureSchema(db);
        const row = await db.prepare("SELECT * FROM account_deletions WHERE user_id = ? AND status = 'scheduled'").get(req.user.id);
        noStore(res).json({ deletion: row ? deletionView(row) : null });
    });
    me.post('/deletion', requireAuth, async (req, res) => {
        try {
            const out = await scheduleDeletion(req.app.locals.db, req.user, req.tokenClaims, req.body && req.body.confirm_username);
            noStore(res).status(out.status).json(out.body);
        } catch (e) { sendError(res, e); }
    });
    me.delete('/deletion', requireAuth, async (req, res) => {
        try {
            const out = await cancelDeletion(req.app.locals.db, req.user.id);
            if (!out) return res.status(404).json({ error: 'deletion.not_scheduled' });
            noStore(res).json(out);
        } catch (e) { sendError(res, e); }
    });
    me.post('/deletion/start-new', requireAuth, async (req, res) => {
        try { noStore(res).json(await requestRestart(req.app.locals.db, req.user, req.tokenClaims, emailService, baseUrl)); }
        catch (e) { sendError(res, e); }
    });
    me.post('/deletion/start-new/confirm', async (req, res) => {
        try {
            const done = await finishRestart(req.app.locals.db, req.body?.token);
            if (!done) return noStore(res).status(400).json({ error: 'deletion.restart_link_invalid', detail: 'This link has expired or has already been used.' });
            noStore(res).json({ done: true });
        } catch (e) { sendError(res, e); }
    });

    const internal = express.Router();
    const service = (req) => String((req.principal && req.principal.sub) || '').replace(/^svc:/, '');
    internal.post('/account-exports/:id/parts', contributeGuard, express.json({ limit: '21mb' }), async (req, res) => {
        const db = req.app.locals.db;
        try {
            const receipt = await receivePart(db, req.params.id, service(req), req.body);
            // Build before answering: a part that completes the export must read back as ready, not race the
            // caller (the deadline path still builds in sweep).
            await maybeBuild(db, receipt.id, { dir, notify });
            res.json(receipt);
        } catch (e) { sendError(res, e); }
    });
    internal.post('/account-deletions/:id/confirmations', confirmGuard, express.json({ limit: '64kb' }), async (req, res) => {
        try { res.json(await receiveConfirmation(req.app.locals.db, req.params.id, service(req), req.body)); } catch (e) { sendError(res, e); }
    });

    const admin = express.Router();
    admin.use(express.json({ limit: '8kb' }));
    const staffOnly = (req, res, next) => (staff.can(staffClaims(req.user), 'staff.users.manage') ? next() : res.status(403).json({ error: 'forbidden', detail: 'staff.users.manage required' }));
    admin.get('/', requireAuth, staffOnly, async (req, res) => {
        const db = req.app.locals.db; await ensureSchema(db);
        const rows = await db.prepare("SELECT * FROM account_deletions WHERE status = 'scheduled' OR deleted_at > ? ORDER BY requested_at DESC LIMIT 200").all(iso(Date.now() - 90 * 86400000));
        const confirmed = db.prepare('SELECT service FROM account_deletion_confirmations WHERE deletion_id = ?');
        noStore(res).json({
            deletions: (await Promise.all(rows.map(async (r) => {
                const got = (await confirmed.all(r.id)).map((c) => c.service);
                return { ...deletionView(r), subject: r.subject, confirmed: got, outstanding: JSON.parse(r.expected || '[]').filter((s) => !got.includes(s)) };
            }))),
        });
    });
    admin.post('/:id/cancel', requireAuth, staffOnly, async (req, res) => {
        try {
            const db = req.app.locals.db; await ensureSchema(db);
            const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
            if (reason.length < 10) return res.status(400).json({ error: 'deletion.reason_required', detail: 'a written reason (10 characters or more)' });
            const row = ID_RE.del.test(req.params.id) ? await db.prepare("SELECT user_id FROM account_deletions WHERE id = ? AND status = 'scheduled'").get(req.params.id) : null;
            const out = row && await cancelDeletion(db, row.user_id, { requestId: req.params.id, operator: req.user, reason });
            if (!out) return res.status(404).json({ error: 'deletion.not_scheduled' });
            noStore(res).json(out);
        } catch (e) { sendError(res, e); }
    });
    return { me, internal, admin };
}

module.exports = {
    ensureSchema, startExport, receivePart, maybeBuild, networkPart, exportFile, exportView, scheduleDeletion, cancelDeletion, erase,
    receiveConfirmation, sweep, routers, expectedServices, requestRestart, finishRestart, AccountDataError, GRACE_MS, EXPORT_DEADLINE_MS, EXPORT_KEEP_MS,
};
