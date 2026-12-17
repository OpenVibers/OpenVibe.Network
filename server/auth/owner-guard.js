'use strict';

// ═══════════════════════════════════════════════════════════════
// Owner guard + secret-key detection for openvibe.network.
//
// Owner authority follows the existing immutable account subject, never a username, an old
// URL, a client-provided is_owner flag or a token's presentation fields. Call with the live
// users row from verifySession(). Missing/malformed configuration grants no privileges.
const USER_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;

function ownerSubject(env = process.env) {
    return USER_SUBJECT.test(env.OWNER_SUBJECT || '') ? env.OWNER_SUBJECT : null;
}

function subjectList(value) {
    return [...new Set(String(value || '').split(',').map((s) => s.trim()).filter((s) => USER_SUBJECT.test(s)))];
}

function isOwnerSubject(user, env = process.env) {
    const pin = ownerSubject(env);
    return !!(pin && user && user.subject_id === pin);
}

// Target protection is different from permission to act: a suspended or demoted owner
// is still protected. Without a pin, do not infer which admin is safe to modify.
function protectedOwner(user, env = process.env) {
    return isOwnerSubject(user, env) || (!ownerSubject(env) && user?.role === 'admin');
}

function isOwner(user, env = process.env) {
    return isOwnerSubject(user, env) && user.role === 'admin' && !Number(user.is_anon) &&
        !Number(user.is_banned) && !user.merged_into && !user.deleted_at;
}

function requireOwner(req, res, next) {
    if (!isOwner(req.user)) {
        return res.status(403).json({ ok: false, error: 'Owner access required' });
    }
    next();
}

// A settings/registry key is "sensitive" if its name looks like a credential.
const SENSITIVE_RE = /(api[_-]?key|secret|token|password|client_id|client_secret|service_account|private[_-]?key|access[_-]?key|webhook_secret)/i;
const SENSITIVE_PREFIXES = [
    'ai_', 'stripe_', 'paypal_', 'crypto_', 'tts_',
    'ses_', 'aws_', 's3_', 'b2_', 'backblaze', 'smtp_',
    'deploy_cloudflare', 'discord_bot', 'discord_oauth', 'resend_', 'net.',
];
const SENSITIVE_EXACT = new Set([
    'youtube_api_key', 'resend_api_key',
    'discord_bot_token', 'discord_oauth_client_secret',
]);

function isSensitiveSettingKey(key) {
    if (!key) return false;
    const k = String(key).toLowerCase();
    if (SENSITIVE_EXACT.has(k)) return true;
    if (SENSITIVE_PREFIXES.some((p) => k.startsWith(p))) return true;
    return SENSITIVE_RE.test(k);
}

function maskSecret(v) {
    if (v == null) return v;
    const s = String(v);
    if (!s) return s;
    return s.length <= 8 ? '••••••••' : '••••' + s.slice(-4);
}

module.exports = { isOwner, requireOwner, isSensitiveSettingKey, maskSecret, ownerSubject, isOwnerSubject, protectedOwner, subjectList };
