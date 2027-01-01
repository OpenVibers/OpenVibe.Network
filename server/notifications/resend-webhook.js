'use strict';
// ═══════════════════════════════════════════════════════════════
// Resend delivery webhooks (Svix-signed). Delivered, delayed, bounced, complained, failed and suppressed
// reports land once on the send's own email_delivery_log row (by Resend's message id) with the report's
// time and reason, even when the report arrives before the row (plan card 78). Bounces and complaints suppress further mail
// to the address; a hard bounce also clears the verified flag so the user has to
// re-confirm after fixing it. Configure in Resend: Webhooks → https://openvibe.network/api/webhooks/resend
// and paste the signing secret (whsec_…) into site_settings.resend_webhook_secret.
// ═══════════════════════════════════════════════════════════════
const express = require('express');
const crypto = require('crypto');

function verifySvix(secret, headers, rawBody) {
    const id = headers['svix-id'], ts = headers['svix-timestamp'], sig = headers['svix-signature'];
    if (!id || !ts || !sig) return false;
    if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;            // 5-min replay window
    const key = Buffer.from(String(secret).replace(/^whsec_/, ''), 'base64');
    const expected = crypto.createHmac('sha256', key).update(`${id}.${ts}.${rawBody}`).digest('base64');
    return String(sig).split(' ').some(part => {
        const v = part.split(',')[1];
        if (!v || v.length !== expected.length) return false;
        try { return crypto.timingSafeEqual(Buffer.from(v), Buffer.from(expected)); } catch { return false; }
    });
}

const OUTCOMES = {
    'email.delivery_delayed': 'delayed', 'email.delivered': 'delivered', 'email.bounced': 'bounced',
    'email.complained': 'complained', 'email.failed': 'failed', 'email.suppressed': 'suppressed',
};
/** Outcomes that mean the email did not (or must no longer) reach the person: each one counts as a failure, once. */
const FAILED_OUTCOMES = ['bounced', 'complained', 'failed', 'suppressed'];
// A report never steps back: a late or replayed "delayed" leaves "delivered" alone, and nothing replaces a
// failure except a complaint (the person marking delivered mail as spam is the strongest word).
const rankSql = (col) => `CASE ${col} WHEN 'delayed' THEN 1 WHEN 'delivered' THEN 2 WHEN 'bounced' THEN 3 WHEN 'failed' THEN 3 WHEN 'suppressed' THEN 3 WHEN 'complained' THEN 4 ELSE 0 END`;
const SEND_ROW = "s.provider_id = r.provider_id AND s.email_type NOT LIKE 'webhook:%'";

/** The report's own time as ISO 8601 UTC (with its Z), or now when it does not parse. */
function reportTime(value) {
    const t = Date.parse(String(value || ''));
    return new Date(Number.isFinite(t) ? t : Date.now()).toISOString();
}

/** Why it failed, in the provider's words (never message content). */
function reportReason(evt, outcome) {
    const d = evt?.data || {};
    const r = outcome === 'bounced' ? (d.bounce?.message || d.bounce?.type)
        : outcome === 'failed' ? (d.failed?.reason || d.failed?.message)
            : outcome === 'suppressed' ? (d.suppressed?.message || d.suppressed?.type) : null;
    return r ? String(r).slice(0, 200) : null;
}

/**
 * One writer at a time per Resend message id, until its transaction ends. Without it, a send's transaction and a
 * report's transaction that overlap each miss the other's uncommitted row (read committed): the send's merge finds
 * no report, the report's finds no send, both commit, and the email is its send beside a stand-in failure (or an
 * Accepted row beside a waiting delivered report) until the sweep. With it, the second waits for the first to
 * commit and then sees its rows. Two-key form, so it never meets a one-key lock (the migrations' own).
 */
async function lockReport(db, id) {
    await db.prepare('SELECT pg_advisory_xact_lock(7805, hashtext(?))').get(id);
}

/**
 * Put the waiting report for one Resend message on its rows, once. Both sides call it after their own write (the
 * send after inserting its row, the webhook after keeping its report), so whichever runs second sees both and an
 * early, late or replayed report lands exactly once. When the send's row exists: its outcome takes the report if
 * stronger (with the report's receipt time), a stand-in webhook row for it is removed, and the report is removed
 * once the row holds it. The three writes are one transaction (a savepoint inside the caller's): an interrupted
 * merge leaves the report and the stand-in as they were, never a send that is counted twice, and reconcilePending()
 * finishes it later. The message id's lock (lockReport) is taken first and held until the caller commits.
 */
