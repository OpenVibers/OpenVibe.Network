'use strict';

// ═══════════════════════════════════════════════════════════════
// Email Service (Resend)
// Sends transactional emails via Resend API.
// Only sends for CRITICAL priority + eligible categories.
// Configuration stored in site_settings and managed via admin UI.
// ═══════════════════════════════════════════════════════════════

const https = require('https');
const { reconcileReport, addressHolders, withoutAddresses } = require('./resend-webhook');
const glyphs = require('openvibe-shared/glyphs');
const arrowRight = glyphs.svg('arrow-right', { size: 16 });

const { notificationMail, digestMail } = require('./mail-frame');
const { EMAIL_PAGE } = require('./notification-service');
// The queue reads at most this many pages of pending rows per pass (see _processQueue).
const QUEUE_PAGES = 10;
// A Resend call that has not answered by then has failed: the row stays pending for the next pass.
const RESEND_TIMEOUT_MS = 30_000;

/** Whether an address can be mailed at all: at most 254 characters (checked first: the pattern is slow on a long
 * string), one @, a name before it, a host with a dot after it. */
const mailable = (address) => {
    const text = String(address || '').trim();
    return text.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text);
};
/** Resend's no to the address itself. It is the same tomorrow; every other error (a limit, an outage) may pass. */
const addressRefused = (err) => /^Resend API 4(?:00|22): Invalid `to` field/i.test(String(err && err.message || ''));
/** The provider's words for a refusal, as its owner and the staff may read them: no status prefix, no address in it. */
const refusalReason = (err) => String(err && err.message || '').replace(/^Resend API \d+:\s*/i, '')
    .replace(/[^\s<>@`'"]+@[^\s<>`'"]+/g, (m) => (/@example\.(?:com|org|net)$/i.test(m) ? m : 'the address')).slice(0, 200) || 'refused';

/**
 * Send an email via the Resend REST API.
 * @param {string} apiKey - Resend API key (re_xxxx)
 * @param {Object} opts - { from, to, subject, html, text }
 * @returns {Promise<{id: string}>}
 */
function resendSend(apiKey, { from, to, subject, html, text }) {
    return new Promise((resolve, reject) => {
        const payload = JSON.stringify({ from, to: Array.isArray(to) ? to : [to], subject, html, text });
        const req = https.request({
            hostname: 'api.resend.com',
            path: '/emails',
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
            },
        }, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(body);
                    if (res.statusCode >= 200 && res.statusCode < 300) {
                        resolve(parsed);
                    } else {
                        const msg = parsed.message || parsed.error?.message || body;
                        reject(new Error(`Resend API ${res.statusCode}: ${msg}`));
                    }
                } catch {
                    reject(new Error(`Resend API ${res.statusCode}: ${body}`));
                }
            });
        });
        req.setTimeout(RESEND_TIMEOUT_MS, () => req.destroy(new Error('Resend API timed out')));
        req.on('error', reject);
        req.write(payload);
        req.end();
    });
}

