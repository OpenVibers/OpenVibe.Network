'use strict';
// ═══════════════════════════════════════════════════════════════
// Email verification — proves the user controls the address before OpenVibe will send
// opt-in mail (go-live alerts etc.) to it. Tokens are random, hashed at rest, single-use,
// bound to the exact address they were issued for, and rate-limited per user + globally
// so the endpoint can't be used to spray a stranger's inbox or burn the email budget.
// ═══════════════════════════════════════════════════════════════
const express = require('express');
const crypto = require('crypto');

const TOKEN_TTL_MIN = 60;

function hashToken(t) { return crypto.createHash('sha256').update(String(t)).digest('hex'); }

// What became of a link, as one stable word a client reads instead of matching the English sentence:
//   verified    the link was good and the address is now verified
//   used        the link was consumed before (by this request's twin, an earlier tab, a retry) and its address is
//               still verified: never retry it
//   expired     the link outlived its 60 minutes: ask for a new one
//   invalidated the address changed, left the account, went to another account, or is no longer verified since
//               this link was used: ask for a new one
//   invalid     no such link (mistyped, or its address was removed)
const failed = (state, error) => ({ ok: false, state, error });

/** A stored time (text 'YYYY-MM-DD HH:MM:SS' in UTC, an ISO string or a Date) as epoch milliseconds, or NaN. */
function timeMs(v) {
    if (v instanceof Date) return v.getTime();
    const s = String(v || '').trim().replace(' ', 'T');
    return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(s) ? s : s + 'Z');
}

/** Whole seconds until a throttle window that began at `startedAt` and lasts `windowSec` lets the next request in (at least 1). */
function secondsLeft(startedAt, windowSec, now = Date.now()) {
    const start = timeMs(startedAt);
    if (!Number.isFinite(start)) return windowSec;
    return Math.max(1, Math.min(windowSec, Math.ceil((start + windowSec * 1000 - now) / 1000)));
}

/**
 * A link that was consumed before. "used" promises the address is confirmed, so it is said only while the link's
 * address is still verified on its account; one unverified since (changed away and back, re-proof before making it
 * primary) is "invalidated", so the person asks for a new link instead of being told there is nothing left to do.
 */
async function usedAnswer(db, row) {
    const user = await db.prepare('SELECT 1 AS yes FROM users WHERE id = ? AND email_verified = 1 AND LOWER(email) = LOWER(?)').get(row.user_id, row.email);
    const card = user || await db.prepare('SELECT 1 AS yes FROM account_emails WHERE user_id = ? AND verified = 1 AND LOWER(email) = LOWER(?)').get(row.user_id, row.email);
    if (user || card) return failed('used', 'This verification link was already used.');
    return failed('invalidated', 'This link was used before, but the address is no longer confirmed on your account — request a new one.');
}

function baseUrl(req) {
    try { return require('./reset-tokens').buildBaseUrl(req); } catch { /* */ }
    return 'https://openvibe.network';
}

/**
 * Issue + send a verification email. Returns { ok, reason, retry_after? }.
 * reasons: no-email, already-verified, email-disabled, rate-limited, cap; the two throttles carry retry_after (seconds).
 */