async function reconcileReport(db, providerId) {
    const id = String(providerId || '').slice(0, 100);
    if (!id) return;
    await db.tx(async () => {
        await lockReport(db, id);
        // A row that keeps no address (an erased person's) takes the provider's reason without the addresses in it.
        await db.prepare(`UPDATE email_delivery_log l SET outcome = r.outcome, outcome_at = r.outcome_at,
                outcome_reason = CASE WHEN l.recipient = '' THEN regexp_replace(r.outcome_reason, ?, 'the address', 'g') ELSE r.outcome_reason END,
                outcome_received_at = r.received_at
            FROM email_provider_reports r WHERE r.provider_id = ? AND l.provider_id = r.provider_id AND ${rankSql('l.outcome')} < ${rankSql('r.outcome')}`).run(ADDRESS_PATTERN, id);
        await db.prepare(`DELETE FROM email_delivery_log w WHERE w.provider_id = ? AND w.email_type LIKE 'webhook:%'
            AND EXISTS (SELECT 1 FROM email_delivery_log s WHERE s.provider_id = w.provider_id AND s.email_type NOT LIKE 'webhook:%')`).run(id);
        await db.prepare(`DELETE FROM email_provider_reports r WHERE r.provider_id = ?
            AND EXISTS (SELECT 1 FROM email_delivery_log s WHERE ${SEND_ROW} AND ${rankSql('s.outcome')} >= ${rankSql('r.outcome')})`).run(id);
    });
}

/**
 * The durable retry: finish every merge that did not complete (the send's row exists, yet its report still waits or
 * its stand-in row is still there), oldest first, a bounded batch per run. Runs after each webhook report and on the
 * email timer, so a crash or a failed statement between the send's row and its merge heals without a resend.
 * Returns how many message ids it reconciled.
 */
async function reconcilePending(db, { limit = 200 } = {}) {
    const ids = await db.prepare(`SELECT provider_id FROM (
            SELECT r.provider_id FROM email_provider_reports r
            WHERE EXISTS (SELECT 1 FROM email_delivery_log s WHERE ${SEND_ROW})
            UNION
            SELECT w.provider_id FROM email_delivery_log w
            WHERE w.provider_id IS NOT NULL AND w.email_type LIKE 'webhook:%'
              AND EXISTS (SELECT 1 FROM email_delivery_log s WHERE s.provider_id = w.provider_id AND s.email_type NOT LIKE 'webhook:%')
        ) p ORDER BY provider_id LIMIT ?`).all(limit);
    let n = 0;
    for (const { provider_id: id } of ids) {
        try { await reconcileReport(db, id); n++; } catch (err) { console.warn('[Resend webhook] reconcile failed, retried on the next sweep:', err.message); }
    }
    return n;
}

/** An address in a provider's words (as email-service.js refusalReason finds one). */
const ADDRESS_PATTERN = '[^\\s<>@`\'"]+@[^\\s<>`\'"]+';
/** The provider's words with no address left in them. */
const withoutAddresses = (text) => (text == null ? text : String(text).replace(new RegExp(ADDRESS_PATTERN, 'g'), 'the address'));

/** The live accounts that hold an address: as their main address, or a verified one on their Email addresses card. */
async function addressHolders(db, to) {
    const addr = String(to || '').trim().toLowerCase();
    if (!addr) return [];
    return (await db.prepare(`SELECT id FROM users WHERE LOWER(email) = ? AND deleted_at IS NULL
        UNION SELECT ae.user_id AS id FROM account_emails ae JOIN users o ON o.id = ae.user_id WHERE LOWER(ae.email) = ? AND ae.verified = 1 AND o.deleted_at IS NULL`)
        .all(addr, addr)).map((r) => Number(r.id));
}

/**
 * The address a stand-in row keeps: the report's own, while a live account holds it; else none. A report that lands
 * after the account was erased (its send's row went with it) writes no address back into the log.
 */
async function standInRecipient(db, to) {
    return (await addressHolders(db, to)).length ? String(to || '').trim().toLowerCase() : '';
}

