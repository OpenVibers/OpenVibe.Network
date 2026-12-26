'use strict';
/**
 * A name for one of the person's paired machines under a domain they proved (plan 167, Link's
 * docs/private-network.md): <label>.<domain>, for example nas.home.ada.net. Only a stored proposal: no DNS record
 * is published, no connection is made and no machine is told. Every answer says published: false.
 *
 *   GET    /api/v1/mesh/names               the signed-in person's proposals, each with whether it still stands
 *   PUT    /api/v1/mesh/names/:machine      {domain_id, label?} propose (or change) the machine's name
 *   DELETE /api/v1/mesh/names/:machine      withdraw it
 *
 * Mounted only when NETWORK_MESH_DOMAINS is on (the same switch as the domains).
 *
 * Rules: the machine must be the person's own (Bot says so, as the person; a Bot that does not answer saves
 * nothing); the domain must be the person's and verified when the proposal is written; one name per machine and
 * one machine per name under a domain. A proposal stands only while its domain is still verified by its owner
 * and Bot still lists the machine; removing the domain removes its names.
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { http, ids } = require('openvibe-contracts');
const domains = require('./mesh-domains');

const MACHINE_RE = /^dev_[0-9A-HJKMNP-TV-Z]{26}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const fail = (status, code, detail) => new domains.MeshDomainError(status, code, detail);

/**
 * A machine's name as one DNS label, by the rule Link's `mesh preview` uses (internal/mesh Label), so the preview and
 * the stored name agree: lower case, the part before the first dot, every run of other characters one hyphen, at most
 * 63 characters ("Ada's MacBook.local" is "ada-s-macbook"); '' when nothing is left.
 */
function labelFrom(name) {
    // Go's strings.ToLower maps each letter alone (İ is i); JavaScript's toLowerCase makes İ two characters (i and a
    // combining dot), which would then become "i-". İ is the one letter where the two differ and the result is a-z.
    return String(name == null ? '' : name).trim().replace(/\u0130/g, 'i').toLowerCase().split('.')[0]
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 63).replace(/-+$/, '');
}

/** The label a person typed, or the one made from the machine's name; a MeshDomainError says why not. */
function labelOf(raw, machineName, domain) {
    const typed = raw != null && String(raw).trim() !== '';
    const label = typed ? String(raw).trim().toLowerCase() : labelFrom(machineName);
    if (!label) throw fail(422, 'mesh_names.label', 'this machine\'s name makes no label; give one (letters, digits and -)');
    if (!LABEL_RE.test(label)) throw fail(422, 'mesh_names.label', 'a label is 1 to 63 letters, digits or -, and does not start or end with -');
    if (label.slice(2, 4) === '--') throw fail(422, 'mesh_names.label', 'a label may not have -- as its third and fourth characters (xn-- names are not taken yet)');
    if (label.length + 1 + domain.length > 253) throw fail(422, 'mesh_names.label', 'the whole name is longer than 253 characters');
    return label;
}

/** What the person sees. standing: true, false, or null when Bot could not be asked. */
function present(row, machines) {
    const listed = machines ? machines.find((m) => m && m.id === row.machine_id) : undefined;
    let standing = true, why = null;
    if (row.domain_status !== 'verified') { standing = false; why = `${row.domain} is not proven now; check its record again`; }
    else if (!machines) { standing = null; why = 'Bot did not answer, so whether the machine is still paired is not known'; }
    else if (!listed) { standing = false; why = 'this machine is no longer paired'; }
    return {
        machine_id: row.machine_id, ...(listed && typeof listed.name === 'string' && listed.name ? { machine_name: listed.name } : {}),
        name: `${row.label}.${row.domain}`, label: row.label, domain_id: row.domain_id, domain: row.domain,
        standing, why, published: false, created_at: row.created_at, updated_at: row.updated_at,
    };
}

const SELECT = `SELECT n.*, d.domain, d.status AS domain_status FROM mesh_names n
    JOIN mesh_domains d ON d.id = n.domain_id AND d.subject = n.subject`;

async function rowOf(db, subject, machineId) {
    return await db.prepare(`${SELECT} WHERE n.subject = ? AND n.machine_id = ?`).get(subject, machineId);
}

async function list(db, subject) {
    return await db.prepare(`${SELECT} WHERE n.subject = ? ORDER BY d.domain, n.label`).all(subject);
}

/** The machine as Bot shows it to the person: theirs, or a 404; a Bot that does not answer is never "yes". */
async function machineOf(bot, subject, machineId) {
    if (!MACHINE_RE.test(String(machineId || ''))) throw fail(404, 'mesh_names.machine_not_found', 'there is no such machine');
    let out;
    try { out = await bot.get(subject, machineId); } catch (err) {
        if (err && err.status === 404) throw fail(404, 'mesh_names.machine_not_found', 'there is no such machine');
        throw fail(503, 'mesh_names.bot_unavailable', 'Bot did not say whether this machine is yours; nothing was saved, try again');
    }
    const m = out && out.machine;
    if (!m || m.id !== machineId) throw fail(503, 'mesh_names.bot_unavailable', 'Bot\'s answer named no machine; nothing was saved, try again');
    return m;
}