class EmailService {
    constructor(db) {
        this.db = db;
        this._enabled = false;
        this._apiKey = null;
        this._fromEmail = 'noreply@openvibe.network';
        this._fromName = 'OpenVibe';
        this._logDelivery = db.prepare(`
            INSERT INTO email_delivery_log (email_type, recipient, subject, status, error_message, user_id, notification_id, metadata, provider_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        // Settings are read from the database (async): `ready` settles once they are loaded. Every send and
        // getStatus() waits for it; the boot awaits it too. A rejection is kept for those awaiters, not left unhandled.
        this.ready = (async () => { await this._migrateFromSES(); await this._loadConfig(); })();
        this.ready.catch(() => {});
    }

    /**
     * One-time migration: copy legacy email settings to the new email_* keys if they exist
     * and the new keys haven't been set yet.
     */
    async _migrateFromSES() {
        const migrations = [
            ['ses_enabled', 'email_enabled', 'boolean'],
            ['ses_from_email', 'email_from_address', 'string'],
            ['ses_from_name', 'email_from_name', 'string'],
            ['ses_from_email_openvibelive', 'email_from_openvibelive', 'string'],
            ['ses_from_email_openvibegames', 'email_from_openvibegames', 'string'],
            ['ses_from_email_openvibenetwork', 'email_from_openvibenetwork', 'string'],
        ];
        const setSetting = this.db.prepare('INSERT INTO site_settings (key, value, type) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
        for (const [oldKey, newKey, type] of migrations) {
            const oldVal = await this.db.getSetting(oldKey);
            if (oldVal != null && oldVal !== '') {
                await setSetting.run(newKey, String(oldVal), type);
            }
        }
    }

    async _loadConfig() {
        this._enabled = await this.db.getSetting('email_enabled') === true;
        this._apiKey = await this.db.getSetting('resend_api_key') || null;
        this._fromEmail = await this.db.getSetting('email_from_address') || 'noreply@openvibe.network';
        this._fromName = await this.db.getSetting('email_from_name') || 'OpenVibe';

        if (this._enabled && this._apiKey) {
            console.log(`[Email] Resend initialized (from: ${this._fromName} <${this._fromEmail}>)`);
        } else if (this._enabled) {
            console.warn('[Email] Enabled but missing Resend API key — disabled');
            this._enabled = false;
        }
    }

    /** Reload config (call after admin changes settings). */
    async reload() {
        this._apiKey = null;
        this.ready = this._loadConfig();
        this.ready.catch(() => {});
        await this.ready;
    }

    get isEnabled() { return this._enabled && !!this._apiKey; }

    /**
     * Resolve the from-address for a given service.
     * Falls back to the global from-email if no per-service override.
     */
    async getFromEmail(service) {
        if (service) {
            const key = `email_from_${service.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
            const override = await this.db.getSetting(key);
            if (override) return override;
        }
        return this._fromEmail;
    }

    /**
     * Diagnose why the email service isn't ready.
     * Returns a user-friendly error string, or null if ready.
     */
    async diagnose() {
        if (!this._enabled) {
            const dbEnabled = await this.db.getSetting('email_enabled');
            if (dbEnabled !== true) return 'Email is disabled — enable the toggle in admin panel and save';
            return 'Email service failed to initialize after being enabled — check server logs';
        }
        if (!this._apiKey) return 'Resend API key is missing — enter your API key from resend.com/api-keys';
        return null;
    }

    /**
     * The theme a person's mail is drawn in, read at send time: their own look for the notice's site, else their
     * account's look, as { mode, variables }. null (the default theme) for no person, an unknown theme or a failed read.
     * As the sites paint it (/api/themes/me/active and the shared theme loader): the person's own colours lie over the
     * theme they picked, and only a theme they may still load (approved and public, or their own; GET /api/themes/:id):
     * one its author withdrew is not handed to anyone else.
     */
    async _themeOf(userId, service) {
        if (userId == null) return null;
        const row = async (sql, ...args) => { try { return await this.db.prepare(sql).get(...args); } catch { return null; } };
        const json = (v) => {
            if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
            return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
        };
        const pick = (r) => {
            const variables = r ? json(r.variables) : null;
            if (!variables) return null;
            const custom = json(r.custom);
            return { mode: r.mode === 'light' ? 'light' : 'dark', variables: custom ? { ...variables, ...custom } : variables };
        };
        const seen = "((t.is_public = 1 AND t.review_status = 'approved') OR t.author_id = ?)";
        const site = service ? pick(await row(`SELECT t.mode, t.variables, o.custom_variables AS custom FROM user_theme_site_overrides o
            JOIN themes t ON (t.id = o.theme_id OR t.slug = o.theme_id) AND ${seen} WHERE o.user_id = ? AND o.service = ?`, userId, userId, service)) : null;
        return site || pick(await row(`SELECT t.mode, t.variables, p.custom_theme_variables AS custom FROM user_preferences p
            JOIN themes t ON (t.id = p.theme_id OR t.slug = p.theme_id) AND ${seen} WHERE p.user_id = ?`, userId, userId));
    }

    /**
     * `lastCheck`, when given, is the last read before the mail is handed to Resend, after everything else is ready
     * (the theme, the sender, the config): falsy stops this mail (report.blocked), an object replaces its subject,
     * htmlBody, textBody and metadata, and a throw holds it for a later pass (report.held). A stopped or held mail is
     * not an attempt: nothing is recorded.
     */
    async _sendEmail({ to, subject, htmlBody, textBody, emailType = 'generic', userId = null, notificationId = null, metadata = null, fromEmail = null, report = null, lastCheck = null }) {
        if (!to) return false;
        await this.ready;

        if (lastCheck) {
            let last;
            try { last = await lastCheck(); } catch { if (report) report.held = true; return false; }
            if (!last) { if (report) report.blocked = true; return false; }
            if (typeof last === 'object') {
                if (last.subject != null) subject = last.subject;
                if (last.htmlBody != null) htmlBody = last.htmlBody;
                if (last.textBody != null) textBody = last.textBody;
                if (last.metadata != null) metadata = last.metadata;
            }
        }

        // Who held the address as the mail left: a link or a reset whose account is erased before its row is written
        // keeps no address (_withoutErased). A failed read is "not known", never "nobody".
        let heldBy = null;
        try { heldBy = await addressHolders(this.db, Array.isArray(to) ? to[0] : to); } catch { /* not known */ }

        if (!this.isEnabled) {
            const reason = (await this.diagnose()) || 'Email service is disabled or not configured';
            await this._recordDelivery({
                heldBy,
                emailType,
                recipient: to,
                subject,
                status: 'failed',
                errorMessage: reason,
                userId,
                notificationId,
                metadata,
            });
            return false;
        }

        try {
            const source = fromEmail || this._fromEmail;
            const from = `${this._fromName} <${source}>`;
            // "sent" means Resend accepted it; its id ties the delivered/delayed/bounced/... report to this row.
            const accepted = await resendSend(this._apiKey, {
                from,
                to,
                subject,
                html: htmlBody,
                text: textBody,
            });
            const providerId = accepted && accepted.id ? String(accepted.id).slice(0, 100) : null;
            await this._recordAccepted({
                heldBy,
                emailType,
                recipient: to,
                subject,
                status: 'sent',
                userId,
                notificationId,
                metadata,
                providerId,
            });
            return true;
        } catch (err) {
            await this._recordDelivery({
                heldBy,
                emailType,
                recipient: to,
                subject,
                status: 'failed',
                errorMessage: err.message,
                userId,
                notificationId,
                metadata,
            });
            if (addressRefused(err)) {
                if (report) report.refused = true;
                await this._markRefused(to, userId, refusalReason(err));
            }
            console.error(`[Email] Send failed (${emailType}):`, err.message);
            return false;
        }
    }

    /**
     * Send a notification email.
     * @param {Object} opts - { to, username, subject, notification }
     * @returns {Promise<boolean>} true on success
     */
    async sendNotificationEmail({ to, username, subject, notification, report = null, lastCheck = null }) {
        const theme = await this._themeOf(notification.user_id, notification.service);
        const { html: htmlBody, text: textBody } = notificationMail({ notification, theme });
        const fromEmail = await this.getFromEmail(notification.service);
        const sent = await this._sendEmail({
            to,
            subject: subject || notification.title || 'Notification',
            htmlBody,
            textBody,
            emailType: `notification:${notification.type || 'GENERIC'}`,
            userId: notification.user_id || null,
            notificationId: notification.id || null,
            fromEmail,
            report,
            lastCheck,
            metadata: {
                category: notification.category || null,
                priority: notification.priority || null,
                service: notification.service || null,
            },
        });
        if (sent) {
            console.log(`[Email] Sent (notification:${notification.type || 'GENERIC'})`);
        }
        return sent;
    }

    /**
     * Send one digest email (hourly/daily/weekly summary).
     * `lastCheck`, when given, is read after the theme, right before the send: { items, total } to send instead (the
     * mail is drawn again from them), null to send nothing (report.blocked), a throw to hold it (report.held).
     * @param {Object} opts - { to, username, userId, period, items, total, report, lastCheck }
     * @returns {Promise<boolean>} true on success
     */
    async sendDigestEmail({ to, username, userId = null, period = 'daily', items = [], total = items.length, report = null, lastCheck = null }) {
        const theme = await this._themeOf(userId, null);
        const draw = (list, count) => {
            const { html, text } = digestMail({ items: list, total: count, theme });
            return { subject: `Your OpenVibe digest: ${count} new`, htmlBody: html, textBody: text, metadata: { period, count } };
        };
        const first = draw(items, total);
        let count = total;
        const sent = await this._sendEmail({
            to,
            ...first,
            emailType: `notification_digest:${period}`,
            userId,
            report,
            lastCheck: lastCheck && (async () => {
                const now = await lastCheck();
                if (!now || !now.items || !now.items.length || !(Number(now.total) > 0)) return null;
                count = Number(now.total);
                return draw(now.items, count);
            }),
        });
        if (sent) console.log(`[Email] Sent ${period} digest: ${count} new`);
        return sent;
    }

    /** Email-address verification link. */
    async sendVerificationEmail({ to, username, verifyUrl, expiresMinutes = 60 }) {
        const u = this._escapeHtml(username || 'there');
        const url = this._escapeHtml(verifyUrl);
        const htmlBody = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#1a1a24;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div style="max-width:560px;margin:0 auto;padding:24px"><div style="background:#22222c;border-radius:12px;border:1px solid #333340;overflow:hidden">
<div style="background:linear-gradient(135deg,#2a2a38,#1a1a24);padding:24px;text-align:center;border-bottom:2px solid #8b5cf6"><div style="font-size:32px">✉️</div><h1 style="margin:0;color:#e0e0e0;font-size:18px">Confirm your email</h1></div>
<div style="padding:24px;color:#b0b0b8;font-size:14px;line-height:1.6">
<div style="color:#e0e0e0;font-weight:600;margin-bottom:12px">Hey ${u},</div>
<p>Confirm this address to receive OpenVibe email alerts — like when a streamer you follow goes live.</p>
<a href="${url}" style="display:inline-block;background:#8b5cf6;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700;margin:16px 0">Verify email ${arrowRight}</a>
<p style="color:#707080;font-size:12px">This link expires in ${expiresMinutes} minutes. If you didn't add this address to an OpenVibe account, ignore this email — nothing will be sent to you again.</p>
<p style="color:#707080;font-size:12px;word-break:break-all">${url}</p>
</div><div style="padding:16px 24px;text-align:center;color:#505060;font-size:11px;border-top:1px solid #333340"><a href="https://openvibe.network" style="color:#8b5cf6;text-decoration:none">openvibe.network</a></div></div></div></body></html>`;
        const textBody = [`Hey ${username || 'there'},`, '', 'Confirm this address to receive OpenVibe email alerts.', `Verify: ${verifyUrl}`, '', `This link expires in ${expiresMinutes} minutes. If you didn't add this address to an OpenVibe account, ignore this email.`].join('\n');
        return this._sendEmail({ to, subject: 'OpenVibe — confirm your email address', htmlBody, textBody, emailType: 'email_verification', metadata: { expiresMinutes } });
    }

    /** Tell the former primary address that an account's recovery address changed. */
    async sendAccountSecurityNotice({ to, username, message }) {
        const safeName = this._escapeHtml(username || 'there');
        const safeMessage = this._escapeHtml(message || 'Your primary email address changed.');
        const textBody = `Hey ${username || 'there'},\n\n${message || 'Your primary email address changed.'}\n\nIf you did not make this change, secure your account at https://openvibe.my/security.`;
        const htmlBody = `<!DOCTYPE html><html><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#1a1a24;color:#e0e0e0;padding:24px"><main style="max-width:560px;margin:auto;padding:24px;background:#22222c;border:1px solid #333340;border-radius:12px"><h1 style="font-size:18px">Account email changed</h1><p>Hey ${safeName},</p><p>${safeMessage}</p><p>If you did not make this change, <a href="https://openvibe.my/security" style="color:#a78bfa">secure your account</a>.</p></main></body></html>`;
        return this._sendEmail({ to, subject: 'OpenVibe — primary email changed', htmlBody, textBody, emailType: 'account_security' });
    }

    async sendAccountRestartEmail({ to, url }) {
        const safeUrl = this._escapeHtml(url);
        return this._sendEmail({
            to,
            subject: 'OpenVibe — start a new account',
            htmlBody: `<p>You asked to start a new account with this address. Your old account will still be deleted on its scheduled day.</p><p><a href="${safeUrl}">Confirm and start a new account</a></p><p>This link expires in one hour. If you did not ask for this, ignore it.</p>`,
            textBody: `You asked to start a new account with this address. Your old account will still be deleted on its scheduled day.\n\nConfirm: ${url}\n\nThis link expires in one hour. If you did not ask for this, ignore it.`,
            emailType: 'account_security',
        });
    }

    async sendHelpGuestReplyEmail({ to, subject, url }) {
        const safeSubject = this._escapeHtml(subject);
        const safeUrl = this._escapeHtml(url);
        return this._sendEmail({
            to,
            subject: `OpenVibe.Help answered: ${subject}`,
            htmlBody: `<p>OpenVibe support answered your ticket, “${safeSubject}”.</p><p><a href="${safeUrl}">Read the answer and reply</a></p><p>Keep this link private. This is the one email about this answer.</p>`,
            textBody: `OpenVibe support answered your ticket, “${subject}”.\n\nRead the answer and reply: ${url}\n\nKeep this link private. This is the one email about this answer.`,
            emailType: 'help_guest_answer',
        });
    }

    async sendPasswordResetEmail({ to, username, resetUrl, expiresMinutes = 60 }) {
        const htmlBody = this._buildPasswordResetHtml({ username, resetUrl, expiresMinutes });
        const textBody = this._buildPasswordResetText({ username, resetUrl, expiresMinutes });
        const subject = '🔥 OpenVibe — Reset Your Password';
        const sent = await this._sendEmail({
            to,
            subject,
            htmlBody,
            textBody,
            emailType: 'password_reset',
            metadata: { expiresMinutes },
        });
        if (sent) {
            console.log('[Email] Password reset email sent');
        }
        return sent;
    }

    /**
     * Process the email queue — finds critical notifications not yet emailed.
     * One pass at a time: the 2-minute timer starts the next pass while a slow send of this one still runs, and that
     * pass would read the same un-emailed rows and send them a second time.
     * @param {import('./notification-service').NotificationService} notifService
     */
    async processQueue(notifService) {
        await this.ready;
        if (!this.isEnabled) return;
        if (this._queueRunning) return;
        this._queueRunning = true;
        try { await this._processQueue(notifService); } finally { this._queueRunning = false; }
    }

    async _processQueue(notifService) {
        // Page on past rows held for now (quiet hours, a daily cap): a full page of one person's held rows used to keep
        // everyone else's email waiting until they went stale or the window ended. At most QUEUE_PAGES pages are read
        // and at most one page of sends is tried per pass, as before.
        let after = null;
        let tried = 0;
        let skipped = 0;
        let refused = 0;
        let stop = false;
        // The address may have changed while the send was out: give up only on the one that was tried.
        const giveUp = (notif) => (notifService.giveUpEmail
            ? notifService.giveUpEmail(notif.id, notif.email) : notifService.markEmailed(notif.id));
        for (let page = 0; page < QUEUE_PAGES && !stop; page++) {
            const pending = await notifService.getPendingEmails(after);
            if (!pending.length) break;
            if (page === 0) console.log(`[Email] Processing ${pending.length} pending email(s)...`);
            for (const notif of pending) {
                // The page was read before this send: read this notice and the address again before deciding, so an
                // address changed or bounced meanwhile, or a notice dismissed or mailed by another pass, is not mailed
                // from the old row. A read that fails holds this one email for a later pass.
                if (notifService.pendingEmailNow) {
                    let now = null;
                    try { now = await notifService.pendingEmailNow(notif.id); } catch { skipped++; continue; }
                    if (!now) continue;
                    Object.assign(notif, { email: now.email, username: now.username, display_name: now.display_name,
                        email_verified: now.email_verified, email_bounced_at: now.email_bounced_at });
                }
                const digest = notifService.isDigest ? await notifService.isDigest(notif) : false;
                if (!(await notifService.shouldEmail(notif))) {
                    // A digested notification stays pending for runDigests(); anything else will never email.
                    if (!digest) await notifService.markEmailed(notif.id);
                    continue;
                }
                // An address nobody can be mailed at (a username typed as one, 12-31: the same notice tried every two minutes,
                // 713 times a day): the notice stays in the bell, its email is done with, nothing is sent.
                if (!mailable(notif.email)) { if (await giveUp(notif)) refused++; continue; }
                // The guard first: a go-live that is stale or already emailed is marked done even inside quiet hours, so
                // held rows that will never send do not stay at the front of the queue.
                const why = notifService.emailGuard ? await notifService.emailGuard(notif) : null;
                if (why) {
                    // Caps: leave the row un-emailed only if the cap may lift (it won't for stale/dup).
                    if (why === 'stale' || why === 'dup') await notifService.markEmailed(notif.id);
                    skipped++;
                    // The network-wide cap holds every row: nothing further in this pass can send.
                    if (why === 'global-cap') { stop = true; break; }
                    continue;
                }
                // Quiet hours hold a normal email until the window ends; a critical one breaks through. A window that
                // cannot be read holds this one email for the next pass, never "no window", and the queue goes on.
                if (notif.priority !== 'critical' && notifService.inQuietHours) {
                    let quiet = true;
                    try { quiet = await notifService.inQuietHours(notif.user_id); } catch { /* unreadable: hold */ }
                    if (quiet) { skipped++; continue; }
                }
                const subject = notif.type === 'STREAM_LIVE'
                    ? `🔴 ${notif.sender_name || 'A streamer you follow'} is live${notif.message ? ': ' + String(notif.message).slice(0, 80) : ''}`
                    : `🔥 OpenVibe — ${notif.title}`;
                const report = {};
                const sent = await this.sendNotificationEmail({
                    report,
                    to: notif.email,
                    username: notif.display_name || notif.username,
                    subject,
                    notification: notif,
                    // The last read before the send, once the theme and the sender are ready: a block either way made
                    // since the notice was written (a go-live held for quiet hours, a cap or a slow lookup) ends its
                    // email; the notice stays in the bell. Blocks that cannot be read hold this one email for a later
                    // pass, which reads them again.
                    lastCheck: notifService.emailBlocked ? async () => !(await notifService.emailBlocked(notif)) : null,
                });
                if (report.held) { skipped++; continue; }
                if (sent || report.blocked) await notifService.markEmailed(notif.id);
                if (report.blocked) continue;
                tried++;
                // A refusal gives up only on the address that was tried: one changed while the send was out keeps it.
                if (!sent && report.refused && await giveUp(notif)) refused++;
                if (tried >= EMAIL_PAGE) { stop = true; break; }
            }
            if (pending.length < EMAIL_PAGE) break;
            after = pending[pending.length - 1];
        }
        if (refused) console.log(`[Email] ${refused} notification email(s) given up: the account's address cannot be mailed`);
        if (skipped) console.log(`[Email] ${skipped} notification email(s) held back (quiet hours/stale/dup/caps)`);
    }

    // ─── Email Templates ───────────────────────────────────────

    // A notification is written in Shared's mail frame (./mail-frame); kept for callers that render one part only.
    _buildEmailHtml({ notification, theme = null }) { return notificationMail({ notification, theme }).html; }

    _buildEmailText({ notification, theme = null }) { return notificationMail({ notification, theme }).text; }

    _buildPasswordResetHtml({ username, resetUrl, expiresMinutes }) {
        return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body { margin: 0; padding: 0; background: #1a1a24; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
.container { max-width: 560px; margin: 0 auto; padding: 24px; }
.card { background: #22222c; border-radius: 12px; border: 1px solid #333340; overflow: hidden; }
.header { background: linear-gradient(135deg, #2a2a38, #1a1a24); padding: 24px; text-align: center; border-bottom: 2px solid #8b5cf6; }
.header .flame { font-size: 32px; margin-bottom: 8px; }
.header h1 { margin: 0; color: #e0e0e0; font-size: 18px; font-weight: 700; }
.body { padding: 24px; color: #b0b0b8; font-size: 14px; line-height: 1.6; }
.body .greeting { color: #e0e0e0; font-weight: 600; margin-bottom: 12px; }
.notice { background: #1a1a24; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 3px solid #8b5cf6; }
.cta { display: inline-block; background: #8b5cf6; color: #fff !important; text-decoration: none; padding: 12px 24px; border-radius: 8px; font-weight: 700; margin: 16px 0; }
.muted { color: #707080; font-size: 12px; }
.footer { padding: 16px 24px; text-align: center; color: #505060; font-size: 11px; border-top: 1px solid #333340; }
.footer a { color: #8b5cf6; text-decoration: none; }
</style></head>
<body><div class="container"><div class="card">
<div class="header"><div class="flame">🔥</div><h1>Reset Your Password</h1></div>
<div class="body">
<div class="greeting">Hey ${this._escapeHtml(username || 'there')},</div>
<p>We received a request to reset your OpenVibe password.</p>
<div class="notice">
<strong style="color:#e0e0e0">This link expires in ${expiresMinutes} minutes.</strong>
<div class="muted" style="margin-top:8px">If you did not request this, you can safely ignore this email.</div>
</div>
<a class="cta" href="${resetUrl}">Reset Password ${arrowRight}</a>
<p class="muted">If the button does not work, paste this URL into your browser:</p>
<p class="muted" style="word-break:break-all">${resetUrl}</p>
</div>
<div class="footer">
<p>For your security, this link can only be used once.</p>
<p><a href="https://openvibe.network">openvibe.network</a></p>
</div>
</div></div></body></html>`;
    }

    _buildPasswordResetText({ username, resetUrl, expiresMinutes }) {
        return [
            `Hey ${username || 'there'},`,
            '',
            'We received a request to reset your OpenVibe password.',
            `This link expires in ${expiresMinutes} minutes.`,
            '',
            `Reset your password: ${resetUrl}`,
            '',
            'If you did not request this, you can safely ignore this email.',
            '',
            'OpenVibe · https://openvibe.network',
        ].join('\n');
    }

    _escapeHtml(value) {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    /**
     * Get current email service configuration status (for admin panel).
     */
    async getStatus() {
        await this.ready;
        const apiKey = await this.db.getSetting('resend_api_key') || '';
        const issue = await this.diagnose();
        const secrets = require('../secrets');
        return {
            enabled: this._enabled,
            ready: this.isEnabled,
            issue: issue || null,
            provider: 'resend',
            from_email: this._fromEmail,
            from_name: this._fromName,
            from_email_openvibelive: await this.db.getSetting('email_from_openvibelive') || '',
            from_email_openvibegames: await this.db.getSetting('email_from_openvibegames') || '',
            from_email_openvibenetwork: await this.db.getSetting('email_from_openvibenetwork') || '',
            hasApiKey: !!apiKey,
            // Masked API key for display (show first 6 chars + last 4)
            api_key: apiKey ? apiKey.slice(0, 6) + '••••' + apiKey.slice(-4) : '',
            // Where the key comes from: env (RESEND_API_KEY, the admin UI cannot change it), database, unset.
            api_key_source: await secrets.source(this.db, 'resend_api_key'),
            api_key_env: secrets.envName('resend_api_key'),
        };
    }

    /**
     * Send a test email (admin only).
     * Throws with a descriptive error if email service is not ready.
     */
    async sendTestEmail(to) {
        await this.ready;
        const issue = await this.diagnose();
        if (issue) throw new Error(issue);

        const subject = '🔥 OpenVibe — Test Email';
        const notification = {
            icon: '🧪',
            title: 'Test Email',
            message: 'If you received this, Resend email is configured correctly!',
            priority: 'normal',
            service: 'network',
            url: 'https://openvibe.network/admin',
        };
        const { html: htmlBody, text: textBody } = notificationMail({ notification, why: 'You get this because an admin sent a test from the admin panel.' });
        const sent = await this._sendEmail({
            to,
            subject,
            htmlBody,
            textBody,
            emailType: 'test',
            metadata: { source: 'admin', provider: 'resend' },
        });
        if (!sent) throw new Error('Email send failed — check the delivery log below for details');
        return true;
    }

    /**
     * The accepted send's row and the merge of any report Resend sent before it are one transaction: the email is
     * one row, or (rolled back) none yet, never the send beside its stand-in failure row. If that transaction fails,
     * the row is still written on its own (the send is never lost from the log) and the merge is tried once more;
     * whatever is left, reconcilePending() on the email timer and after each report finishes.
     */
    async _recordAccepted(fields) {
        if (!fields.providerId) return this._recordDelivery(fields);
        fields = await this._withoutErased(fields);
        try {
            await this.db.tx(async () => {
                await this._logDelivery.run(...this._deliveryArgs(fields));
                await reconcileReport(this.db, fields.providerId);
            });
            return;
        } catch (err) {
            console.warn('[Email] Failed to record the send with its early delivery report; recording it alone:', err.message);
        }
        try {
            const kept = await this.db.prepare("SELECT 1 FROM email_delivery_log WHERE provider_id = ? AND email_type NOT LIKE 'webhook:%' LIMIT 1").get(fields.providerId);
            if (!kept) await this._recordDelivery(fields);
            await reconcileReport(this.db, fields.providerId);
        } catch (err) {
            console.warn('[Email] Early delivery report not applied yet (the sweep retries it):', err.message);
        }
    }

    /**
     * The provider said no to the address itself (addressRefused), for any kind of mail: the account that still holds
     * that address as its own is marked, so no more mail is tried there and /my tells its owner (my/security.js). An
     * address changed or taken out since the send is not marked. With a person (a notice, a digest) only their own
     * account; without one (a link, a reset), the account whose address it is: written exactly so, else the one account
     * that holds it in another case (users.email is unique only as written), never two.
     */
    async _markRefused(to, userId, reason) {
        const address = String(Array.isArray(to) ? to[0] : to || '').trim();
        if (!address) return;
        try {
            const set = 'UPDATE users SET email_bounced_at = ov_now(), email_bounce_reason = ? WHERE email_bounced_at IS NULL AND';
            if (userId != null) { await this.db.prepare(`${set} id = ? AND LOWER(email) = LOWER(?)`).run(reason, userId, address); return; }
            await this.db.prepare(`${set} (email = ? OR (LOWER(email) = LOWER(?)
                AND (SELECT COUNT(*) FROM users o WHERE LOWER(o.email) = LOWER(?)) = 1))`).run(reason, address, address, address);
        } catch (err) {
            console.warn('[Email] Failed to mark a refused address:', err.message);
        }
    }

    /**
     * The row of a mail whose person was erased while it was on its way (Resend answered, failed or timed out after the
     * erasure removed the log's rows): still counted once, with no address, subject, details, account or notice. Erased
     * means the notice's or digest's account is deleted; for a link or a reset (no account), a live account held the
     * address as it left and is deleted now, and no live account holds it. When either read fails, the row keeps none.
     */
    async _withoutErased(fields) {
        if (!String(fields.recipient || '').trim()) return fields;
        let erased;
        try {
            if (fields.userId != null) {
                erased = !!(await this.db.prepare('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NOT NULL').get(fields.userId));
            } else {
                const before = Array.isArray(fields.heldBy) ? fields.heldBy : null;
                erased = !(before && !before.length)
                    && !(await addressHolders(this.db, Array.isArray(fields.recipient) ? fields.recipient[0] : fields.recipient)).length
                    && (!before || !!(await this.db.prepare(`SELECT 1 FROM users WHERE id IN (${before.map(() => '?').join(',')}) AND deleted_at IS NOT NULL LIMIT 1`).get(...before)));
            }
        } catch { erased = true; }
        if (!erased) return fields;
        return { ...fields, recipient: '', subject: null, metadata: null, userId: null, notificationId: null, errorMessage: withoutAddresses(fields.errorMessage) };
    }

    _deliveryArgs({ emailType, recipient, subject, status, errorMessage = null, userId = null, notificationId = null, metadata = null, providerId = null }) {
        return [emailType, recipient, subject || null, status, errorMessage, userId, notificationId, metadata ? JSON.stringify(metadata) : null, providerId];
    }

    async _recordDelivery(fields) {
        const { emailType, recipient, subject, status, errorMessage = null, userId = null, notificationId = null, metadata = null, providerId = null } = await this._withoutErased(fields);
        try {
            await this._logDelivery.run(...this._deliveryArgs({ emailType, recipient, subject, status, errorMessage, userId, notificationId, metadata, providerId }));
        } catch (err) {
            console.warn('[Email] Failed to record email delivery log:', err.message);
        }
    }
}

module.exports = { EmailService, refusalReason };
