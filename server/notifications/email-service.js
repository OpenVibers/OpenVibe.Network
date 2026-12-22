'use strict';

// ═══════════════════════════════════════════════════════════════
// Email Service (Resend)
// Sends transactional emails via Resend API.
// Only sends for CRITICAL priority + eligible categories.
// Configuration stored in site_settings and managed via admin UI.
// ═══════════════════════════════════════════════════════════════

const https = require('https');
const { reconcileReport } = require('./resend-webhook');
const glyphs = require('openvibe-shared/glyphs');
const arrowRight = glyphs.svg('arrow-right', { size: 16 });

/** A notification's structured data, whether the queue handed it JSON or an object. */
function richOf(notification) {
    const rc = notification && notification.rich_content;
    if (!rc) return {};
    if (typeof rc === 'object') return rc;
    try { return JSON.parse(rc) || {}; } catch { return {}; }
}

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

    async _sendEmail({ to, subject, htmlBody, textBody, emailType = 'generic', userId = null, notificationId = null, metadata = null, fromEmail = null }) {
        if (!to) return false;
        await this.ready;

        if (!this.isEnabled) {
            const reason = (await this.diagnose()) || 'Email service is disabled or not configured';
            await this._recordDelivery({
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
                emailType,
                recipient: to,
                subject,
                status: 'failed',
                errorMessage: err.message,
                userId,
                notificationId,
                metadata,
            });
            console.error(`[Email] Send failed (to: ${to}):`, err.message);
            return false;
        }
    }

    /**
     * Send a notification email.
     * @param {Object} opts - { to, username, subject, notification }
     * @returns {Promise<boolean>} true on success
     */
    async sendNotificationEmail({ to, username, subject, notification }) {
        const htmlBody = this._buildEmailHtml({ username, notification });
        const textBody = this._buildEmailText({ username, notification });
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
            metadata: {
                category: notification.category || null,
                priority: notification.priority || null,
                service: notification.service || null,
            },
        });
        if (sent) {
            console.log(`[Email] Sent to ${to}: ${subject || notification.title || 'Notification'}`);
        }
        return sent;
    }

    /**
     * Send one digest email (hourly/daily/weekly summary).
     * @param {Object} opts - { to, username, userId, period, items, total }
     * @returns {Promise<boolean>} true on success
     */
    async sendDigestEmail({ to, username, userId = null, period = 'daily', items = [], total = items.length }) {
        const subject = `Your OpenVibe digest: ${total} new`;
        const htmlBody = this._buildDigestHtml({ username, items, total });
        const textBody = this._buildDigestText({ username, items, total });
        const sent = await this._sendEmail({
            to,
            subject,
            htmlBody,
            textBody,
            emailType: `notification_digest:${period}`,
            userId,
            metadata: { period, count: total },
        });
        if (sent) console.log(`[Email] Sent ${period} digest to ${to}: ${total} new`);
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
            console.log(`[Email] Password reset email sent to ${to}`);
        }
        return sent;
    }

    /**
     * Process the email queue — finds critical notifications not yet emailed.
     * @param {import('./notification-service').NotificationService} notifService
     */
    async processQueue(notifService) {
        await this.ready;
        if (!this.isEnabled) return;

        const pending = await notifService.getPendingEmails();
        if (pending.length === 0) return;

        console.log(`[Email] Processing ${pending.length} pending email(s)...`);

        let skipped = 0;
        for (const notif of pending) {
            const digest = notifService.isDigest ? await notifService.isDigest(notif) : false;
            if (!(await notifService.shouldEmail(notif))) {
                // A digested notification stays pending for runDigests(); anything else will never email.
                if (!digest) await notifService.markEmailed(notif.id);
                continue;
            }
            // Quiet hours hold a normal email until the window ends; a critical one breaks through.
            if (notif.priority !== 'critical' && notifService.inQuietHours && await notifService.inQuietHours(notif.user_id)) {
                skipped++;
                continue;
            }
            const why = notifService.emailGuard ? await notifService.emailGuard(notif) : null;
            if (why) {
                // Caps: leave the row un-emailed only if the cap may lift (it won't for stale/dup).
                if (why === 'stale' || why === 'dup') await notifService.markEmailed(notif.id);
                skipped++;
                continue;
            }
            const subject = notif.type === 'STREAM_LIVE'
                ? `🔴 ${notif.sender_name || 'A streamer you follow'} is live${notif.message ? ': ' + String(notif.message).slice(0, 80) : ''}`
                : `🔥 OpenVibe — ${notif.title}`;
            const sent = await this.sendNotificationEmail({
                to: notif.email,
                username: notif.display_name || notif.username,
                subject,
                notification: notif,
            });
            if (sent) await notifService.markEmailed(notif.id);
        }
        if (skipped) console.log(`[Email] ${skipped} notification email(s) held back (quiet hours/stale/dup/caps)`);
    }

    // ─── Email Templates ───────────────────────────────────────

    _buildEmailHtml({ username, notification }) {
        // The facts, actions and next steps are passed through for the notification template; it renders them
        // (and escapes every string) rather than this mailer reading the host's words into its own markup.
        notification.rich_content = richOf(notification);
        const priorityColor = { low: '#888', normal: '#8b5cf6', high: '#f39c12', critical: '#e74c3c' };
        const color = priorityColor[notification.priority] || '#8b5cf6';

        return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>
body { margin: 0; padding: 0; background: #1a1a24; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
.container { max-width: 560px; margin: 0 auto; padding: 24px; }
.card { background: #22222c; border-radius: 12px; border: 1px solid #333340; overflow: hidden; }
.header { background: linear-gradient(135deg, #2a2a38, #1a1a24); padding: 24px; text-align: center; border-bottom: 2px solid ${color}; }
.header .flame { font-size: 32px; margin-bottom: 8px; }
.header h1 { margin: 0; color: #e0e0e0; font-size: 18px; font-weight: 700; }
.body { padding: 24px; color: #b0b0b8; font-size: 14px; line-height: 1.6; }
.body .greeting { color: #e0e0e0; font-weight: 600; margin-bottom: 12px; }
.notif-box { background: #1a1a24; border-radius: 8px; padding: 16px; margin: 16px 0; border-left: 3px solid ${color}; }
.notif-box .icon { font-size: 20px; margin-bottom: 6px; }
.notif-box .title { color: #e0e0e0; font-weight: 600; font-size: 15px; }
.notif-box .message { color: #b0b0b8; margin-top: 6px; }
.notif-box .meta { color: #707080; font-size: 11px; margin-top: 8px; }
.cta { display: inline-block; background: ${color}; color: #fff; text-decoration: none; padding: 10px 24px; border-radius: 8px; font-weight: 600; margin: 16px 0; }
.footer { padding: 16px 24px; text-align: center; color: #505060; font-size: 11px; border-top: 1px solid #333340; }
.footer a { color: #8b5cf6; text-decoration: none; }
</style></head>
<body><div class="container"><div class="card">
<div class="header"><div class="flame">🔥</div><h1>OpenVibe</h1></div>
<div class="body">
<div class="greeting">Hey ${this._escapeHtml(username || 'there')},</div>
<p>You have an important notification:</p>
<div class="notif-box">
<div class="icon">${this._escapeHtml(notification.icon || '🔔')}</div>
<div class="title">${this._escapeHtml(notification.title)}</div>
${notification.message ? `<div class="message">${this._escapeHtml(notification.message)}</div>` : ''}
<div class="meta">${notification.service ? `From ${this._escapeHtml(notification.service)} · ` : ''}${notification.priority?.toUpperCase()} priority</div>
</div>
${notification.url ? `<a class="cta" href="${this._escapeHtml(notification.url)}">View Details ${arrowRight}</a>` : ''}
</div>
<div class="footer">
<p>You're receiving this because it's a critical notification.</p>
<p><a href="https://openvibe.network/notifications">Manage notification preferences</a> · <a href="https://openvibe.network">openvibe.network</a></p>
</div>
</div></div></body></html>`;
    }

    _buildEmailText({ username, notification }) {
        const rich = richOf(notification);
        const facts = Array.isArray(rich.facts) ? rich.facts.filter((f) => f && f.label && f.value) : [];
        const actions = Array.isArray(rich.actions) ? rich.actions.filter((a) => a && a.label && a.href) : [];
        return [
            `Hey ${username || 'there'},`,
            '',
            'You have an important notification from OpenVibe:',
            '',
            `${notification.icon || '🔔'} ${notification.title}`,
            notification.message || '',
            ...(facts.length ? ['', ...facts.map((f) => `${f.label}: ${f.value}${f.href ? ` (${f.href})` : ''}`)] : []),
            ...(actions.length ? ['', ...actions.map((a) => `${a.label}: ${a.href}`)] : []),
            ...(rich.next ? ['', String(rich.next)] : []),
            '',
            notification.url ? `View details: ${notification.url}` : '',
            '',
            '---',
            'Manage preferences: https://openvibe.network/notifications',
            'OpenVibe · https://openvibe.network',
        ].join('\n');
    }

    _buildDigestHtml({ username, items, total }) {
        const more = Math.max(0, Number(total) - items.length);
        const list = items.map((n) => `<li><strong>${this._escapeHtml(n.title)}</strong>`
            + `${n.service ? ` · ${this._escapeHtml(n.service)}` : ''}`
            + `${n.url ? ` · <a href="${this._escapeHtml(n.url)}">Open</a>` : ''}</li>`).join('');
        return `<p>Hey ${this._escapeHtml(username || 'there')},</p>
<p>Your OpenVibe digest: ${Number(total)} new</p>
<ul>${list}</ul>
${more ? `<p>and ${more} more</p>` : ''}
<p><a href="https://openvibe.network/notifications">Manage notification preferences</a></p>`;
    }

    _buildDigestText({ username, items, total }) {
        const more = Math.max(0, Number(total) - items.length);
        const lines = [`Hey ${username || 'there'},`, '', `Your OpenVibe digest: ${Number(total)} new`, ''];
        for (const n of items) {
            lines.push(`${n.title}${n.service ? ` · ${n.service}` : ''}${n.url ? ` · ${n.url}` : ''}`);
        }
        if (more) lines.push('', `and ${more} more`);
        lines.push('', '---', 'Manage preferences: https://openvibe.network/notifications', 'OpenVibe · https://openvibe.network');
        return lines.join('\n');
    }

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
        const sent = await this._sendEmail({
            to,
            subject,
            htmlBody: this._buildEmailHtml({ username: 'Admin', notification }),
            textBody: this._buildEmailText({ username: 'Admin', notification }),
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

    _deliveryArgs({ emailType, recipient, subject, status, errorMessage = null, userId = null, notificationId = null, metadata = null, providerId = null }) {
        return [emailType, recipient, subject || null, status, errorMessage, userId, notificationId, metadata ? JSON.stringify(metadata) : null, providerId];
    }

    async _recordDelivery({ emailType, recipient, subject, status, errorMessage = null, userId = null, notificationId = null, metadata = null, providerId = null }) {
        try {
            await this._logDelivery.run(...this._deliveryArgs({ emailType, recipient, subject, status, errorMessage, userId, notificationId, metadata, providerId }));
        } catch (err) {
            console.warn('[Email] Failed to record email delivery log:', err.message);
        }
    }
}

module.exports = { EmailService };
