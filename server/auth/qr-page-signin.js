'use strict';
/**
 * Sign in with your phone (owner, 2027-01-01; NETWORK_QR_SIGNIN_PAGE, off by default, and only with NETWORK_QR_SIGNIN
 * on). The other direction of server/auth/qr-signin.js, the one known from Discord and WhatsApp: the SIGN-IN PAGE
 * shows the code, and a phone where the person is already signed in says yes.
 *
 *   1. The sign-in page, with no session, asks POST /auth/qr/page/start. It gets a QR of
 *      https://<network>/q#p.<id>.<secret>, a two-digit number to show beside it, and an httpOnly ov_qrp cookie
 *      (path /auth/qr/page, SameSite=Strict, Secure) that binds the request to this one browser.
 *   2. The phone opens /q, reads the fragment and asks POST /auth/qr/page/view with its own session: what asks
 *      (browser and system, and when) and three numbers. The person picks the one the big screen shows and presses
 *      "Yes, sign it in" or "No" (POST /auth/qr/page/answer).
 *   3. The big screen's next GET /auth/qr/page/status, with its ov_qrp cookie, makes an ordinary Network session, once.
 *
 * Security, as strong as the other direction:
 *   - the secret lives only in the fragment, which no server log or Referer sees; the secret, the cookie nonce and
 *     the number are stored only as SHA-256. A request lives two minutes and completes once (approved -> used in one
 *     update). Only the browser holding ov_qrp can finish it.
 *   - the number is picked out of three on the phone, not only shown, and one wrong pick ends the request. The three
 *     are fixed when the request is made, so opening the link twice tells nothing. This is what keeps a person who
 *     is sent a picture of someone's code from signing that someone in by one tap: they must look at the screen
 *     that asks. It cannot stop a person who is talked into reading out a number; the phone says plainly what asks,
 *     and the notice below tells them how to end it.
 *   - approving needs a full session on the phone: the browser's own sign-in cookie (never a Bearer, so never an API
 *     key, an app's token or a Dock token), never an anon, and, where the account has a second factor (an
 *     authenticator or a passkey), a sign-in with it in the last ten minutes: the rule of the other sensitive acts
 *     (identity/usernames.js verifyStep). The new session inherits the phone's auth_time, so it is never itself a
 *     fresh sign-in, and never carries a second factor.
 *   - an unknown id, a wrong secret, a used, answered or expired request all answer the same 404.
 *   - limits: per address on start and on every failure (index.js mounts the /auth/qr limiter in front), per account
 *     on view and answer.
 *   - the person gets the usual "New sign-in" notice, with where to end that session.
 *   - nothing here logs a secret, a number, a cookie, an email or an IP, and audit_log details carry none of them.
 */

const crypto = require('crypto');
const express = require('express');
const rateLimit = require('express-rate-limit');
const qr = require('./qr-signin');
const { setSessionCookies } = require('./session');
const { isFreshSignIn } = require('../identity/reauth');
const { reauthUrl } = require('./reauth');
const mfa = require('./mfa');

const COOKIE = 'ov_qrp';
const COOKIE_PATH = '/auth/qr/page';
const COOKIE_OPTS = { httpOnly: true, secure: true, sameSite: 'strict', path: COOKIE_PATH };
const HEX32 = /^[0-9a-f]{32}$/;
const ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const secretHash = (secret) => sha256(`qrp-secret:${secret}`);
const nonceHash = (nonce) => sha256(`qrp-nonce:${nonce}`);
const codeHash = (code) => sha256(`qrp-code:${code}`);

/** Is the sign-in page's code on? It needs the QR routes mounted (NETWORK_QR_SIGNIN) and its own switch. */
function enabled(config = require('../config')) {
    return qr.enabled(config) && !!config.qrSignin.page;
}

/** The right number and two others, all different, in rising order (the order says nothing). */
function threeChoices(code) {
    const set = new Set([code]);
    while (set.size < 3) set.add(crypto.randomInt(10, 100));
    return [...set].sort((a, b) => a - b).join(',');
}

