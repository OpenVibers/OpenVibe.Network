'use strict';
/**
 * The authenticator (/api/auth/mfa) and passkey (/api/auth/passkeys) routers' per-address limits.
 *
 * Attempts (a code, a password, a passkey ceremony: every POST) stay at 30 a minute. Reading your own state (GET) is
 * not an attempt and has its own count: the account hub's Security section reads both on every load, so a phone and a
 * desktop behind one home address opening it a few times spent the attempt budget, the reads came back 429 even after
 * the page's one retry, and a failed read could also block the next real enrolment (plan new 32, 12-05).
 * Reads stay bounded (120 a minute) and never draw on the attempt budget, nor attempts on theirs.
 */
const rateLimit = require('express-rate-limit');

const MINUTE = 60_000;
const isRead = (req) => req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS';

function securityLimits({ attempts = 30, reads = 120, skip = () => false } = {}) {
    const base = { windowMs: MINUTE, standardHeaders: true, legacyHeaders: false };
    return [
        rateLimit({ ...base, max: attempts, skip: (req) => isRead(req) || skip(req) }),
        rateLimit({ ...base, max: reads, skip: (req) => !isRead(req) || skip(req) }),
    ];
}

module.exports = { securityLimits, isRead };