/** Keep the strongest report for its message id, then reconcile it with the send's row, in one transaction. */
async function recordReport(db, evt, outcome, to, type, kept) {
    const id = String(evt?.data?.email_id || '').slice(0, 100);
    if (!id) return false;
    // For an address nobody holds (an erased person's), the provider's reason is kept without the address in it.
    const reason = to.length && !kept ? withoutAddresses(reportReason(evt, outcome)) : reportReason(evt, outcome);
    await db.tx(async () => {
        await lockReport(db, id);   // before the check for the send's row below: a send committing now is seen
        await db.prepare(`INSERT INTO email_provider_reports AS r (provider_id, outcome, outcome_at, outcome_reason) VALUES (?, ?, ?, ?)
            ON CONFLICT (provider_id) DO UPDATE SET outcome = excluded.outcome, outcome_at = excluded.outcome_at, outcome_reason = excluded.outcome_reason,
                received_at = excluded.received_at
            WHERE ${rankSql('r.outcome')} < ${rankSql('excluded.outcome')}`).run(id, outcome, reportTime(evt?.created_at), reason);
        // A failure for a send this log has no row for (yet: an early report, or an older send) still counts, as one
        // stand-in row; the send's row replaces it when it lands.
        if (FAILED_OUTCOMES.includes(outcome) && to.length
            && !(await db.prepare("SELECT 1 FROM email_delivery_log WHERE provider_id = ? AND email_type NOT LIKE 'webhook:%' LIMIT 1").get(id))) {
            await db.prepare(`INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, metadata, provider_id)
                VALUES (?, ?, NULL, 'failed', ?, ?, ?) ON CONFLICT DO NOTHING`).run(`webhook:${type}`, kept, reason || outcome, JSON.stringify({ event: type }), id);
        }
        await reconcileReport(db, id);
    });
    // Housekeeping for other messages: this report is already kept and merged above, so a failure here is only
    // logged (the email timer's sweep runs again) and never turns this report into an error.
    try {
        await reconcilePending(db);
        // Only a report no send's row ever claimed is pruned; a matched one is applied above first.
        await db.prepare(`DELETE FROM email_provider_reports r WHERE r.received_at < datetime('now', '-1 day')
            AND NOT EXISTS (SELECT 1 FROM email_delivery_log s WHERE ${SEND_ROW})`).run();
    } catch (err) { console.warn('[Resend webhook] report sweep failed, retried by the email timer:', err.message); }
    return true;
}

module.exports = function resendWebhook() {
    const router = express.Router();
    router.post('/resend', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
        const db = req.app.locals.db;
        const secret = await db.getSetting('resend_webhook_secret');
        const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
        if (!secret) { console.warn('[Resend webhook] received but resend_webhook_secret is not configured — ignored'); return res.status(503).json({ ok: false }); }
        if (!verifySvix(secret, req.headers, raw)) return res.status(401).json({ ok: false, error: 'bad signature' });
        let evt; try { evt = JSON.parse(raw); } catch { return res.status(400).json({ ok: false }); }
        const type = String(evt?.type || '');
        const to = [].concat(evt?.data?.to || []).map(s => String(s).toLowerCase());
        // Suppression first, as before the delivery log kept reports: the address stops receiving mail even when
        // keeping the report below fails (that answers 500, so Resend sends the report again; suppressing twice is
        // harmless).
        const suppress = to.length && (type === 'email.bounced' || type === 'email.complained');
        const reason = type === 'email.complained' ? 'complaint' : (evt?.data?.bounce?.message || evt?.data?.bounce?.type || 'bounce');
        if (suppress) {
            const stmt = db.prepare("UPDATE users SET email_bounced_at = ov_now(), email_bounce_reason = ?, email_verified = CASE WHEN ? = 'complaint' THEN email_verified ELSE 0 END WHERE LOWER(email) = ?");
            let n = 0;
            for (const addr of to) n += (await stmt.run(String(reason).slice(0, 200), type === 'email.complained' ? 'complaint' : 'bounce', addr)).changes;
            console.warn(`[Resend webhook] ${type} for ${to.join(',')} — ${n} account(s) suppressed`);
        }
        // Read once, after the suppression above: a failed read answers 500 (Resend sends the report again), never "nobody".
        const kept = to.length ? await standInRecipient(db, to[0]) : '';
        const linked = OUTCOMES[type] ? await recordReport(db, evt, OUTCOMES[type], to, type, kept) : false;
        // A report without a message id cannot be tied to a send: it keeps its own row, as before.
        if (suppress && !linked) try { await db.prepare("INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, metadata) VALUES (?, ?, ?, 'failed', ?, ?)").run(`webhook:${type}`, kept, null, String(kept ? reason : withoutAddresses(reason)).slice(0, 200), JSON.stringify({ event: type })); } catch { /* */ }
        res.json({ ok: true });
    });
    return router;
};
module.exports.reconcileReport = reconcileReport;
module.exports.reconcilePending = reconcilePending;
module.exports.FAILED_OUTCOMES = FAILED_OUTCOMES;
module.exports.addressHolders = addressHolders;
module.exports.withoutAddresses = withoutAddresses;