function createQrPageSignin({ db, config, privateKey, signToken, requireAuth, notifications = null, now = () => Date.now() }) {
    const router = express.Router();
    const base = config.networkUrl || config.baseUrl || 'https://openvibe.network';
    const nowIso = () => new Date(now()).toISOString();
    const notFound = (res) => res.status(404).json({ error: 'not_found' });
    const clear = (res) => res.clearCookie(COOKIE, COOKIE_OPTS);
    router.use((req, res, next) => {
        res.set('Cache-Control', 'no-store');
        if (req.method === 'POST' && !qr.sameOrigin(req, config)) return res.status(403).json({ error: 'origin not allowed' });
        next();
    });

    // Per address: a page renews its code at most ten times, so 30 in 15 minutes is a reload or two to spare.
    const startLimit = rateLimit({ windowMs: 15 * 60_000, max: 30, standardHeaders: true, legacyHeaders: false, validate: false,
        handler: (_req, res) => res.status(429).json({ error: 'too_many_codes', error_description: 'Too many codes from here. Try again in a few minutes.' }) });
    // Per account, after the session is known: looking and answering.
    const accountLimit = rateLimit({ windowMs: 15 * 60_000, max: 20, standardHeaders: true, legacyHeaders: false, validate: false,
        keyGenerator: (req) => `qrp:${req.user.id}`,
        handler: (_req, res) => res.status(429).json({ error: 'too_many_tries', error_description: 'Too many tries. Try again in a few minutes.' }) });

    async function fullSession(req, res, next) {
        const claims = req.tokenClaims || {};
        if (req.headers.authorization || req.dockScope || claims.client_id || claims.scope || Number(req.user.is_anon)) {
            return res.status(403).json({ error: 'full_session_required', error_description: 'Sign in on this phone first.' });
        }
        const factorFresh = isFreshSignIn(claims, now()) && Number.isFinite(claims.mfa_time) && claims.mfa_time === claims.auth_time;
        if (!factorFresh && await mfa.hasFactor(db, req.user.id)) {
            return res.status(401).json({ error: 'reauth_required', error_description: 'Sign in again on this phone to say yes.', reauth_url: reauthUrl(base, '/q') });
        }
        next();
    }

    /** The waiting request the phone names by id and secret, or null: every other case looks the same. */
    async function waiting(body) {
        const id = String((body && body.id) || '');
        const secret = String((body && body.secret) || '');
        if (!ID_RE.test(id) || !HEX32.test(secret)) return null;
        const row = await db.prepare('SELECT * FROM qr_page_requests WHERE id = ?').get(id);
        if (!row || row.status !== 'waiting' || row.expires_at <= nowIso() || !qr.sameHash(row.secret_hash, secretHash(secret))) return null;
        return row;
    }

    // ── Start (the sign-in page, no session) ───────────────────
    router.post('/start', startLimit, async (req, res) => {
        const id = qr.newUlid(now());
        const secret = crypto.randomBytes(16).toString('hex');
        const nonce = crypto.randomBytes(16).toString('hex');
        const code = crypto.randomInt(10, 100);
        const expiresAt = new Date(now() + qr.TTL_MS).toISOString();
        const url = new URL('/q', base);
        url.hash = `p.${id}.${secret}`;
        let qrSvg;
        try { qrSvg = await qr.qrSvgOf(url.toString()); } catch { return res.status(500).json({ error: 'qr_unavailable' }); }
        // One waiting request per browser: a renewed code ends the one before it.
        const old = String((req.cookies && req.cookies[COOKIE]) || '');
        if (HEX32.test(old)) await db.prepare("DELETE FROM qr_page_requests WHERE browser_nonce_hash = ? AND status = 'waiting'").run(nonceHash(old));
        await db.prepare(`INSERT INTO qr_page_requests (id, secret_hash, browser_nonce_hash, code_hash, choices, device_summary, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, secretHash(secret), nonceHash(nonce), codeHash(code), threeChoices(code),
            qr.deviceSummary(req.headers['user-agent']), expiresAt);
        res.cookie(COOKIE, nonce, { ...COOKIE_OPTS, maxAge: qr.TTL_MS + 60_000 });
        res.status(201).json({ expires_at: expiresAt, code: String(code), url: url.toString(), qr_svg: qrSvg });
    });

    // ── View (the phone, signed in) ────────────────────────────
    router.post('/view', requireAuth, accountLimit, fullSession, async (req, res) => {
        const row = await waiting(req.body);
        if (!row) return notFound(res);
        res.json({ device: row.device_summary, asked_at: row.created_at, choices: row.choices.split(',') });
    });

    // ── Answer (the phone, signed in): the picked number and yes, or no ──
    router.post('/answer', requireAuth, accountLimit, fullSession, async (req, res) => {
        const row = await waiting(req.body);
        if (!row) return notFound(res);
        const yes = req.body.approve === true;
        const code = String(req.body.code || '');
        if (yes && !qr.CODE_RE.test(code)) return res.status(400).json({ error: 'code_required' });
        const match = yes && qr.sameHash(row.code_hash, codeHash(code));
        const authTime = Number.isFinite(Number(req.tokenClaims.auth_time)) ? Math.trunc(Number(req.tokenClaims.auth_time)) : null;
        const won = await db.prepare(`UPDATE qr_page_requests SET status = ?, user_id = ?, approver_auth_time = ?
            WHERE id = ? AND status = 'waiting' AND expires_at > ?`)
            .run(match ? 'approved' : 'denied', match ? req.user.id : null, match ? authTime : null, row.id, nowIso());
        if (!won.changes) return notFound(res);
        const outcome = match ? 'approved' : (yes ? 'wrong_number' : 'denied');
        await qr.audit(db, req.user.id, `qr_page_signin_${match ? 'approved' : 'denied'}`, { request_id: row.id, device: row.device_summary, outcome });
        if (yes && !match) return res.status(403).json({ state: 'denied', error: 'wrong_number' });
        res.json({ state: match ? 'approved' : 'denied' });
    });

    // ── Status (the sign-in page, its ov_qrp cookie) ───────────
    router.get('/status', async (req, res) => {
        const nonce = String((req.cookies && req.cookies[COOKIE]) || '');
        if (!HEX32.test(nonce)) return notFound(res);
        const row = await db.prepare('SELECT * FROM qr_page_requests WHERE browser_nonce_hash = ?').get(nonceHash(nonce));
        if (!row || row.status === 'used' || row.expires_at <= nowIso()) { clear(res); return notFound(res); }
        if (row.status === 'waiting') return res.json({ state: 'waiting' });
        if (row.status === 'denied') { clear(res); return res.json({ state: 'denied' }); }

        const result = await db.tx(async (t) => {
            const user = await qr.signableUser(t, row.user_id);
            const won = await t.prepare(`UPDATE qr_page_requests SET status = ? WHERE id = ? AND status = 'approved' AND expires_at > ?`)
                .run(user ? 'used' : 'denied', row.id, nowIso());
            if (!won.changes) return { lost: true };   // another tab of this browser finished it first
            if (!user) return { denied: true };
            const token = await qr.deviceSession(t, { user, authTime: row.approver_auth_time, device: row.device_summary, signToken, privateKey, config, now: now() });
            return { token, user };
        });
        clear(res);
        if (result.lost) return notFound(res);
        if (result.denied) return res.json({ state: 'denied' });
        setSessionCookies(res, result.token);
        await qr.audit(db, result.user.id, 'qr_page_signin_used', { request_id: row.id, device: row.device_summary, outcome: 'used' });
        await qr.noticeNewSignIn(notifications, result.user.id,
            `${row.device_summary} signed in with your phone. If this was not you, end it under Active Sessions.`,
            new URL('/my#security', base).toString());
        const u = result.user;
        res.json({ state: 'used', signed_in: true, token: result.token,
            user: { id: u.id, username: u.username, display_name: u.display_name || u.username, avatar_url: u.avatar_url || null } });
    });

    return { router, enabled: enabled(config) };
}

module.exports = { createQrPageSignin, enabled, threeChoices, COOKIE, COOKIE_PATH };
