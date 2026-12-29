'use strict';
/**
 * Proof that a person holds a domain, for a private network on their own domain (plan 167, Link's
 * docs/private-network.md step 1). Network gives a one-time value; the person publishes it as
 *
 *   _openvibe.<domain>  TXT  "openvibe-verify=<value>"
 *
 * and asks Network to check it. A verified row records the proof and nothing more: no name is
 * published, no connection is made and no machine is touched because of it.
 *
 *   GET    /api/v1/mesh/domains              the signed-in person's domains
 *   POST   /api/v1/mesh/domains {domain}     add one (or answer the one already added), with its record
 *   POST   /api/v1/mesh/domains/:id/verify   look the record up now
 *   DELETE /api/v1/mesh/domains/:id          remove one
 *
 * Off unless NETWORK_MESH_DOMAINS is on; off means the route is not mounted and the daily check does not run.
 *
 * Rules: guests have none; each value is random and belongs to one person and one domain; one account
 * holds a verified domain at a time; a check that no longer finds the record takes the proof away;
 * when a second account proves a domain, the first account's proof ends only if its own record is
 * gone (both records published is a conflict, decided by whoever controls the DNS removing one). Verified domains
 * are looked up again once a day, and a record gone for NETWORK_MESH_DOMAIN_LAPSE_DAYS ends the proof (recheck).
 */
const crypto = require('crypto');
const dns = require('dns').promises;
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { http, ids } = require('openvibe-contracts');
const { validateHost } = require('../domains/validate');
const { OWNED_ZONES, USER_CONTENT_ZONES, MANIFEST_HOSTS } = require('../auth/sso-owned');

const RECORD_PREFIX = '_openvibe.';
const VALUE_PREFIX = 'openvibe-verify=';
const MAX_PER_PERSON = 20;
const CHECK_EVERY_MS = 10_000;
const DNS_TIMEOUT_MS = 5000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECHECK_EVERY_MS = 60 * 60 * 1000;
const RECHECK_BATCH = 100;
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ID_RE = /^mdom_[0-9A-HJKMNP-TV-Z]{26}$/;
// Endings no one can register (RFC 6761, 6762, 7686, 8375, 9476) or that only name a private network.
const SPECIAL_ENDINGS = ['localhost', 'local', 'lan', 'home', 'internal', 'intranet', 'corp', 'private', 'invalid', 'test', 'example', 'onion', 'alt', 'arpa'];
const EXAMPLE_DOMAINS = ['example.com', 'example.net', 'example.org'];

const isEnabled = (env = process.env) => /^(1|true|on|yes)$/i.test(String(env.NETWORK_MESH_DOMAINS || ''));
/** Days the record may be gone before the proof ends: 1 to 90, 7 when unset or not a whole number (Space's default). */
const lapseDaysOf = (env = process.env) => {
    const raw = String(env.NETWORK_MESH_DOMAIN_LAPSE_DAYS || '').trim();
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return n >= 1 && n <= 90 ? n : 7;
};

class MeshDomainError extends Error {
    constructor(status, code, detail) { super(detail); this.status = status; this.code = code; }
}

const under = (host, zone) => host === zone || host.endsWith(`.${zone}`);

/** The domain a person typed, normalised, or a MeshDomainError saying why no one can prove it. */
function normalizeDomain(raw) {
    const host = String(raw == null ? '' : raw).trim().toLowerCase().replace(/\.$/, '');
    const refuse = (detail) => { throw new MeshDomainError(400, 'mesh_domains.domain', detail); };
    const rules = (h) => {
        const ending = h.split('.').pop();
        if (SPECIAL_ENDINGS.includes(ending)) refuse(`.${ending} names only a private network; use a domain you registered`);
        if (EXAMPLE_DOMAINS.some((d) => under(h, d))) refuse('example domains belong to no one');
        if ([...OWNED_ZONES, ...USER_CONTENT_ZONES, ...MANIFEST_HOSTS].some((z) => under(h, z))) refuse(`${h} is OpenVibe's own domain, not yours`);
    };
    rules(host);
    const v = validateHost(host);
    if (!v.ok) refuse(v.error);
    // Again on the host that is kept: validateHost drops one more trailing dot, so "box.lan.." passed the rules above
    // as "box.lan." and was stored as box.lan.
    rules(v.host);
    if (v.host.length + RECORD_PREFIX.length > 253) refuse('the domain is too long to hold the _openvibe record');
    return v.host;
}

const recordOf = (row) => ({ type: 'TXT', name: `${RECORD_PREFIX}${row.domain}`, value: `${VALUE_PREFIX}${row.token}` });