async function sendVerification(req, user, { force = false } = {}) {
    const db = req.app.locals.db;
    const emailService = req.app.locals.emailService;
    if (!user?.email) return { ok: false, reason: 'no-email' };
    if (user.email_verified && !force) return { ok: false, reason: 'already-verified' };
    if (!emailService?.isEnabled) return { ok: false, reason: 'email-disabled' };

    // Per-user: 1 per 3 minutes, N per day (site_settings email_verify_user_daily_cap, default 6); 5 per day per address.
    // A throttled answer says when the next request can pass (retry_after): every window that holds it is counted and
    // the longest one is named, so a client that waits that long is not turned away again by another window.
    const dayCap = await require('../notifications/email-limits').appliedLimit(db, 'email_verify_user_daily_cap');
    const recent = await db.prepare("SELECT COUNT(*) AS c, MAX(created_at) AS last FROM email_verification_tokens WHERE user_id = ? AND created_at > datetime('now','-3 minutes')").get(user.id);
    const today = await db.prepare("SELECT COUNT(*) AS c FROM email_verification_tokens WHERE user_id = ? AND created_at > datetime('now','-1 day')").get(user.id);
    const perAddr = await db.prepare("SELECT COUNT(*) AS c FROM email_verification_tokens WHERE LOWER(email) = LOWER(?) AND created_at > datetime('now','-1 day')").get(user.email);
    const n = (r) => Number(r?.c) || 0;
    const waits = [];
    if (n(recent) > 0) waits.push(secondsLeft(recent.last, 180));
    const capped = n(today) >= dayCap || n(perAddr) >= 5;
    if (n(today) >= dayCap) {
        // The link that has to leave the 24 hours before one more fits (the oldest, or later when the cap was lowered).
        const k = n(today) - dayCap;
        const edge = await db.prepare("SELECT created_at FROM email_verification_tokens WHERE user_id = ? AND created_at > datetime('now','-1 day') ORDER BY created_at ASC LIMIT 1 OFFSET ?").get(user.id, k);
        waits.push(secondsLeft(edge?.created_at, 86400));
    }
    if (n(perAddr) >= 5) {
        // Same address hammered from many accounts (abuse). The time of another account's link is not this caller's
        // to learn, so when the link that has to leave is someone else's the answer is the whole day.
        const edge = await db.prepare("SELECT user_id, created_at FROM email_verification_tokens WHERE LOWER(email) = LOWER(?) AND created_at > datetime('now','-1 day') ORDER BY created_at ASC LIMIT 1 OFFSET ?").get(user.email, n(perAddr) - 5);
        waits.push(edge && String(edge.user_id) === String(user.id) ? secondsLeft(edge.created_at, 86400) : 86400);
    }
    if (waits.length) return { ok: false, reason: capped ? 'cap' : 'rate-limited', retry_after: Math.max(...waits) };
    // A bouncing address gets no more mail until the user changes it.
    if (user.email_bounced_at) return { ok: false, reason: 'bounced' };

    const raw = crypto.randomBytes(32).toString('base64url');
    await db.prepare(`INSERT INTO email_verification_tokens (token_hash, user_id, email, expires_at) VALUES (?, ?, ?, datetime('now', '+${TOKEN_TTL_MIN} minutes'))`)
        .run(hashToken(raw), user.id, user.email);
    const verifyUrl = `${baseUrl(req)}/verify-email?token=${encodeURIComponent(raw)}`;
    const sent = await emailService.sendVerificationEmail({ to: user.email, username: user.display_name || user.username, verifyUrl, expiresMinutes: TOKEN_TTL_MIN });
    return sent ? { ok: true } : { ok: false, reason: 'send-failed' };
}

