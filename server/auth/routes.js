'use strict';

// ═══════════════════════════════════════════════════════════════
// openvibe.network — Auth API Routes
// Registration, login, profile management, password changes.
// ═══════════════════════════════════════════════════════════════

const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const subjects = require('../identity/subjects');
const usernames = require('../identity/usernames');
const usernameRoutes = require('../identity/username-routes');
const addressCheck = require('./address-check');
const { staffClaims } = require('./staff-claims');
const revocation = require('./revocation');
const providerPresets = require('./providers/presets');
const router = express.Router();
// Sign-in, refresh, password change, sessions and anonymous identities answer with tokens: none of
// these answers may be kept by a browser or proxy cache (a route may still set its own policy).
router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });


// ── Helpers ──────────────────────────────────────────────────

function getDb(req) { return req.app.locals.db; }
function getConfig(req) { return req.app.locals.config; }

const { hashResetToken, issueResetToken } = require('./reset-tokens');

async function findValidResetToken(db, token) {
    return await db.prepare(`
        SELECT prt.id, prt.token_hash, prt.user_id, prt.expires_at, u.username, u.display_name, u.email
        FROM password_reset_tokens prt
        JOIN users u ON u.id = prt.user_id
        WHERE prt.token_hash = ?
          AND prt.used_at IS NULL
          AND prt.expires_at > ov_now()
        LIMIT 1
    `).get(hashResetToken(token));
}

// Contract audience (CONTRACTS.md): every first-party service domain.
const DEFAULT_AUDIENCE = ['openvibe.live', 'openvibe.tools', 'openvibe.games', 'openvibe.media', 'openvibe.network'];

/**
 * A person's session token. auth_time (OIDC) is when they actually signed in: now for a sign-in, register or
 * password change; a renewal passes `renew` (the claims of the token it replaces) and keeps that token's
 * auth_time, or none when it had none. A QR-created session passes `authTime` so it inherits the source's
 * sign-in time (or null for none): it is not itself a fresh sign-in. The owner's
 * key/money checks need a real sign-in within 10 minutes (D11).
 */
function signToken(user, privateKey, config, { renew = null, authTime, stepUp = false } = {}) {
    const algorithm = privateKey.includes('BEGIN') ? 'RS256' : 'HS256';
    // Audience always includes the contract service domains, plus the issuer
    // host and any registry-configured service hosts (white-label installs).
    const audienceSet = new Set(DEFAULT_AUDIENCE);
    try {
        audienceSet.add(new URL(config.jwt.issuer).hostname);
    } catch { /* malformed issuer — defaults stand */ }
    const registry = config._registry || {};
    for (const key of ['OV_LIVE_URL', 'OV_TOOLS_URL', 'OV_GAMES_URL', 'OV_MEDIA_URL', 'OV_NETWORK_URL']) {
        const url = registry[key]?.value;
        if (!url) continue;
        try { audienceSet.add(new URL(url).hostname); } catch { /* ignore */ }
    }
    const audience = [...audienceSet];
    // jti names the session and survives sliding renewals: a QR sign-in is approved only by the
    // exact session that started it (req.tokenClaims.jti), never by another session of the person.
    // A renewal of a token without one (before jti, or an OAuth access token) is named by that token's
    // claims (session.js sessionJti), so a sign-out with the token it renewed ends it too.
    const renewsToken = renew && typeof renew === 'object' && (renew.jti || (Number.isFinite(renew.iat) && renew.sub !== undefined));
    const jti = renewsToken ? require('./session').sessionJti(renew) : crypto.randomBytes(16).toString('hex');
    // `authTime === null` is a deliberate "no auth_time" (a QR source that had none); otherwise an
    // explicit value wins, and the old renewal/new-sign-in rules stand.
    const signInTime = authTime === null
        ? undefined
        : (authTime !== undefined ? (Number.isFinite(Number(authTime)) ? Number(authTime) : undefined) : (renew ? (Number.isFinite(renew.auth_time) ? renew.auth_time : undefined) : Math.floor(Date.now() / 1000)));

    return jwt.sign(
        {
            sub: user.id,
            id: user.id,
            subject_id: user.subject_id || undefined,
            username: user.username.toLowerCase(),
            client_id: renew?.client_id,
            display_name: user.display_name || user.username,
            role: user.role,
            avatar_url: user.avatar_url,
            profile_color: user.profile_color,
            ...staffClaims(user),
            // Standing (12-11, server/identity/standing.js): 0 Limited … 4 Trusted; every site scales its limits by it
            // (openvibe-sdk/standing).
            stn: require('../identity/standing').levelForToken(user),
            // When the evidence for stn was read: a level kept for what cannot be read lasts a week from it, not from
            // each renewal (server/identity/standing.js).
            stn_at: require('../identity/standing').evidenceAtForToken(user),
            auth_time: signInTime,
            // Only a completed factor ceremony can assert step-up. Renewals retain the old time.
            mfa_time: stepUp ? signInTime : renew?.mfa_time,
            identity_version: user.identity_version,
        },
        privateKey,
        {
            algorithm,
            issuer: config.jwt.issuer,
            audience,
            expiresIn: config.jwt.accessTokenExpiry,
            jwtid: jti,
        }
    );
}

function sanitizeUser(user) {
    const { password_hash, token_valid_after, ...safe } = user;
    safe.is_owner = require('./owner-guard').isOwner(user);
    safe.username = String(user.username).toLowerCase();
    safe.display_name = user.display_name || user.username;
    return safe;
}

const { makeRequireAuth, GRACE_MS: SESSION_GRACE_MS } = require('./session');
// Sliding session guard: expired-but-renewable tokens are accepted and renewed (cookie + X-OV-Token).
const requireAuth = makeRequireAuth(async (req) => ({ db: await getDb(req), publicKey: req.app.locals.publicKey, config: getConfig(req) }), signToken);

router.use('/passkeys', require('./passkeys').router({ requireAuth, signToken, sanitizeUser }));
router.use('/mfa', require('./mfa').router({ requireAuth, signToken, sanitizeUser }));