/** What the person sees: never another person's row, and nothing here is turned on. */
const present = (row) => ({
    id: row.id, domain: row.domain, status: row.status, record: recordOf(row), note: row.note || null,
    created_at: row.created_at, checked_at: row.checked_at || null, verified_at: row.verified_at || null,
    record_gone_since: row.record_missing_since || null, in_use: false,
});

/** Every TXT value at name (chunks joined), [] when there is none; throws on a failed lookup. */
async function txtValues(resolver, name) {
    let timer;
    try {
        const records = await Promise.race([
            resolver.resolveTxt(name),
            new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { code: 'ETIMEOUT' })), DNS_TIMEOUT_MS); }),
        ]);
        return records.map((chunks) => [].concat(chunks).join(''));
    } catch (err) {
        if (['ENODATA', 'ENOTFOUND', 'ENODOMAIN'].includes(err && err.code)) return [];
        throw err;
    } finally { clearTimeout(timer); }
}

async function subjectOf(db, user) {
    const sid = user && !user.is_anon ? await require('../identity/subjects').ensureUserSubject(db, user) : null;
    if (!SUBJECT_RE.test(String(sid || ''))) throw new MeshDomainError(403, 'mesh_domains.guest', 'sign in with an account to add a domain');
    return sid;
}

/**
 * The account behind subject, locked, still able to act: sign-in was checked when the request came in, but an
 * erasure, a fold into another account or a ban can commit while the request waits (on this lock or on DNS). Erasure
 * locks the same users row before it removes the rows, so a write after this check cannot outlive it.
 */
async function liveAccount(db, subject, lock) {
    const row = await db.prepare(`SELECT id, deleted_at, merged_into, is_anon, is_banned FROM users WHERE subject_id = ? ${lock}`).get(subject);
    if (!row || row.deleted_at || row.merged_into || row.is_anon || row.is_banned) {
        throw new MeshDomainError(403, 'mesh_domains.account_inactive', 'this account can no longer add or prove a domain');
    }
    return row;
}

async function ownRow(db, subject, id) {
    const row = ID_RE.test(String(id || '')) ? await db.prepare('SELECT * FROM mesh_domains WHERE id = ? AND subject = ?').get(id, subject) : null;
    if (!row) throw new MeshDomainError(404, 'mesh_domains.not_found', 'no such domain');
    return row;
}

async function list(db, subject) {
    return (await db.prepare('SELECT * FROM mesh_domains WHERE subject = ? ORDER BY created_at, id').all(subject)).map(present);
}

/** Add a domain for the person; the same domain again answers the row already there. */
async function add(db, subject, raw) {
    const domain = normalizeDomain(raw);
    // One add per person at a time (the account's row locked), so adds at once stay within the limit.
    return await db.tx(async () => {
        await liveAccount(db, subject, 'FOR UPDATE');
        const had = await db.prepare('SELECT * FROM mesh_domains WHERE subject = ? AND domain = ?').get(subject, domain);
        if (had) return { created: false, row: had };
        const { n } = await db.prepare('SELECT count(*) AS n FROM mesh_domains WHERE subject = ?').get(subject);
        if (Number(n) >= MAX_PER_PERSON) throw new MeshDomainError(409, 'mesh_domains.limit', `you can add up to ${MAX_PER_PERSON} domains`);
        const id = `mdom_${ids.ulid()}`;
        const put = await db.prepare('INSERT INTO mesh_domains (id, subject, domain, token) VALUES (?, ?, ?, ?) ON CONFLICT (subject, domain) DO NOTHING')
            .run(id, subject, domain, crypto.randomBytes(20).toString('hex'));
        return { created: Number(put.changes) > 0, row: await db.prepare('SELECT * FROM mesh_domains WHERE subject = ? AND domain = ?').get(subject, domain) };
    });
}

/**
 * Look the record up now and keep what it shows. `now` is when the lookup goes out: the check claims the row first
 * (one lookup per row every few seconds, even for requests at once), and an answer never undoes a proof another
 * account made after this lookup went out.
 */