/** Consume a token. Returns { ok, state, error?, user? } (state: see the list above). */
async function consumeToken(db, raw) {
    if (!raw) return failed('invalid', 'Missing token');
    const row = await db.prepare("SELECT * FROM email_verification_tokens WHERE token_hash = ?").get(hashToken(raw));
    if (!row) return failed('invalid', 'This verification link is invalid.');
    // Used before expired: a consumed link stays "used" however late the retry comes.
    if (row.used_at) return usedAnswer(db, row);
    // An unreadable expiry counts as expired, never as still valid.
    const expiresAt = timeMs(row.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return failed('expired', 'This verification link has expired — request a new one from your account page.');
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
    if (!user) return failed('invalidated', 'Account not found.');
    if (row.account_email_id) {
        const r = await require('../identity/emails').consume(db, row);
        return r?.state === 'used' ? usedAnswer(db, row) : r;
    }
    if (!user.email || user.email.toLowerCase() !== String(row.email).toLowerCase()) {
        return failed('invalidated', 'Your email address changed since this link was sent — request a new one.');
    }
    // Claim the token and verify the account in one transaction: the conditional UPDATE means of two
    // concurrent uses of one link exactly one succeeds (decision 1, plan T2).
    let claimed;
    try { claimed = await db.tx(async (t) => {
        // The address is read again under the row lock: one changed between the check above and this write is not verified.
        const now = await t.prepare('SELECT email FROM users WHERE id = ? FOR UPDATE').get(user.id);
        if (!now?.email || now.email.toLowerCase() !== String(row.email).toLowerCase()) return 'changed';
        const n = (await t.prepare("UPDATE email_verification_tokens SET used_at = ov_now() WHERE token_hash = ? AND used_at IS NULL").run(row.token_hash)).changes;
        if (!n) return false;
        await t.prepare("UPDATE users SET email_verified = 1, email_verified_at = ov_now(), email_bounced_at = NULL, email_bounce_reason = NULL WHERE id = ?").run(user.id);
        await require('../identity/emails').freeErased(t, now.email);
        await t.prepare("UPDATE account_emails SET verified = 1, verified_at = ov_now() WHERE user_id = ? AND is_primary = 1 AND LOWER(email) = LOWER(?)").run(user.id, now.email);
        return true;
    }); } catch (err) {
        if (err.code !== '23505' || !/account_email_exclusive|account_emails_verified_email_unique/.test(String(err.constraint || err.message || ''))) throw err;
        return failed('invalidated', 'This address is already on another account. Sign in with that account or use a different address.');
    }
    if (claimed === 'changed') return failed('invalidated', 'Your email address changed since this link was sent — request a new one.');
    if (!claimed) return usedAnswer(db, row);
    return { ok: true, state: 'verified', user };
}

/** Called when a user sets/changes their address: unverify + (best-effort) send a new link. */
async function onEmailChanged(req, userId) {
    const db = req.app.locals.db;
    await db.prepare('UPDATE users SET email_verified = 0, email_verified_at = NULL, email_bounced_at = NULL, email_bounce_reason = NULL WHERE id = ?').run(userId);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if (user?.email) await db.prepare('UPDATE account_emails SET email = ?, verified = 0, verified_at = NULL WHERE user_id = ? AND is_primary = 1').run(user.email, userId);
    // Taken out (an empty Email field): the main address leaves the Email addresses card too, so nothing still names it.
    else if (user) await db.prepare('DELETE FROM account_emails WHERE user_id = ? AND is_primary = 1').run(userId);
    if (user?.email) sendVerification(req, user).catch(() => {});
}

function routes(requireAuth) {
    const router = express.Router();

    // Status for the account page: { email, verified, bounced, can_resend }
    router.get('/email/status', requireAuth, async (req, res) => {
        const db = req.app.locals.db;
        const u = await db.prepare('SELECT email, email_verified, email_verified_at, email_bounced_at, email_bounce_reason FROM users WHERE id = ?').get(req.user.id) || {};
        const recent = (await db.prepare("SELECT MAX(created_at) AS t FROM email_verification_tokens WHERE user_id = ? AND created_at > datetime('now','-3 minutes')").get(req.user.id))?.t || null;
        // No main address, but addresses on the Email addresses card (account_emails): the page names them instead of
        // saying the account has none (12-09, UI note #284).
        const addresses = u.email ? [] : await db.prepare('SELECT email, verified FROM account_emails WHERE user_id = ? ORDER BY is_primary DESC, verified DESC, id ASC LIMIT 5').all(req.user.id).catch(() => []);
        res.json({
            addresses: addresses.map((a) => ({ email: a.email, verified: !!a.verified })),
            ok: true,
            email: u.email || null,
            verified: !!u.email_verified,
            verified_at: u.email_verified_at || null,
            bounced: !!u.email_bounced_at,
            bounce_reason: u.email_bounce_reason || null,
            email_enabled: !!req.app.locals.emailService?.isEnabled,
            can_resend: !!u.email && !u.email_verified && !recent,
        });
    });

    router.post('/email/send-verification', requireAuth, async (req, res) => {
        try {
            const db = req.app.locals.db;
            const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
            const r = await sendVerification(req, user);
            if (r.ok) return res.json({ ok: true, message: `Verification email sent to ${user.email}. Check your inbox (and spam).` });
            const msg = {
                'no-email': 'Add an email address to your profile first.',
                'already-verified': 'Your email is already verified.',
                'email-disabled': 'Email delivery is not configured on this site yet.',
                'rate-limited': 'A verification email was sent moments ago — give it a few minutes.',
                'cap': 'Too many verification emails today. Try again tomorrow.',
                'bounced': 'That address bounced. Update your email address, then verify the new one.',
                'send-failed': 'The email could not be sent. Try again later.',
            }[r.reason] || 'Could not send verification email.';
            if (r.retry_after) res.set('Retry-After', String(r.retry_after));
            res.status(r.reason === 'rate-limited' || r.reason === 'cap' ? 429 : 400).json({ ok: false, error: msg, reason: r.reason, ...(r.retry_after ? { retry_after: r.retry_after } : {}) });
        } catch (err) {
            console.error('[EmailVerify] send error:', err);
            res.status(500).json({ ok: false, error: 'Failed to send verification email' });
        }
    });

    // JSON verify (used by the /verify-email page). Every answer names its state; a failure is final for this link
    // (a retry of it can only say "used" again), so a client never resends the same token.
    router.post('/email/verify', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        const db = req.app.locals.db;
        const r = await consumeToken(db, String(req.body?.token || ''));
        if (!r.ok) return res.status(400).json({ ok: false, state: r.state || 'invalid', error: r.error });
        try {
            await req.app.locals.notificationService?.create({ user_id: r.user.id, type: 'EMAIL_VERIFIED', title: 'Email verified', message: `${r.email || r.user.email} is confirmed.`, service: 'network', url: 'https://openvibe.my/' });
        } catch { /* */ }
        res.json({ ok: true, state: 'verified', email: r.email || r.user.email });
    });

    return router;
}

module.exports = { routes, sendVerification, consumeToken, onEmailChanged };