// ── Register ─────────────────────────────────────────────────
router.use('/username', usernameRoutes.personal(requireAuth));
router.use('/names', require('../identity/name-deal').router(requireAuth));
router.post('/register', usernameRoutes.registerLimit, async (req, res) => {
    const db = await getDb(req);
    const config = getConfig(req);

    if (!await db.getSetting('registration_open')) {
        return res.status(403).json({ error: 'Registration is currently closed' });
    }

    const username = req.body.username;
    const password = String(req.body.password || '');
    const email = req.body.email ? String(req.body.email).trim() : undefined;

    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });
    const usernamePolicy = usernames.policy();
    const invalid = usernames.validation(username, usernamePolicy);
    if (invalid) return res.status(400).json({ error: invalid });
    if (typeof password !== 'string' || password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    // A name dealt to this visit is free for it; one held for somebody else is not (identity/name-deal.js).
    const nameDeal = require('../identity/name-deal');
    const visit = nameDeal.visitOf(req);
    if (await usernames.problemWith(db, username, null, usernamePolicy, { visit })) return res.status(409).json({ error: 'Username already taken' });

    let emailSuggestion;
    if (email) {
        const checked = await addressCheck.check(email);
        if (!checked.ok) return res.status(400).json({ error: checked.error, code: checked.code });
        emailSuggestion = checked.suggestion;
        const emailExists = await db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(email);
        if (emailExists) return res.status(409).json({ error: 'Email already in use' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    let user;
    try {
        user = await db.tx(async () => {
            // username_claim arbitrates against concurrent claims and holds inside this insert.
            await usernames.setReuse(db, usernamePolicy);
            const created = await db.prepare(`
                INSERT INTO users (username, email, password_hash, display_name, profile_color, subject_id, is_test)
                VALUES (?, ?, ?, ?, '#8b5cf6', ?, ?) RETURNING *
            `).get(usernames.canonical(username), email || null, passwordHash, username, subjects.newUserSubjectId(), subjects.isTestUsername(username) ? 1 : 0);
            await db.prepare('INSERT INTO user_preferences (user_id) VALUES (?) ON CONFLICT DO NOTHING').run(created.id);
            const dealing = await nameDeal.mode(db) !== 'off';
            // A name the form dealt to this visit and kept is one we made up: its one change stays open (made-up.js).
            const dealtHere = dealing && await nameDeal.heldFor(db, visit, username);
            if (dealing && !await nameDeal.take(db, visit, username, nameDeal.addressOf(req))) {
                throw Object.assign(new Error('Name held for another visit'), { code: '23505' });
            }
            if (dealtHere) await require('../identity/made-up').offer(db, created.id);
            return created;
        }, { retries: 1 }); // only the committed account can receive the welcome/verification notices
    } catch (e) {
        if (e.code === '23505') return res.status(409).json({ error: 'Registration details unavailable.' });
        throw e;
    }
    const token = signToken(user, req.app.locals.privateKey, config);

    console.log(`[Auth] New user registered: ${username} (id: ${user.id})`);

    // Confirm the address before it can receive opt-in mail (best-effort, rate-limited).
    if (user.email) { try { require('./email-verify').sendVerification(req, user).catch(() => {}); } catch { /* */ } }

    // Send welcome notification
    try {
        const notifService = req.app.locals.notificationService;
        if (notifService) {
            await notifService.create({
                user_id: user.id,
                type: 'WELCOME',
                title: 'Welcome to OpenVibe',
                message: `Hey ${user.display_name || user.username}! Your account is ready. Explore OpenVibe.Live, OpenVibe.Tools, OpenVibe.Games, and more.`,
                service: 'network',
                url: 'https://openvibe.network/my',
            });
        }
    } catch { /* non-critical */ }

    res.status(201).json({ token, user: sanitizeUser(user), ...(emailSuggestion ? { email_suggestion: emailSuggestion } : {}) });
});

// The same check before anything is saved, so the page can say so under the field at once (address-check.js). It
// answers for the address typed only: nothing about who holds it.
const emailCheckLimit = require('express-rate-limit')({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many checks. Try again in a minute.' } });
router.post('/email-check', emailCheckLimit, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const email = String(req.body?.email || '').trim();
    if (!email) return res.json({ ok: true });
    const checked = await addressCheck.check(email);
    res.json(checked.ok ? { ok: true, ...(checked.suggestion ? { suggestion: checked.suggestion } : {}) } : { ok: false, code: checked.code, error: checked.error });
});

// ── Login ────────────────────────────────────────────────────
router.post('/login', async (req, res) => {
    const db = await getDb(req);
    const config = getConfig(req);

    const { username, password } = req.body;
    if (!username || !password) return res.status(400).json({ error: 'Username and password required' });

    // Current names only. Reservations are routing metadata, never login aliases.
    const key = usernames.canonical(username) || (typeof username === 'string' &&
        /^[A-Za-z0-9_.-]{1,40}$/.test(username) && !/[^A-Za-z0-9_.-]/.test(username) ? username.toLowerCase() : null);
    // Legacy imported credentials can name an exact extant users row, never claim
    // this broader spelling in registration, mention resolution or new names.
    if (!key) return res.status(401).json({ error: 'Invalid username or password' });
    const user = await db.prepare('SELECT * FROM users WHERE lower(username) = ? AND deleted_at IS NULL').get(key);
    if (!user) return res.status(401).json({ error: 'Invalid username or password' });
    if (typeof password !== 'string' || !await bcrypt.compare(password, user.password_hash)) {
        return res.status(401).json({ error: 'Invalid username or password' });
    }
    if (user.is_banned) return res.status(403).json({ error: 'Account banned', ban_reason: user.ban_reason });
    // Existing merged aliases authenticate as their surviving account.
    const signedIn = await require('../identity/account-aliases').effectiveUser(db, user);
    if (signedIn.is_banned) return res.status(403).json({ error: 'Account banned', ban_reason: signedIn.ban_reason });
    if (signedIn.deleted_at) return res.status(401).json({ error: 'Account deleted' });

    try {
        if (await require('./mfa').challengeLogin(db, req, res, signedIn)) return;
    } catch { return res.status(503).json({ error: 'Authenticator service unavailable' }); }

    await db.prepare('UPDATE users SET last_seen = ov_now() WHERE id = ?').run(signedIn.id);
    const token = signToken(signedIn, req.app.locals.privateKey, config);

    console.log(`[Auth] Login: ${user.username}`);
    require('./session').setSessionCookies(res, token);
    res.json({ token, user: sanitizeUser(signedIn) });
});

// ── Forgot Password ─────────────────────────────────────────
async function uniqueResetHolder(db, email) {
    const holders = await db.prepare(`SELECT u.id, u.username, u.display_name,
        CASE WHEN LOWER(u.email) = LOWER(?) THEN u.email ELSE
            (SELECT ae.email FROM account_emails ae WHERE ae.user_id = u.id AND LOWER(ae.email) = LOWER(?)
                AND ae.verified = 1 ORDER BY ae.id LIMIT 1) END AS matched_email
        FROM users u WHERE u.deleted_at IS NULL AND (LOWER(u.email) = LOWER(?) OR EXISTS (
            SELECT 1 FROM account_emails ae WHERE ae.user_id = u.id AND LOWER(ae.email) = LOWER(?) AND ae.verified = 1))
        ORDER BY u.id LIMIT 2`).all(email, email, email, email);
    return holders.length === 1 ? holders[0] : null;
}

router.post('/forgot-password', async (req, res) => {
    const db = await getDb(req);
    const emailService = req.app.locals.emailService;
    const genericResponse = {
        ok: true,
        message: 'If that email exists, a reset link has been sent.',
    };

    const email = String(req.body?.email || '').trim();
    if (!email) {
        return res.status(400).json({ error: 'Email required' });
    }

    // A historically shared verified address must not choose an arbitrary account for a reset.
    const user = await uniqueResetHolder(db, email);

    if (!user || !user.matched_email || !emailService?.isEnabled) {
        return res.json(genericResponse);
    }

    // Shared with the owner-initiated admin flow so both mint tokens identically.
    const { resetUrl, expiresMinutes } = await issueResetToken(db, req, user.id);
    await emailService.sendPasswordResetEmail({
        to: user.matched_email,
        username: user.display_name || user.username,
        resetUrl,
        expiresMinutes,
    });

    res.json(genericResponse);
});

// ── Validate Reset Token ────────────────────────────────────
router.get('/reset-password/validate', async (req, res) => {
    const db = await getDb(req);
    const token = String(req.query.token || '').trim();
    if (!token) return res.status(400).json({ error: 'Reset token required' });

    const reset = await findValidResetToken(db, token);
    if (!reset) return res.status(400).json({ valid: false, error: 'Invalid or expired reset link' });

    res.json({
        valid: true,
        username: reset.username,
        expires_at: reset.expires_at,
    });
});

// ── Complete Password Reset ────────────────────────────────
router.post('/reset-password', async (req, res) => {
    const db = await getDb(req);
    const notifService = req.app.locals.notificationService;
    const token = String(req.body?.token || '').trim();
    const newPassword = String(req.body?.new_password || '');

    if (!token || !newPassword) return res.status(400).json({ error: 'Reset token and new password required' });
    if (newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });

    const reset = await findValidResetToken(db, token);
    if (!reset) return res.status(400).json({ error: 'Invalid or expired reset link' });

    const hash = bcrypt.hashSync(newPassword, 10);
    // Claim the token first: of two concurrent uses of one reset link exactly one succeeds (decision 1).
    const won = await db.tx(async (t) => {
        const n = (await t.prepare('UPDATE password_reset_tokens SET used_at = ov_now() WHERE token_hash = ? AND used_at IS NULL').run(reset.token_hash)).changes;
        if (!n) return false;
        await t.prepare('UPDATE users SET password_hash = ?, updated_at = ov_now() WHERE id = ?').run(hash, reset.user_id);
        // Every token and session from before the reset ends, on every site (network.user.token_valid_after).
        await revocation.revokeTokens(t, reset.user_id, { reason: 'password_reset', ctx: req.ov });
        await t.prepare('UPDATE password_reset_tokens SET used_at = ov_now() WHERE user_id = ? AND used_at IS NULL').run(reset.user_id);
        return true;
    });
    if (!won) return res.status(400).json({ error: 'Invalid or expired reset link' });
    revocation.kick(db);

    if (notifService) {
        await notifService.create({
            user_id: reset.user_id,
            type: 'PASSWORD_CHANGED',
            title: 'Password Reset Complete',
            message: 'Your password was reset successfully. If this was not you, contact support immediately.',
            priority: 'critical',
            category: 'system',
            service: 'network',
            url: 'https://openvibe.network/security',
        });
    }

    res.json({ ok: true, message: 'Password reset complete. You can sign in with your new password now.' });
});

// ── Refresh Token (first-party sliding window) ──────────────
// Accepts a still-valid JWT and issues a fresh one with a new 24h expiry.
// This allows first-party OpenVibe apps to silently renew sessions without
// requiring a full OAuth2 refresh_token flow.
// Also accepts tokens expired within the last 7 days (grace period), so
// users who return after a day away can still get a fresh token.
router.post('/refresh', async (req, res) => {
    const config = getConfig(req);
    const publicKey = req.app.locals.publicKey;
    const algorithm = publicKey.includes('BEGIN') ? 'RS256' : 'HS256';

    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : req.cookies?.ov_token;
    if (!token) return res.status(401).json({ error: 'No token provided' });

    let decoded;
    try {
        // First try strict verification
        decoded = jwt.verify(token, publicKey, { algorithms: [algorithm], issuer: config.jwt.issuer });
    } catch (err) {
        // Accept recently expired tokens (up to 7 days grace period)
        if (err.name === 'TokenExpiredError') {
            try {
                decoded = jwt.verify(token, publicKey, {
                    algorithms: [algorithm],
                    issuer: config.jwt.issuer,
                    ignoreExpiration: true,
                });
                const expiredAt = decoded.exp * 1000;
                const gracePeriod = SESSION_GRACE_MS; // same 60-day window the sliding guard uses
                if (Date.now() - expiredAt > gracePeriod) {
                    return res.status(401).json({ error: 'Token expired beyond grace period' });
                }
            } catch {
                return res.status(401).json({ error: 'Invalid token' });
            }
        } else {
            return res.status(401).json({ error: 'Invalid token' });
        }
    }

    // A FedCM assertion or a service/app token is not a session to refresh.
    if (!require('./session').isUserSessionClaims(decoded)) return res.status(401).json({ error: 'Invalid token' });

    // Verify user still exists and is valid
    const db = await getDb(req);
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(decoded.sub || decoded.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    if (user.is_banned) return res.status(403).json({ error: 'Account banned' });

    // Check token_valid_after (password change invalidation)
    if (user.token_valid_after) {
        const tokenIat = decoded.iat * 1000;
        const validAfter = new Date(user.token_valid_after + (user.token_valid_after.includes('Z') ? '' : 'Z')).getTime();
        if (tokenIat < validAfter) return res.status(401).json({ error: 'Token revoked' });
    }

    // Issue fresh token (a renewal: the sign-in time stays), carrying the standing read now; the account is checked
    // again after that look waited (a ban or a sign-out everywhere meanwhile gets no fresh token)
    const again = await require('./session').readyToRenew(db, user, decoded);
    if (again.error) return res.status(again.status).json({ error: again.error });
    const newToken = signToken(again.user, req.app.locals.privateKey, config, { renew: decoded });

    // Update session cookies — host-only on openvibe.network (NO Domain attribute)
    require('./session').setSessionCookies(res, newToken);

    res.json({
        token: newToken,
        user: sanitizeUser(again.user),
        expires_in: 86400,
    });
});

// ── Get Current User ─────────────────────────────────────────
router.get('/me', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const prefs = await db.prepare('SELECT * FROM user_preferences WHERE user_id = ?').get(req.user.id);
    await subjects.ensureUserSubject(db, req.user);
    // A visit of an account still named after its sign-in provider: the one change offer and its bell notice.
    try { await require('../identity/made-up').offerProviderNamed(db, req.user); } catch (e) { console.warn('[Username] made-up offer failed:', e.code || e.name); }
    // The shared menu reads feed_previews here: on | wifi | off, default on (server/preferences/feed-previews.js).
    const feedPreviews = await require('../preferences/feed-previews').read(db, req.user.id);
    // ai_activity_rev: each switch's revision, which /my sends back with a save so an older save is never stored last.
    const aiActivity = await require('../preferences/ai-activity').readState(db, req.user.id);
    res.json({
        user: { ...sanitizeUser(req.user), level: await require('../levels/store').total(db, req.user.id) },
        preferences: { ...(prefs || { theme_id: 'vibe' }), feed_previews: feedPreviews, ai_activity: aiActivity.choices, ai_activity_rev: aiActivity.revs },
        features: { qr_signin: require('./qr-signin').enabled(getConfig(req)) },
    });
});

// ── Saved-account avatar read (the sign-in chooser) ──────────
// The chooser refreshes each saved account's photo with that account's own
// token. This read must NOT renew: behind requireAuth a due token would be
// re-minted, set as the session cookie and handed back -- opening the chooser
// would quietly sign a remembered account in before anyone selects it. So
// the Bearer token is verified on its own (verifySession decides validity,
// expiry-within-grace included) and nothing is minted, set or rotated.
router.get('/saved-avatar', async (req, res) => {
    const { verifySession } = require('./session');
    const h = req.headers?.authorization;
    const token = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    const out = await verifySession(token, { db: await getDb(req), publicKey: req.app.locals.publicKey, config: getConfig(req) });
    if (out.error) return res.status(out.status).json(out.status === 403 ? { error: out.error, ban_reason: out.ban_reason } : { error: out.error });
    res.set('Cache-Control', 'private, no-store').json({ user: { id: out.user.id, avatar_url: out.user.avatar_url || null } });
});

// ── Set the account-level Feed preview choice ────────────────
// PUT /api/auth/me/preferences { feed_previews: 'on' | 'wifi' | 'off' } — what the shared menu reads from GET /me.
// The value travels with the account (site_prefs), never in a cookie, and an old tab's unknown value is refused.
router.put('/me/preferences', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const feed = body.feed_previews;
    const aiPatch = body.ai_activity;
    const hasFeed = feed !== undefined;
    const hasAi = aiPatch !== undefined;
    if (!hasFeed && !hasAi) return res.status(400).json({ error: 'feed_previews or ai_activity is required', code: 'preferences.invalid' });
    if (hasFeed && !require('../preferences/feed-previews').VALUES.includes(String(feed))) {
        return res.status(400).json({ error: 'feed_previews must be on, wifi or off', code: 'preferences.feed_previews' });
    }
    const aiActivity = require('../preferences/ai-activity');
    let normalizedAi = null, ifRev = null;
    if (hasAi) {
        try { normalizedAi = aiActivity.normalizePatch(aiPatch); ifRev = aiActivity.normalizeIfRev(body.ai_activity_if_rev, normalizedAi); }
        catch (err) { return res.status(err.status || 400).json({ error: err.message, code: 'preferences.ai_activity' }); }
    } else if (body.ai_activity_if_rev !== undefined) {
        return res.status(400).json({ error: 'ai_activity_if_rev needs ai_activity', code: 'preferences.ai_activity' });
    }
    const userId = req.user.sub || req.user.id;
    // expect_user_id: the account the page verified as its own (the /my header). A session that is someone else's (a
    // token another tab or a late answer put in place while the account entry still names the page's account) is
    // refused before anything is written, so one person's click never sets another person's choices.
    if (body.expect_user_id !== undefined) {
        if (typeof body.expect_user_id !== 'string' && !Number.isSafeInteger(body.expect_user_id)) {
            return res.status(400).json({ error: 'expect_user_id must be an account id', code: 'preferences.invalid' });
        }
        if (String(body.expect_user_id) !== String(req.user.id)) {
            return res.status(409).set('Cache-Control', 'private, no-store').json({ error: 'This page belongs to another account. Reload it.', code: 'preferences.account_mismatch' });
        }
    }
    const out = { ok: true };
    // The AI activity choices first: a write refused as older than the stored one changes nothing, the feed choice
    // beside it included. ai_activity_if_rev is optional, so a page loaded before this release still saves,
    // except a turn-on of a switch the account holds off (it needs the revision; server/preferences/ai-activity.js).
    if (hasAi) {
        // owner: the page named this account (checked above). A write without it turns on only a switch already on.
        const saved = await aiActivity.writeChecked(db, userId, normalizedAi, ifRev, { owner: body.expect_user_id !== undefined });
        if (saved.stale) {
            // needsRevision: a turn-on without the switch's revision (a page from before revisions) over a stored off.
            const error = saved.needsRevision ? 'This page is out of date. Reload it to turn this choice on.' : 'This choice was changed since this page loaded it.';
            return res.status(409).set('Cache-Control', 'private, no-store').json({ error, code: 'preferences.ai_activity_stale', ai_activity: saved.choices, ai_activity_rev: saved.revs });
        }
        out.ai_activity = saved.choices;
        out.ai_activity_rev = saved.revs;
    }
    if (hasFeed) out.feed_previews = await require('../preferences/feed-previews').write(db, userId, feed);
    res.set('Cache-Control', 'private, no-store').json(out);
});

// What you may pin as your featured video (plan 196): your own public videos and clips, and your pin now.
router.get('/profile/featured', requireAuth, async (req, res) => {
    const featured = require('../profile/featured');
    res.set('Cache-Control', 'private, no-store');
    if (!featured.readBase(getConfig(req))) return res.json({ on: false, current: null, choices: [] });
    const db = await getDb(req);
    const row = await db.prepare('SELECT public_page_featured FROM users WHERE id = ?').get(req.user.id);
    res.json({ on: true, current: (row && row.public_page_featured) || null, choices: await featured.choices(db, req.user.subject_id) });
});

// ── Update Profile ───────────────────────────────────────────
// expect_user_id: the account the /my page verified as its own (its header). Edit Profile carries "Show me in Who's
// online": a save from A's page that leaves with B's session (another tab switched accounts) is refused before anything
// is written, so A's choice never names B to every visitor.
function profileOwner(req, res, next) {
    const expected = req.body?.expect_user_id;
    if (expected === undefined) return next();
    if (typeof expected !== 'string' && !Number.isSafeInteger(expected)) return res.status(400).json({ error: 'expect_user_id must be an account id' });
    if (String(expected) !== String(req.user.id)) {
        return res.status(409).set('Cache-Control', 'private, no-store').json({ error: 'This page belongs to another account. Reload it.', code: 'profile.account_mismatch' });
    }
    next();
}
router.put('/profile', requireAuth, profileOwner, (req, res, next) => req.body?.display_name === undefined
    ? next() : usernameRoutes.guard(req, res, next), async (req, res) => {
    const db = await getDb(req);
    const { display_name, bio, avatar_url, email, profile_color, profile_public, online_listed, public_page_bio, public_page_links, public_page_places, public_page_featured } = req.body;
    const updates = [];
    const params = [];

    if (display_name !== undefined && (!usernames.canonical(display_name) ||
        usernames.canonical(display_name) !== req.user.username.toLowerCase())) {
        return res.status(400).json({ error: 'Only capitalization can be adjusted here.' });
    }
    if (bio !== undefined) { updates.push('bio = ?'); params.push(bio.slice(0, 500)); }
    if (avatar_url !== undefined) {
        // Same rule as PUT /api/profile/avatar: only pictures on openvibe.media (or a paste, resolved to its screenshot).
        const n = require('../profile/avatar').normalizeAvatar(avatar_url);
        if (n.error || n.ingest) return res.status(400).json({ error: n.error || 'Set your picture from the Avatar card (PUT /api/profile/avatar): links are imported to openvibe.media first' });
        updates.push('avatar_url = ?'); params.push(n.url);
    }
    let emailChanged = false;
    let emailSuggestion;
    let emailRemoved = null;
    if (email !== undefined) {
        const next = (email || '').trim() || null;
        emailChanged = (next || '').toLowerCase() !== String(req.user.email || '').toLowerCase();
        // The address kept as it is is not asked about again: only a new one is checked.
        const checked = next && emailChanged ? await addressCheck.check(next) : { ok: true };
        if (!checked.ok) return res.status(400).json({ error: checked.error, code: checked.code });
        emailSuggestion = checked.suggestion;
        if (!next && emailChanged) {
            // An empty field takes the address out (email is optional). One that is confirmed and still gets mail is how
            // the account gets back in: taking it out needs a fresh sign-in, as on the Email addresses card. A dead or
            // unconfirmed one goes at once.
            const was = await db.prepare('SELECT email_verified, email_bounced_at FROM users WHERE id = ?').get(req.user.id);
            emailRemoved = { working: !!(was && Number(was.email_verified) && !was.email_bounced_at), address: req.user.email };
            if (emailRemoved.working && !require('../identity/reauth').isFreshSignIn(req.tokenClaims)) {
                return res.status(401).json({ error: 'auth.sign_in_again', code: 'auth.sign_in_again', detail: 'Sign in again to take out an address that works.',
                    reauth_url: '/login?reauth=1&return=%2Fmy%23emails' });
            }
        }
        updates.push('email = ?'); params.push(next);
    }
    if (profile_color !== undefined) { updates.push('profile_color = ?'); params.push(profile_color); }
    // openvibe.network/@you (server/profile/public.js): shown to everyone, or only your name and picture.
    if (profile_public !== undefined) { updates.push('profile_public = ?'); params.push(profile_public ? 1 : 0); }
    // The footer's "who is online" list (server/frame/service.js) names a person to every visitor only after this
    // opt-in (off by default); only true turns it on.
    if (online_listed !== undefined) {
        if (typeof online_listed !== 'boolean') return res.status(400).json({ error: 'online_listed must be true or false' });
        updates.push('online_listed = ?'); params.push(online_listed ? 1 : 0);
    }
    if (public_page_bio !== undefined) {
        const text = String(public_page_bio || '').trim();
        if (text.length > 280) return res.status(400).json({ error: 'Your public page bio can be up to 280 characters' });
        updates.push('public_page_bio = ?'); params.push(text);
    }
    if (public_page_links !== undefined) {
        if (!Array.isArray(public_page_links) || public_page_links.length > 8) return res.status(400).json({ error: 'Add up to 8 links' });
        const links = [];
        for (const entry of public_page_links) {
            const label = String(entry?.label || '').trim();
            const url = String(entry?.url || '').trim();
            let parsed;
            try { parsed = new URL(url); } catch { return res.status(400).json({ error: 'Each link needs a valid HTTPS address' }); }
            if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !label || label.length > 40 || url.length > 2048) return res.status(400).json({ error: 'Each link needs a label and a valid HTTPS address' });
            links.push({ label, url: parsed.href });
        }
        updates.push('public_page_links = ?'); params.push(JSON.stringify(links));
    }
    if (public_page_places !== undefined) {
        if (!public_page_places || typeof public_page_places !== 'object' || Array.isArray(public_page_places)) return res.status(400).json({ error: 'Choose which public places to show' });
        const places = Object.fromEntries(['live', 'media', 'space', 'community'].map((key) => [key, public_page_places[key] !== false]));
        updates.push('public_page_places = ?'); params.push(JSON.stringify(places));
    }
    // The featured video (plan 196, profile/featured.js): '' or null unpins; anything else must be one of your own
    // public videos or clips, and only while the operator has the MediaHub read on.
    if (public_page_featured !== undefined) {
        if (public_page_featured === null || public_page_featured === '') { updates.push('public_page_featured = NULL'); }
        else {
            const featured = require('../profile/featured');
            if (!featured.readBase(getConfig(req))) return res.status(400).json({ error: 'Featured videos are not on yet' });
            const url = featured.cleanUrl(public_page_featured);
            if (!url || !await featured.owns(db, req.user.subject_id, url)) return res.status(400).json({ error: 'Choose one of your own public videos or clips' });
            updates.push('public_page_featured = ?'); params.push(url);
        }
    }

    if (updates.length === 0 && display_name === undefined) return res.status(400).json({ error: 'No fields to update' });

    const publicPageTouched = public_page_bio !== undefined || public_page_links !== undefined || public_page_places !== undefined || public_page_featured !== undefined || profile_public !== undefined;
    const beforePage = publicPageTouched ? await db.prepare('SELECT username, profile_public, public_page_bio, public_page_links, public_page_places, public_page_featured FROM users WHERE id = ?').get(req.user.id) : null;

    updates.push('updated_at = ov_now()');
    params.push(req.user.id);
    try {
        await db.tx(async () => {
            if (display_name !== undefined) {
                await subjects.ensureUserSubject(db, req.user);
                // Legacy clients cannot request a real rename. Preserve one atomic profile write.
                await usernames.change(db, req.user.id, {
                    actorId: req.user.id, claims: req.tokenClaims, mode: 'legacy',
                    body: { subject_id: req.user.subject_id, username: display_name, identity_version: req.user.identity_version,
                        idempotency_key: req.body.idempotency_key || crypto.randomUUID() },
                });
            }
            if (updates.length > 1) await db.prepare(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`).run(...params);
        });
    } catch (e) {
        if (e instanceof usernames.UsernameError) return usernames.handleError(e, res);
        if (e.code === '23505' || /UNIQUE/.test(e.message)) return res.status(409).json({ error: 'That email address is already used by another account' });
        throw e;
    }
    // The footer list read before this write is not used again (it may still name someone who just opted out).
    if (online_listed !== undefined) require('../frame/seen').choicesChanged();
    // A new address is unverified until confirmed; kick off the confirmation email.
    if (emailChanged) { try { await require('./email-verify').onEmailChanged(req, req.user.id); } catch { /* */ } }
    if (emailRemoved) {
        try { await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'email_address_removed', JSON.stringify({ email: emailRemoved.address, from: 'profile' })); } catch { /* */ }
        // The address that worked hears that it is no longer on the account; a dead one is not tried again.
        if (emailRemoved.working) {
            try { await req.app.locals.emailService?.sendAccountSecurityNotice?.({ to: emailRemoved.address, username: req.user.display_name || req.user.username, message: 'This address was taken out of your OpenVibe account.' }); } catch { /* best effort */ }
        }
    }

    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (beforePage && publicPageTouched) {
        const json = (value) => { try { return typeof value === 'string' ? JSON.parse(value) : value; } catch { return null; } };
        const changed = String(beforePage.public_page_bio || '') !== String(user.public_page_bio || '')
            || JSON.stringify(json(beforePage.public_page_links) || []) !== JSON.stringify(json(user.public_page_links) || [])
            || JSON.stringify(json(beforePage.public_page_places) || {}) !== JSON.stringify(json(user.public_page_places) || {})
            || String(beforePage.public_page_featured || '') !== String(user.public_page_featured || '')
            || Number(beforePage.profile_public) !== Number(user.profile_public);
        let links = json(user.public_page_links);
        if (!Array.isArray(links)) links = [];
        const indexable = Number(user.profile_public) && (!!String(user.public_page_bio || '').trim() || links.length > 0);
        if (changed && indexable) {
            req.app.locals.publicPageIndexNow?.pingSoon(`https://openvibe.network/@${encodeURIComponent(user.username)}`);
        }
    }
    res.json({ user: sanitizeUser(user), ...(emailSuggestion ? { email_suggestion: emailSuggestion } : {}) });
});

// ── Change Password ──────────────────────────────────────────
router.post('/change-password', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const config = getConfig(req);
    const { current_password, new_password } = req.body;

    if (!current_password || !new_password) return res.status(400).json({ error: 'Both passwords required' });
    if (new_password.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters' });
    if (!bcrypt.compareSync(current_password, req.user.password_hash)) {
        return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const hash = bcrypt.hashSync(new_password, 10);
    await db.tx(async () => {
        await db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, req.user.id);
        // Every other token and session ends, on every site; this one gets a fresh token below.
        await revocation.revokeTokens(db, req.user.id, { reason: 'password_changed', ctx: req.ov });
        await db.prepare('UPDATE password_reset_tokens SET used_at = ov_now() WHERE user_id = ? AND used_at IS NULL').run(req.user.id);
    });
    revocation.kick(db);

    // Issue fresh token
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    const token = signToken(user, req.app.locals.privateKey, config);

    // Notify about password change
    const notifService = req.app.locals.notificationService;
    if (notifService) {
        await notifService.create({
            user_id: user.id,
            type: 'PASSWORD_CHANGED',
            title: 'Password Changed',
            message: 'Your password was changed. If this wasn\'t you, contact support immediately.',
            priority: 'critical',
            category: 'system',
            service: 'network',
        });
    }

    res.json({ token, message: 'Password changed. All other sessions have been invalidated.' });
});

// ═══════════════════════════════════════════════════════════════
// Anonymous User Management
// ═══════════════════════════════════════════════════════════════

function getRequestIp(req) {
    const raw = req?.headers?.['cf-connecting-ip']
        || req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim()
        || req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'unknown';
    return raw.replace(/^::ffff:/, '');
}

/** Format an anon_users row into the API response shape */
function formatAnonUser(anon) {
    const preferences = JSON.parse(anon.preferences || '{}');
    delete preferences.display_name;
    return {
        id: `anon_${anon.id}`,
        is_anon: true,
        anon_number: anon.anon_number,
        display_name: `anon${anon.anon_number}`,
        username: `anon${anon.anon_number}`,
        preferences,
        total_messages: anon.total_messages || 0,
        total_commands: anon.total_commands || 0,
        first_seen: anon.first_seen,
        last_seen: anon.last_seen,
    };
}

/** Log an IP association for an anon user (upsert) */
async function logAnonIp(db, anonId, ip) {
    if (!ip || ip === 'unknown') return;
    try {
        const existing = await db.prepare('SELECT id FROM anon_ip_log WHERE anon_id = ? AND ip = ?').get(anonId, ip);
        if (existing) {
            await db.prepare('UPDATE anon_ip_log SET last_seen = ov_now() WHERE id = ?').run(existing.id);
        } else {
            await db.prepare('INSERT INTO anon_ip_log (anon_id, ip) VALUES (?, ?)').run(anonId, ip);
        }
    } catch { /* non-critical */ }
}

// ── Sign out on every device ─────────────────────────────────
// POST /api/auth/sign-out-everywhere: every token and session this person holds ends, here and (via
// network.user.token_valid_after) on every OpenVibe site; open chat and game sockets close. The page
// then runs the sign-out fanout so this browser's site sessions are cleared too.
router.post('/sign-out-everywhere', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const { validAfter } = await revocation.revokeTokens(db, req.user.id, { reason: 'signed_out_everywhere', ctx: req.ov });
    revocation.kick(db);
    try { await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)').run(req.user.id, 'sign_out_everywhere', JSON.stringify({ valid_after: validAfter })); } catch { /* audit is best effort */ }
    require('./session').clearSessionCookies(res);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, valid_after: validAfter });
});

