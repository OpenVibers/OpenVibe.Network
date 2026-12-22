'use strict';
// ═══════════════════════════════════════════════════════════════
// Resend delivery webhooks (Svix-signed). Delivered, delayed, bounced and complained reports land on
// the send's own email_delivery_log row (by Resend's message id) with the report's time and reason, so
// "accepted" and "delivered" stay apart (plan card 78). Bounces and complaints suppress further mail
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

const OUTCOMES = { 'email.delivery_delayed': 'delayed', 'email.delivered': 'delivered', 'email.bounced': 'bounced', 'email.complained': 'complained' };
// A report never steps back: a late or replayed "delayed" leaves "delivered" or "bounced" alone.
const RANK_SQL = "CASE outcome WHEN 'delayed' THEN 1 WHEN 'delivered' THEN 2 WHEN 'bounced' THEN 3 WHEN 'complained' THEN 3 ELSE 0 END";
const RANK = { delayed: 1, delivered: 2, bounced: 3, complained: 3 };

/** The report's own time as the log's text format, or null when it does not parse. */
function reportTime(value) {
    const t = Date.parse(String(value || ''));
    return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 19).replace('T', ' ') : null;
}

async function recordOutcome(db, evt, outcome) {
    const id = String(evt?.data?.email_id || '').slice(0, 100);
    if (!id) return 0;
    const reason = outcome === 'bounced' ? String(evt?.data?.bounce?.message || evt?.data?.bounce?.type || '').slice(0, 200) || null : null;
    const r = await db.prepare(`UPDATE email_delivery_log SET outcome = ?, outcome_at = COALESCE(?, ov_now()), outcome_reason = ?
        WHERE provider_id = ? AND ${RANK_SQL} < ?`).run(outcome, reportTime(evt?.created_at), reason, id, RANK[outcome]);
    if (r.changes) return r.changes;
    return (await db.prepare('SELECT 1 FROM email_delivery_log WHERE provider_id = ? LIMIT 1').get(id)) ? 1 : 0;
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
        const linked = OUTCOMES[type] ? await recordOutcome(db, evt, OUTCOMES[type]) : 0;
        const to = [].concat(evt?.data?.to || []).map(s => String(s).toLowerCase());
        if (!to.length) return res.json({ ok: true });
        if (type === 'email.bounced' || type === 'email.complained') {
            const reason = type === 'email.complained' ? 'complaint' : (evt?.data?.bounce?.message || evt?.data?.bounce?.type || 'bounce');
            const stmt = db.prepare("UPDATE users SET email_bounced_at = ov_now(), email_bounce_reason = ?, email_verified = CASE WHEN ? = 'complaint' THEN email_verified ELSE 0 END WHERE LOWER(email) = ?");
            let n = 0;
            for (const addr of to) n += (await stmt.run(String(reason).slice(0, 200), type === 'email.complained' ? 'complaint' : 'bounce', addr)).changes;
            console.warn(`[Resend webhook] ${type} for ${to.join(',')} — ${n} account(s) suppressed`);
            // A report for a send this log has no id for (older rows) still gets its own row.
            if (!linked) try { await db.prepare("INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, metadata) VALUES (?, ?, ?, 'failed', ?, ?)").run(`webhook:${type}`, to[0], null, String(reason).slice(0, 200), JSON.stringify({ event: type })); } catch { /* */ }
        }
        res.json({ ok: true });
    });
    return router;
};