/**
 * Propose the machine's name. Bot is asked first (outside the transaction); the account, the domain's proof and the
 * names are then read again under lock, right before the write, so a domain lost or an account closed while Bot
 * answered saves nothing.
 *
 * A withdraw, or the removal of the domain the name was under (its cascade), does not take the account's lock and can
 * delete the machine's row between this read and the write: the update then found nothing and the answer was a 500
 * with the new name lost (seen on PostgreSQL, 12-23). A row gone by then is written anew, as if the withdraw came
 * first.
 */
async function propose(db, bot, subject, machineId, { domain_id: domainId, label: rawLabel } = {}) {
    const machine = await machineOf(bot, subject, machineId);
    return await db.tx(async () => {
        await domains.liveAccount(db, subject, 'FOR UPDATE');
        const d = await db.prepare('SELECT * FROM mesh_domains WHERE id = ? AND subject = ? FOR SHARE').get(String(domainId || ''), subject);
        if (!d) throw fail(404, 'mesh_names.domain_not_found', 'no such domain of yours');
        if (d.status !== 'verified') throw fail(409, 'mesh_names.domain_unproven', `${d.domain} is not proven; publish its record and check it first`);
        const label = labelOf(rawLabel, machine.name, d.domain);
        let had = await db.prepare('SELECT * FROM mesh_names WHERE subject = ? AND machine_id = ?').get(subject, machineId);
        if (had && had.domain_id === d.id && had.label === label) {
            const row = await rowOf(db, subject, machineId);
            if (row) return { created: false, changed: false, row, machine };
            had = null;
        }
        const clash = await db.prepare('SELECT machine_id FROM mesh_names WHERE domain_id = ? AND label = ?').get(d.id, label);
        if (clash) throw fail(409, 'mesh_names.taken', `${label}.${d.domain} already names another of your machines`);
        const moved = had ? Number((await db.prepare('UPDATE mesh_names SET domain_id = ?, label = ?, updated_at = ov_now() WHERE id = ?')
            .run(d.id, label, had.id)).changes) > 0 : false;
        if (!moved) {
            await db.prepare('INSERT INTO mesh_names (id, subject, machine_id, domain_id, label) VALUES (?, ?, ?, ?, ?)')
                .run(`mnam_${ids.ulid()}`, subject, machineId, d.id, label);
        }
        return { created: !moved, changed: true, row: await rowOf(db, subject, machineId), machine };
    }).catch((err) => {
        if (err && err.code === '23505') throw fail(409, 'mesh_names.taken', 'that name was just given to another of your machines; try again');
        throw err;
    });
}

/**
 * Withdraw the machine's name. The row the delete removed is the one returned (and audited): read before the delete,
 * a change committed in between made the audit name a label that was not the one withdrawn.
 */
async function withdraw(db, subject, machineId) {
    const row = MACHINE_RE.test(String(machineId || ''))
        ? await db.prepare('DELETE FROM mesh_names WHERE subject = ? AND machine_id = ? RETURNING machine_id, domain_id, label').get(subject, machineId)
        : null;
    if (!row) throw fail(404, 'mesh_names.not_found', 'this machine has no proposed name');
    return row;
}

/** The routes; mount behind the domains' switch. bot is the machines hub's Bot client. */
function router(requireAuth, { bot }) {
    const r = express.Router();
    r.use(http.middleware());
    r.use(requireAuth);
    const send = (fn) => async (req, res) => {
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        const db = req.app.locals.db;
        try { return await fn(req, res, db, await domains.subjectOf(db, req.user)); } catch (err) {
            if (err instanceof domains.MeshDomainError) return http.sendProblem(res, err.status, err.code, { detail: err.message, ctx: req.ov });
            console.error('[MeshNames]', err.message);
            return http.sendProblem(res, 500, 'mesh_names.failed', { detail: 'the name could not be saved', ctx: req.ov });
        }
    };
    const audit = async (db, req, action, row) => {
        try {
            await db.prepare('INSERT INTO audit_log (user_id, action, details, ip) VALUES (?, ?, ?, ?)')
                .run(req.user.id, action, JSON.stringify({ machine_id: row.machine_id, domain_id: row.domain_id, label: row.label }), req.ip || null);
        } catch (err) { console.error('[MeshNames] audit:', err.message); }
    };

    r.get('/', send(async (req, res, db, me) => {
        const rows = await list(db, me);
        let machines = null;
        if (rows.length) {
            try { const out = await bot.list(me); machines = out && Array.isArray(out.machines) ? out.machines : null; } catch { machines = null; }
        }
        res.json({ names: rows.map((row) => present(row, machines)), published: false });
    }));
    r.put('/:machine', express.json({ limit: '4kb' }), send(async (req, res, db, me) => {
        const out = await propose(db, bot, me, req.params.machine, req.body || {});
        if (out.changed) await audit(db, req, out.created ? 'mesh_name_propose' : 'mesh_name_change', out.row);
        res.status(out.created ? 201 : 200).json({ created: out.created, name: present(out.row, [out.machine]) });
    }));
    r.delete('/:machine', send(async (req, res, db, me) => {
        await audit(db, req, 'mesh_name_withdraw', await withdraw(db, me, req.params.machine));
        res.status(204).end();
    }));
    return r;
}

module.exports = { labelFrom, labelOf, present, propose, withdraw, list, router };