// Server-side sign-out: the page-side storage is cleared by the caller; this drops the cookies
// only the server can (ov_sso is httpOnly) and ends the sessions it is handed, so a copy of the token
// left in this browser can no longer be renewed or confirmed to an app (/oauth/confirm). Those are the
// Bearer, the page's own `tokens` (the ones it is about to forget) and the two session cookies, the
// latter only from a same-origin JSON request (sso-check.js sameOriginWrite, as POST /sso/sync) or one the
// browser marks Sec-Fetch-Site: same-origin (the Frame's body-less Sign out): the
// SameSite=None ov_sso rides along with a request from a sibling site, an older browser without
// Sec-Fetch-Site or an extension page, and none of those may end this browser's session. Such a request
// only drops the cookies, as before. `keep_session: true` only drops the cookies (the chooser's "cookies
// could not follow" path: the sessions stay saved accounts).
// Idempotent, no auth required. 503 when the sessions could not be ended: not signed out yet. The page
// cookie still goes, but ov_sso stays, marked stale so it signs no one in (session.js markSsoStale), for
// the retry to end: cleared here, the retry would carry nothing and be answered "signed out".
router.post('/logout', async (req, res) => {
    const session = require('./session');
    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    if (body.keep_session === true) {
        session.clearSessionCookies(res);
        return res.json({ ok: true });
    }
    const tokens = [];
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) tokens.push(h.slice(7));
    if (Array.isArray(body.tokens)) tokens.push(...body.tokens.slice(0, 20));
    // The Frame's own Sign out on a Network page (openvibe-shared navbar.js signOutOnNetwork, account-switcher.js
    // serverLogout) posts with no body and clears storage and the page cookie before the fanout, whose request then
    // carries nothing: Sec-Fetch-Site: same-origin, which only the browser sets, names that page as well.
    const ownPage = require('./sso-check').sameOriginWrite(req) || req.get('sec-fetch-site') === 'same-origin';
    if (ownPage) tokens.push(req.cookies?.ov_token, req.cookies?.ov_sso);
    try {
        await session.endSessions(await getDb(req), tokens.filter(t => typeof t === 'string' && t && t.length <= 8192), { publicKey: req.app.locals.publicKey, config: getConfig(req) });
    } catch {
        res.clearCookie('ov_token', { path: '/', sameSite: 'Lax', secure: true });
        if (req.cookies?.ov_sso) session.markSsoStale(res);
        return res.status(503).json({ ok: false, error: 'Sign-out could not be finished. Try again.' });
    }
    session.clearSessionCookies(res);
    res.json({ ok: true });
});