async function verify(db, subject, id, { resolver = dns, now = Date.now() } = {}) {
    const row = await ownRow(db, subject, id);
    const at = new Date(now).toISOString();
    const claimed = await db.prepare('UPDATE mesh_domains SET checked_at = ? WHERE id = ? AND subject = ? AND (checked_at IS NULL OR checked_at <= ?)')
        .run(at, row.id, subject, new Date(now - CHECK_EVERY_MS).toISOString());
    if (!Number(claimed.changes)) {
        await ownRow(db, subject, row.id);
        throw new MeshDomainError(429, 'mesh_domains.too_soon', 'wait a few seconds before checking again');
    }
    const name = `${RECORD_PREFIX}${row.domain}`;
    let values;
    try { values = await txtValues(resolver, name); } catch (err) {
        throw new MeshDomainError(502, 'mesh_domains.dns', `the lookup of ${name} failed (${(err && err.code) || 'error'}); nothing changed, try again`);
    }
    if (!values.includes(recordOf(row).value)) {
        const note = values.length ? `${name} has TXT records, but not this value` : `no TXT record at ${name} yet`;
        await db.prepare("UPDATE mesh_domains SET status = 'pending', verified_at = NULL, record_missing_since = NULL, note = ? WHERE id = ? AND (verified_at IS NULL OR verified_at <= ?)").run(note, row.id, at);
        return await ownRow(db, subject, row.id);
    }
    await db.tx(async () => {
        await liveAccount(db, subject, 'FOR SHARE');
        const mine = await db.prepare('SELECT * FROM mesh_domains WHERE id = ? AND subject = ? FOR UPDATE').get(row.id, subject);
        if (!mine) throw new MeshDomainError(404, 'mesh_domains.not_found', 'no such domain');
        if (mine.status === 'verified') {
            await db.prepare('UPDATE mesh_domains SET note = NULL, record_missing_since = NULL WHERE id = ?').run(row.id);
            return;
        }
        const other = await db.prepare("SELECT * FROM mesh_domains WHERE domain = ? AND status = 'verified' AND id <> ? FOR UPDATE").get(row.domain, row.id);
        if (other && values.includes(recordOf(other).value)) {
            throw new MeshDomainError(409, 'mesh_domains.taken', `${name} also holds another account's value; remove the one that is not yours`);
        }
        if (other && !(String(other.verified_at || '') < at)) {
            throw new MeshDomainError(409, 'mesh_domains.taken', `another account proved ${row.domain} while this check ran; check again`);
        }
        if (other) {
            await db.prepare("UPDATE mesh_domains SET status = 'pending', verified_at = NULL, record_missing_since = NULL, note = ?, checked_at = ? WHERE id = ?")
                .run(`another account proved ${row.domain} and your record is gone`, at, other.id);
        }
        await db.prepare("UPDATE mesh_domains SET status = 'verified', verified_at = ?, record_missing_since = NULL, note = NULL WHERE id = ?").run(at, row.id);
    }).catch((err) => {
        if (err && err.code === '23505') throw new MeshDomainError(409, 'mesh_domains.taken', `another account proved ${row.domain} at the same moment; check again`);
        throw err;
    });
    return await ownRow(db, subject, row.id);
}

/**
 * The daily check of verified domains, as Space does for its custom domains. Each verified row not checked for a day
 * is looked up again: the record there clears the count, the record gone starts it (record_missing_since), and a
 * record gone for lapseDays ends the proof (status 'lapsed', the domain free for whoever publishes a value next).
 * A failed lookup is not "gone": only the note changes and the next day tries again. Each row is claimed before its
 * lookup (two passes at once look it up once), and an answer is kept only while the row is still the verified row it
 * claimed: an owner's check, a removal or another account's proof in the meantime wins.
 */
async function recheck(db, { resolver = dns, now = Date.now(), lapseDays = lapseDaysOf(), limit = RECHECK_BATCH } = {}) {
    const out = { checked: 0, present: 0, missing: 0, lapsed: 0, failed: 0 };
    const at = new Date(now).toISOString();
    const due = new Date(now - DAY_MS).toISOString();
    const rows = await db.prepare("SELECT * FROM mesh_domains WHERE status = 'verified' AND (checked_at IS NULL OR checked_at <= ?) ORDER BY checked_at NULLS FIRST, id LIMIT ?").all(due, limit);
    for (const row of rows) {
        try {
            const claimed = await db.prepare("UPDATE mesh_domains SET checked_at = ? WHERE id = ? AND status = 'verified' AND (checked_at IS NULL OR checked_at <= ?)").run(at, row.id, due);
            if (!Number(claimed.changes)) continue;
            out.checked++;
            const name = `${RECORD_PREFIX}${row.domain}`;
            let values;
            try { values = await txtValues(resolver, name); } catch (err) {
                out.failed++;
                await db.prepare("UPDATE mesh_domains SET note = ? WHERE id = ? AND status = 'verified' AND checked_at = ?")
                    .run(`the daily lookup of ${name} failed (${(err && err.code) || 'error'}); nothing changed, it runs again tomorrow`, row.id, at);
                continue;
            }
            if (values.includes(recordOf(row).value)) {
                out.present++;
                await db.prepare("UPDATE mesh_domains SET record_missing_since = NULL, note = NULL WHERE id = ? AND status = 'verified' AND checked_at = ?").run(row.id, at);
                continue;
            }
            const result = await db.tx(async () => {
                const mine = await db.prepare('SELECT * FROM mesh_domains WHERE id = ? FOR UPDATE').get(row.id);
                if (!mine || mine.status !== 'verified' || mine.checked_at !== at) return null;
                const since = mine.record_missing_since || at;
                if (now - Date.parse(since) >= lapseDays * DAY_MS) {
                    await db.prepare("UPDATE mesh_domains SET status = 'lapsed', verified_at = NULL, record_missing_since = NULL, note = ? WHERE id = ?")
                        .run(`the TXT record at ${name} has been gone for ${lapseDays} days, so the proof ended; publish it again and check`, row.id);
                    await db.prepare("INSERT INTO audit_log (user_id, action, details) SELECT id, 'mesh_domain_lapsed', ? FROM users WHERE subject_id = ?")
                        .run(JSON.stringify({ id: row.id, domain: row.domain, status: 'lapsed', gone_since: since }), mine.subject);
                    return 'lapsed';
                }
                await db.prepare('UPDATE mesh_domains SET record_missing_since = ?, note = ? WHERE id = ?')
                    .run(since, `the TXT record at ${name} is gone; put it back within ${lapseDays} days of ${since.slice(0, 10)} or the proof ends`, row.id);
                return 'missing';
            });
            if (result) out[result]++;
        } catch (err) { out.failed++; console.error('[MeshDomains] daily check:', row.id, err.message); }
    }
    return out;
}

