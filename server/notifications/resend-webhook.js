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
 * Put the waiting report for one Resend message on its rows, once. Both sides call it after their own write (the
 * send after inserting its row, the webhook after keeping its report), so whichever runs second sees both and an
 * early, late or replayed report lands exactly once. When the send's row exists: its outcome takes the report if
 * stronger, a stand-in webhook row for it is removed, and the report is removed once the row holds it.
 */
async function reconcileReport(db, providerId) {
    const id = String(providerId || '').slice(0, 100);
    if (!id) return;
    await db.prepare(`UPDATE email_delivery_log l SET outcome = r.outcome, outcome_at = r.outcome_at, outcome_reason = r.outcome_reason
        FROM email_provider_reports r WHERE r.provider_id = ? AND l.provider_id = r.provider_id AND ${rankSql('l.outcome')} < ${rankSql('r.outcome')}`).run(id);
    await db.prepare(`DELETE FROM email_delivery_log w WHERE w.provider_id = ? AND w.email_type LIKE 'webhook:%'
        AND EXISTS (SELECT 1 FROM email_delivery_log s WHERE s.provider_id = w.provider_id AND s.email_type NOT LIKE 'webhook:%')`).run(id);
    await db.prepare(`DELETE FROM email_provider_reports r WHERE r.provider_id = ?
        AND EXISTS (SELECT 1 FROM email_delivery_log s WHERE ${SEND_ROW} AND ${rankSql('s.outcome')} >= ${rankSql('r.outcome')})`).run(id);
}

/** Keep the strongest report for its message id, then reconcile it with the send's row. */
async function recordReport(db, evt, outcome, to, type) {
    const id = String(evt?.data?.email_id || '').slice(0, 100);
    if (!id) return false;
    const reason = reportReason(evt, outcome);
    await db.prepare(`INSERT INTO email_provider_reports AS r (provider_id, outcome, outcome_at, outcome_reason) VALUES (?, ?, ?, ?)
        ON CONFLICT (provider_id) DO UPDATE SET outcome = excluded.outcome, outcome_at = excluded.outcome_at, outcome_reason = excluded.outcome_reason
        WHERE ${rankSql('r.outcome')} < ${rankSql('excluded.outcome')}`).run(id, outcome, reportTime(evt?.created_at), reason);
    // A failure for a send this log has no row for (yet: an early report, or an older send) still counts, as one
    // stand-in row; the send's row replaces it when it lands.
    if (FAILED_OUTCOMES.includes(outcome) && to.length
        && !(await db.prepare("SELECT 1 FROM email_delivery_log WHERE provider_id = ? AND email_type NOT LIKE 'webhook:%' LIMIT 1").get(id))) {
        await db.prepare(`INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, metadata, provider_id)
            VALUES (?, ?, NULL, 'failed', ?, ?, ?) ON CONFLICT DO NOTHING`).run(`webhook:${type}`, to[0], reason || outcome, JSON.stringify({ event: type }), id);
    }
    await reconcileReport(db, id);
    await db.prepare("DELETE FROM email_provider_reports WHERE received_at < datetime('now', '-1 day')").run();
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
        const linked = OUTCOMES[type] ? await recordReport(db, evt, OUTCOMES[type], to, type) : false;
        if (!to.length) return res.json({ ok: true });
        if (type === 'email.bounced' || type === 'email.complained') {
            const reason = type === 'email.complained' ? 'complaint' : (evt?.data?.bounce?.message || evt?.data?.bounce?.type || 'bounce');
            const stmt = db.prepare("UPDATE users SET email_bounced_at = ov_now(), email_bounce_reason = ?, email_verified = CASE WHEN ? = 'complaint' THEN email_verified ELSE 0 END WHERE LOWER(email) = ?");
            let n = 0;
            for (const addr of to) n += (await stmt.run(String(reason).slice(0, 200), type === 'email.complained' ? 'complaint' : 'bounce', addr)).changes;
            console.warn(`[Resend webhook] ${type} for ${to.join(',')} — ${n} account(s) suppressed`);
            // A report without a message id cannot be tied to a send: it keeps its own row, as before.
            if (!linked) try { await db.prepare("INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, metadata) VALUES (?, ?, ?, 'failed', ?, ?)").run(`webhook:${type}`, to[0], null, String(reason).slice(0, 200), JSON.stringify({ event: type })); } catch { /* */ }
        }
        res.json({ ok: true });
    });
    return router;
};
module.exports.reconcileReport = reconcileReport;
module.exports.FAILED_OUTCOMES = FAILED_OUTCOMES;