// ── Create Anonymous Session ─────────────────────────────────
// POST /api/auth/anon-session
// Creates a guest: a new anonymous identity with the next number, and the token that is its only proof.
//
// A guest is the token they hold, never their IP or a fingerprint (2026-11-20). This used to hand an existing guest to
// anyone who sent the same client-chosen fingerprint, or who came from the same IP with no fingerprint, and rotate that
// guest's token: two people behind one carrier or campus IP took each other's guest identity in turn, each signing the
// other out. The account switcher keeps its token and checks it (GET /api/auth/anon/:token) before asking for a new
// one, so a returning guest keeps theirs; a lost token is a new guest. The fingerprint is still stored, as a hint only.
// New guests are limited per address (an hour's window), whatever /api/auth's limit on failures allows.
const anonCreateLimit = require('express-rate-limit')({ windowMs: 60 * 60_000, max: 60, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many new guests from this address: try again later', code: 'auth.guest_rate_limited' } });
router.post('/anon-session', anonCreateLimit, async (req, res) => {
    const db = await getDb(req);
    const ip = getRequestIp(req);

    try {
        const sessionToken = uuidv4();
        const fingerprint = typeof req.body.fingerprint === 'string' ? req.body.fingerprint.slice(0, 200) : null;

        // Generate next anon number
        const maxNum = (await db.prepare('SELECT MAX(anon_number) as max FROM anon_users').get()).max || 0;
        const anonNumber = maxNum + 1;

        const result = await db.prepare(
            'INSERT INTO anon_users (anon_number, fingerprint, session_token, ip, subject_id) VALUES (?, ?, ?, ?, ?) RETURNING id'
        ).run(anonNumber, fingerprint, sessionToken, ip, subjects.newGuestSubjectId());

        await logAnonIp(db, result.lastInsertRowid, ip);

        console.log(`[Auth] New anonymous user: #${anonNumber} (IP: ${ip})`);
        res.json({
            token: sessionToken,
            user: formatAnonUser({
                id: result.lastInsertRowid,
                anon_number: anonNumber,
                preferences: '{}',
                total_messages: 0,
                total_commands: 0,
                first_seen: new Date().toISOString(),
                last_seen: new Date().toISOString(),
            }),
        });
    } catch (err) {
        console.error('[Auth] Anon session error:', err);
        res.status(500).json({ error: 'Failed to create anonymous session' });
    }
});

// ── Get Anonymous User Info ──────────────────────────────────
// GET /api/auth/anon/:token
router.get('/anon/:token', async (req, res) => {
    const db = await getDb(req);
    const anon = await db.prepare('SELECT * FROM anon_users WHERE session_token = ?').get(req.params.token);
    if (!anon) return res.status(404).json({ error: 'Anonymous session not found' });

    await db.prepare('UPDATE anon_users SET last_seen = ov_now() WHERE id = ?').run(anon.id);
    const ip = getRequestIp(req);
    await logAnonIp(db, anon.id, ip);

    res.json({ user: formatAnonUser(anon) });
});

// ── Update Anonymous User Preferences ────────────────────────
// PUT /api/auth/anon/:token/preferences
router.put('/anon/:token/preferences', async (req, res) => {
    const db = await getDb(req);
    const anon = await db.prepare('SELECT * FROM anon_users WHERE session_token = ?').get(req.params.token);
    if (!anon) return res.status(404).json({ error: 'Anonymous session not found' });

    const current = JSON.parse(anon.preferences || '{}');
    const updated = { ...current, ...req.body };
    // Only allow safe preference keys
    const allowed = ['theme_id', 'language', 'notifications_enabled'];
    const safe = {};
    for (const key of allowed) {
        if (updated[key] !== undefined) safe[key] = updated[key];
    }

    await db.prepare('UPDATE anon_users SET preferences = ? WHERE id = ?').run(JSON.stringify(safe), anon.id);

    res.json({ ok: true, preferences: safe });
});

// ── Link Anonymous to Registered Account ─────────────────────
// POST /api/auth/anon/:token/link
// Merges anon stats into the authenticated user's account.
//
// A guest joins one account, once (2026-12-23). The guest row is claimed for this account inside the merge's
// transaction, so two accounts holding the same guest token (a shared computer, two tabs at once) cannot both take the
// guest's number and preferences: the first wins, the same account again is answered as done without merging twice,
// and any other account is refused. A guest linked by the previous release carries no linked_user_id; the account that
// already holds its number counts as the one it joined. Only a live account holds a guest: once the account it joined
// is deleted (a tombstone keeps its number) or folded into another, the guest can join again. The caller's account is
// read again under a lock inside the transaction, so an account erased while this waited takes nothing.
const GUEST_HOLDER = 'deleted_at IS NULL AND merged_into IS NULL AND COALESCE(is_anon, 0) = 0';
router.post('/anon/:token/link', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const anon = await db.prepare('SELECT * FROM anon_users WHERE session_token = ?').get(req.params.token);
    if (!anon) return res.status(404).json({ error: 'Anonymous session not found' });

    const userSubject = await subjects.ensureUserSubject(db, req.user);
    const joined = await db.tx(async () => {
        // Users before anon_users, the order the account erasure locks them in.
        const me = await db.prepare(`SELECT id FROM users WHERE id = ? AND ${GUEST_HOLDER} AND COALESCE(is_banned, 0) = 0 FOR SHARE`).get(req.user.id);
        if (!me) return 'account_gone';
        const row = await db.prepare('SELECT id, anon_number, linked_user_id FROM anon_users WHERE id = ? FOR UPDATE').get(anon.id);
        if (!row) return 'guest_gone';
        const linked = row.linked_user_id == null ? null
            : await db.prepare(`SELECT id FROM users WHERE id = ? AND ${GUEST_HOLDER}`).get(row.linked_user_id);
        if (linked) return Number(linked.id) === Number(req.user.id) ? 'already' : 'other';
        const carrier = await db.prepare(`SELECT 1 AS held FROM users WHERE anon_number = ? AND id <> ? AND ${GUEST_HOLDER} LIMIT 1`).get(row.anon_number, req.user.id);
        if (carrier) return 'other';
        const claimed = await db.prepare(`UPDATE anon_users SET linked_user_id = ?, linked_at = ov_now()
            WHERE id = ? AND ${row.linked_user_id == null ? 'linked_user_id IS NULL' : 'linked_user_id = ?'}`)
            .run(req.user.id, row.id, ...(row.linked_user_id == null ? [] : [row.linked_user_id]));
        if (!claimed.changes) return 'other';
        // Store anon number on the user for reference
        await db.prepare('UPDATE users SET anon_number = ? WHERE id = ? AND anon_number IS NULL')
            .run(row.anon_number, req.user.id);
        // The guest's user modules (portable preferences) move to the account; where the account already
        // has a record in a namespace, the account's is kept (server/identity/modules.js onGuestLinked).
        if (anon.subject_id && userSubject) await require('../identity/modules').onGuestLinked(db, { from: anon.subject_id, into: userSubject });
        return 'linked';
    });
    if (joined === 'account_gone') return res.status(401).json({ error: 'Account not available' });
    if (joined === 'guest_gone') return res.status(404).json({ error: 'Anonymous session not found' });
    if (joined === 'other') {
        return res.status(409).json({ error: 'This guest is already part of another account.', code: 'auth.guest_already_linked' });
    }

    if (joined === 'linked') console.log(`[Auth] Linked anon #${anon.anon_number} to user ${req.user.username}`);
    res.json({ ok: true, anon_number: anon.anon_number, ...(joined === 'already' ? { already_linked: true } : {}) });
});

// ── List All Anon Identities for Current IP ──────────────────
// GET /api/auth/anon-identities
// The caller's own guest identity (the guest token they hold, as a Bearer token), never a session token and never
// anyone else's (2026-11-20: it listed every guest seen from the caller's IP with their session tokens, unauthenticated,
// so anyone behind a shared address could take those guests over). No token, or not a guest's: an empty list.
router.get('/anon-identities', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const db = await getDb(req);
    const m = /^Bearer\s+([A-Za-z0-9-]{20,80})$/.exec(String(req.get('authorization') || ''));
    if (!m) return res.json({ identities: [] });
    try {
        const anon = await db.prepare('SELECT * FROM anon_users WHERE session_token = ?').get(m[1]);
        res.json({ identities: anon ? [formatAnonUser(anon)] : [] });
    } catch (err) {
        console.error('[Auth] Anon identities error:', err.message);
        res.status(500).json({ error: 'Failed to list anon identities' });
    }
});