/** Starts the hourly pass of recheck (each row is due once a day) when the switch is on; nothing runs when it is off. */
function startRecheck(db, timers, { env = process.env, log = console } = {}) {
    if (!isEnabled(env)) return false;
    const lapseDays = lapseDaysOf(env);
    let running = false;
    const pass = async () => {
        if (running) return;
        running = true;
        try {
            const n = await recheck(db, { lapseDays });
            if (n.missing || n.lapsed || n.failed) log.log(`[MeshDomains] daily check: ${JSON.stringify(n)}`);
        } catch (err) { log.warn('[MeshDomains] daily check failed:', err.message); } finally { running = false; }
    };
    timers.push(setTimeout(pass, 10 * 60 * 1000), setInterval(pass, RECHECK_EVERY_MS));
    return true;
}

async function remove(db, subject, id) {
    const row = await ownRow(db, subject, id);
    await db.prepare('DELETE FROM mesh_domains WHERE id = ? AND subject = ?').run(row.id, subject);
    return row;
}

/** The routes; mount behind the switch. requireAuth sets req.user. */
function router(requireAuth, { resolver = dns } = {}) {
    const r = express.Router();
    r.use(http.middleware());
    r.use(requireAuth);
    const send = (fn) => async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        const db = req.app.locals.db;
        try { return await fn(req, res, db, await subjectOf(db, req.user)); } catch (err) {
            if (err instanceof MeshDomainError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            console.error('[MeshDomains]', err.message);
            return http.sendProblem(res, 500, 'mesh_domains.failed', { detail: 'the domain could not be saved', ctx: req.ov });
        }
    };
    const audit = async (db, req, action, row) => {
        try { await db.prepare('INSERT INTO audit_log (user_id, action, details, ip) VALUES (?, ?, ?, ?)').run(req.user.id, action, JSON.stringify({ id: row.id, domain: row.domain, status: row.status }), req.ip || null); } catch (err) { console.error('[MeshDomains] audit:', err.message); }
    };

    r.get('/', send(async (req, res, db, me) => res.json({ domains: await list(db, me) })));
    r.post('/', express.json({ limit: '4kb' }), send(async (req, res, db, me) => {
        const out = await add(db, me, req.body && req.body.domain);
        if (out.created) await audit(db, req, 'mesh_domain_add', out.row);
        res.status(out.created ? 201 : 200).json({ created: out.created, domain: present(out.row) });
    }));
    r.post('/:id/verify', send(async (req, res, db, me) => {
        const row = await verify(db, me, req.params.id, { resolver });
        await audit(db, req, 'mesh_domain_check', row);
        res.json({ domain: present(row) });
    }));
    r.delete('/:id', send(async (req, res, db, me) => {
        await audit(db, req, 'mesh_domain_remove', await remove(db, me, req.params.id));
        res.status(204).end();
    }));
    return r;
}

module.exports = {
    isEnabled, lapseDaysOf, normalizeDomain, subjectOf, liveAccount, add, verify, recheck, startRecheck, remove, list, present, router, MeshDomainError,
    RECORD_PREFIX, VALUE_PREFIX, MAX_PER_PERSON, CHECK_EVERY_MS, DAY_MS,
};