// ═══════════════════════════════════════════════════════════════
// Multi-Account Session Management
// ═══════════════════════════════════════════════════════════════

// ── List Active Sessions ─────────────────────────────────────
// GET /api/auth/sessions
router.get('/sessions', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const sessions = await db.prepare(`
        SELECT id, device_name, ip, last_used, created_at FROM user_sessions
        WHERE user_id = ? AND is_active = 1
        ORDER BY last_used DESC
    `).all(req.user.id);
    res.json({ ok: true, sessions });
});

// A device name as one line of text: control characters (a NUL made the insert fail with a 500) become a space, and the
// cut at 100 never leaves half of an emoji behind.
function sessionDeviceName(value) {
    if (typeof value !== 'string') return '';
    let name = value.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 100);
    if (/[\uD800-\uDBFF]$/.test(name)) name = name.slice(0, -1);
    return name.trim();
}

// ── Create Session (for multi-account) ───────────────────────
// POST /api/auth/sessions
// Called when logging in with "add account" — stores session token.
router.post('/sessions', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const config = getConfig(req);
    // The standing the new token carries, read now; the account is checked again after that look waited.
    const again = await require('./session').readyToRenew(db, req.user, req.tokenClaims);
    if (again.error) return res.status(again.status).json({ error: again.error });

    const sessionToken = uuidv4();
    // Plain text of at most 100 characters, like the User-Agent fallback: never an object, never a page of markup.
    const deviceName = sessionDeviceName(req.body?.device_name) || req.headers['user-agent']?.slice(0, 100) || 'Unknown';
    const ip = req.ip;
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(); // 30 days

    await db.prepare(`
        INSERT INTO user_sessions (user_id, session_token, device_name, ip, user_agent, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)
    `).run(req.user.id, sessionToken, deviceName, ip, req.headers['user-agent'] || '', expiresAt);

    // Issue a JWT for this session (the sign-in time stays), carrying the standing read now
    const token = signToken(again.user, req.app.locals.privateKey, config, { renew: req.tokenClaims || {} });

    res.json({ ok: true, session_token: sessionToken, token });
});

// ── Revoke Session ───────────────────────────────────────────
// DELETE /api/auth/sessions/:id
router.delete('/sessions/:id', requireAuth, async (req, res) => {
    const db = await getDb(req);
    // Not a session id (a word, a number past bigint): nothing of the caller's to revoke, not a 500 from the database.
    if (!/^[1-9]\d{0,17}$/.test(String(req.params.id))) return res.json({ ok: true, revoked: false });
    const result = await db.prepare('UPDATE user_sessions SET is_active = 0 WHERE id = ? AND user_id = ?')
        .run(req.params.id, req.user.id);
    res.json({ ok: true, revoked: result.changes > 0 });
});

// ── Sign out other devices ───────────────────────────────────
// DELETE /api/auth/sessions: every token and session ends on every site (network.user.token_valid_after),
// and this browser gets a fresh token so it stays signed in (same as a password change).
router.delete('/sessions', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const active = (await db.prepare('SELECT COUNT(*) AS n FROM user_sessions WHERE user_id = ? AND is_active = 1').get(req.user.id)).n;
    await revocation.revokeTokens(db, req.user.id, { reason: 'signed_out_everywhere', ctx: req.ov });
    revocation.kick(db);
    res.set('Cache-Control', 'no-store');
    // The standing the fresh token carries, then the account read again (the revocation above is this request's own).
    const again = await require('./session').readyToRenew(db, req.user, req.tokenClaims, { revocation: false });
    if (again.error) return res.status(again.status).json({ error: again.error });
    res.json({ ok: true, revoked: active, token: signToken(again.user, req.app.locals.privateKey, getConfig(req), { renew: req.tokenClaims || {} }) });
});

// ── Signed-in apps (public OAuth clients) ────────────────────
// The extension's refresh family appears here once per sign-in (one per browser). Only public clients
// are listed: the first-party site sessions stay in Linked Services / Active Sessions. Revoking a
// family ends the refresh token; Network's Dock guard also refuses its access token at once.
const APP_FAMILY_RE = /^fam_(?:[0-9a-f]{24}|legacy_\d+)$/;

router.get('/apps', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const rows = await db.prepare(`
        SELECT t.family_id, t.client_id, t.scope, t.created_at, t.expires_at, c.name
        FROM oauth_tokens t
        JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.user_id = ? AND t.revoked = 0 AND c.is_public = 1
        ORDER BY t.created_at DESC
    `).all(req.user.id);
    const byFamily = new Map();
    for (const row of rows) {
        if (!row.family_id || !APP_FAMILY_RE.test(String(row.family_id))) continue;
        const expires = new Date(String(row.expires_at).replace(' ', 'T') + (/[zZ]$/.test(String(row.expires_at)) ? '' : 'Z')).getTime();
        if (!(expires > Date.now())) continue;
        const current = byFamily.get(row.family_id);
        if (!current) {
            byFamily.set(row.family_id, {
                family_id: row.family_id, client_id: row.client_id, name: row.name || row.client_id,
                scope: row.scope || '', first_seen: row.created_at, last_refresh: row.created_at, expires_at: row.expires_at,
            });
        } else {
            if (String(row.created_at) < String(current.first_seen)) current.first_seen = row.created_at;
            if (String(row.created_at) > String(current.last_refresh)) {
                current.last_refresh = row.created_at;
                current.scope = row.scope || current.scope;
                current.expires_at = row.expires_at;
            }
        }
    }
    res.json({ ok: true, apps: [...byFamily.values()].sort((a, b) => String(b.last_refresh).localeCompare(String(a.last_refresh))) });
});

router.delete('/apps/:family', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const family = String(req.params.family || '');
    if (!APP_FAMILY_RE.test(family)) return res.json({ ok: true, revoked: 0 });
    const row = await db.prepare('SELECT client_id FROM oauth_tokens WHERE family_id = ? AND user_id = ? LIMIT 1').get(family, req.user.id);
    if (!row) return res.json({ ok: true, revoked: 0 });
    const changed = await db.prepare("UPDATE oauth_tokens SET revoked = 1, revoked_reason = 'revoked_by_user', revoked_at = ov_now() WHERE family_id = ? AND user_id = ? AND revoked = 0")
        .run(family, req.user.id);
    try {
        await db.prepare('INSERT INTO audit_log (user_id, action, details) VALUES (?, ?, ?)')
            .run(req.user.id, 'oauth_app_revoked', JSON.stringify({ client_id: row.client_id, family_id: family }));
    } catch { /* audit is best effort */ }
    res.json({ ok: true, revoked: changed.changes });
});

// ═══════════════════════════════════════════════════════════════
// User Card / Public Profile
// ═══════════════════════════════════════════════════════════════

// GET /api/users/:id/card — public user card data for context menus
router.get('/users/:id/card', async (req, res) => {
    const db = await getDb(req);
    // 11-14: a site that knows a person by name or subject (Chat's own ids are not Network's) asks with that: a usr_
    // subject, @username or a username; a number is Network's id as before.
    res.set('Cache-Control', 'private, no-store');
    const input = String(req.params.id || '');
    const handle = input.startsWith('@');
    const key = handle ? input.slice(1) : input;
    const where = !handle && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(key) ? 'subject_id = ?'
        : !handle && /^\d{1,15}$/.test(key) ? 'id = ?'
        : usernames.canonical(key) ? 'lower(username) = lower(?)' : null;
    if (!where) return res.status(404).json({ error: 'User not found' });

    const user = await db.prepare(`
        SELECT id, username, display_name, avatar_url, bio, role, profile_color,
               name_effect, particle_effect, is_anon, anon_number, created_at, subject_id, profile_public
        FROM users WHERE ${where} AND deleted_at IS NULL AND merged_into IS NULL AND coalesce(is_banned, 0) = 0
    `).get(key);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const isPublic = Number(user.profile_public) === 1;
    delete user.profile_public;
    const userId = user.id;

    // Linked services, less any whose own terms keep it to the person (Strava)
    // A profile linked by a code is a badge with its link, marked proof 'code'; one no longer there is not shown. Those
    // of an account merged into this one are this person's too (server/identity/code-links.js held). A private profile
    // shows none of them, as /@name and /api/v1/people/:name/card do.
    const linked = [
        ...(await db.prepare("SELECT service, service_username FROM linked_accounts WHERE user_id = ? AND proof IS DISTINCT FROM 'code'").all(userId))
            .filter((l) => providerPresets.shownPublicly(l.service)).map((l) => ({ service: l.service, service_username: l.service_username })),
        ...(isPublic ? await require('../identity/code-links').held(db, userId) : []).filter((l) => !l.lapsed)
            .map((l) => ({ service: l.service, service_username: l.service_username, proof: 'code', url: l.profile_url })),
    ];

    // Follower count
    const followers = (await db.prepare('SELECT COUNT(*) as cnt FROM follows WHERE followed_id = ?').get(userId))?.cnt || 0;
    const following = (await db.prepare('SELECT COUNT(*) as cnt FROM follows WHERE follower_id = ?').get(userId))?.cnt || 0;

    // Is current user following this user? Only for the person's own Network session (session.js verifySession): an
    // app's OIDC id_token, a typed or service token, a token for another reader, or a revoked, banned or deleted
    // account's token is not that person here, so it learns nothing of whom they follow. Read only, never renewed.
    let isFollowing = false;
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) {
        try {
            const out = await require('./session').verifySession(h.slice(7), { db, publicKey: req.app.locals.publicKey, config: getConfig(req) });
            if (!out.error) {
                const follow = await db.prepare('SELECT 1 FROM follows WHERE follower_id = ? AND followed_id = ?').get(out.user.id, userId);
                isFollowing = !!follow;
            }
        } catch { /* not logged in, fine */ }
    }

    // Active effects
    const effects = await db.prepare(`
        SELECT effect_type, effect_id FROM user_effects
        WHERE user_id = ? AND is_active = 1
    `).all(userId);

    // "Use my public posts for AI training" off: this card says no training too, as /api/v1/people/:username/card and
    // /@name do; a switch that cannot be read counts as off (server/identity/ai-training.js).
    const aiTraining = require('../identity/ai-training');
    if (await aiTraining.offFor(db, userId)) aiTraining.noTrainingHeaders(res);
    res.json({
        ok: true,
        user: {
            ...user,
            linked_services: linked,
            followers,
            following,
            is_following: isFollowing,
            active_effects: effects,
        },
    });
});

// POST /api/users/:id/follow
router.post('/users/:id/follow', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const targetId = parseInt(req.params.id);
    if (targetId === req.user.id) return res.status(400).json({ error: 'Cannot follow yourself' });

    try {
        await db.prepare('INSERT INTO follows (follower_id, followed_id) VALUES(?, ?) ON CONFLICT DO NOTHING').run(req.user.id, targetId);

        // Notify target
        const notifService = req.app.locals.notificationService;
        if (notifService) {
            await notifService.create({
                user_id: targetId,
                type: 'FOLLOW',
                title: 'New Follower',
                message: `${req.user.display_name || req.user.username} started following you`,
                sender_id: req.user.id,
                sender_name: req.user.display_name || req.user.username,
                sender_avatar: req.user.avatar_url,
                url: `https://openvibe.network/u/${encodeURIComponent(await subjects.ensureUserSubject(db, req.user))}`,
                service: 'network',
            });
        }

        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: 'Failed to follow' });
    }
});

// DELETE /api/users/:id/follow
router.delete('/users/:id/follow', requireAuth, async (req, res) => {
    const db = await getDb(req);
    const targetId = parseInt(req.params.id);
    await db.prepare('DELETE FROM follows WHERE follower_id = ? AND followed_id = ?').run(req.user.id, targetId);
    res.json({ ok: true });
});

// ── Who is looking (plan §Z.2) ────────────────────────────────
// GET /api/v1/viewer (and /api/auth/viewer): the shape the shared navbar's OV.viewer() gives a page, for apps and
// mods: { signedIn, rank: guest|member|streamer|mod|admin, staff, owner, id (the usr_ subject), username }. A request
// with no session token is a guest (200, never 401); one with a token goes through the normal guard, so a bad token is
// a 401 the caller can act on. The visit and the device are the page's own and are not here.
const VIEWER_RANKS = { user: 'member', streamer: 'streamer', global_mod: 'mod', admin: 'admin' };
function viewerOf(user) {
    if (!user) return { signedIn: false, rank: 'guest', staff: false, owner: false, id: null, username: null };
    const safe = sanitizeUser(user);
    const rank = VIEWER_RANKS[safe.role] || 'member';
    const owner = !!safe.is_owner;
    return { signedIn: true, rank, staff: owner || rank === 'mod' || rank === 'admin', owner, id: safe.subject_id || null, username: safe.username || null };
}
function viewerHandler(req, res, next) {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
    res.vary('Cookie');
    if (!require('./session').sessionToken(req)) return res.json({ viewer: viewerOf(null) });
    return requireAuth(req, res, () => res.json({ viewer: viewerOf(req.user) }));
}
router.get('/viewer', viewerHandler);

module.exports = router;
module.exports.viewerHandler = viewerHandler;
/**
 * The shared person card (openvibe-shared user-card.js, on every site) asks GET /api/users/:id/card; the card is this
 * router's /users/:id/card (mounted at /api/auth). Answered there as well (11-14, the owner: "the user context menu
 * cross-site shared system doesn't work": every press on a name got a 404, so no card ever opened).
 */
module.exports.cardAlias = (req, res, next) => {
    req.url = `/users/${encodeURIComponent(String(req.params.id || ''))}/card`;
    return router(req, res, next);
};
module.exports.viewerOf = viewerOf;
// Exported so the admin proxy can re-mint a fresh upstream token that reflects
// the user's CURRENT role (client tokens can be stale after a role change).
module.exports.signToken = signToken;
module.exports.uniqueResetHolder = uniqueResetHolder;
