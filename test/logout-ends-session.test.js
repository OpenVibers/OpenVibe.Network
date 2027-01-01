'use strict';
// Sign-out ends the session on the server (migrations/0198_ended_sessions.sql). Before, POST /api/auth/logout only
// cleared the cookies: a copy of the token left in a shared browser (another tab, a saved account, an older renewal)
// could still POST /oauth/confirm and sign that account back in to a site.
//   node test/logout-ends-session.test.js
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const subjects = require('../server/identity/subjects');

(async () => {
const log = console.log; console.log = () => {};
const db = getDb();
console.log = log;
const ISSUER = 'https://openvibe.network';
const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const config = { baseUrl: ISSUER, loginUrl: ISSUER, jwt: { issuer: ISSUER, accessTokenExpiry: '1h' } };
const authRoutes = require('../server/auth/routes');
const { signToken } = authRoutes;

const CLIENT = 'logout-site';
const REDIRECT = 'https://site.example/auth/callback';
await db.prepare('INSERT INTO oauth_clients (client_id, client_secret, name, redirect_uris, is_first_party) VALUES (?, ?, ?, ?, 1)')
    .run(CLIENT, 'logout-site-secret', 'Site', JSON.stringify([REDIRECT]));
const mk = async (name) => {
    const id = (await db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?) RETURNING id').run(name, 'x')).lastInsertRowid;
    await subjects.ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(id));
    return await db.prepare('SELECT * FROM users WHERE id = ?').get(id);
};
const claims = (t) => jwt.decode(t);
// A sign-in, and a sliding renewal of it (same jti, a later iat).
const signIn = (u) => signToken(u, keys.privateKey, config);
const renewed = (u, t) => signToken(u, keys.privateKey, config, { renew: { ...claims(t), iat: claims(t).iat } });
// A token from before jti (2026-11-05), as the release that runs now may still hold.
const preJti = (u, secondsAgo) => jwt.sign({ sub: u.id, id: u.id, username: u.username, aud: ['openvibe.network'], iat: Math.floor(Date.now() / 1000) - secondsAgo },
    keys.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });

const app = express();
app.locals.db = db; app.locals.config = config; app.locals.privateKey = keys.privateKey; app.locals.publicKey = keys.publicKey;
app.use(express.json()); app.use(express.urlencoded({ extended: true })); app.use(cookieParser());
app.use('/api/auth', authRoutes);
app.use('/oauth', require('../server/auth/oauth-routes'));
// The same routes over a database whose writes fail.
const broken = express();
broken.locals.db = Object.assign(Object.create(db), { tx: async () => { throw new Error('database down'); } });
broken.locals.config = config; broken.locals.privateKey = keys.privateKey; broken.locals.publicKey = keys.publicKey;
broken.use(express.json()); broken.use(cookieParser());
broken.use('/api/auth', authRoutes);
const server = http.createServer(app);
const brokenServer = http.createServer(broken);

await new Promise(r => server.listen(0, '127.0.0.1', r));
await new Promise(r => brokenServer.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const brokenBase = `http://127.0.0.1:${brokenServer.address().port}`;
const answer = async (r) => ({ status: r.status, body: await r.json().catch(() => ({})), cookies: r.headers.getSetCookie() });
// The sign-out page's own request: same-origin JSON. `json: false` is a plain form post (no body type).
const logout = ({ cookie = {}, bearer, body, headers = {}, at = base, json = true } = {}) => fetch(at + '/api/auth/logout', {
    method: 'POST',
    headers: {
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(Object.keys(cookie).length ? { cookie: Object.entries(cookie).map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...headers,
    },
    body: json ? JSON.stringify(body || {}) : undefined,
}).then(answer);
const confirm = (token, extra = {}) => fetch(base + '/oauth/confirm', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token, client_id: CLIENT, redirect_uri: REDIRECT, state: 'st', ...extra }) }).then(answer);
const me = (token) => fetch(base + '/api/auth/me', { headers: { authorization: `Bearer ${token}` } }).then(answer);
const codes = async (u) => (await db.prepare('SELECT COUNT(*) AS n FROM oauth_codes WHERE user_id = ?').get(u.id)).n;

try {
    // ── A shared browser: signed in, renewed once, then signed out (the sign-out fanout clears the page cookie
    //    itself first, so the request carries only ov_sso). The older copy left behind no longer signs anyone in.
    const ann = await mk('ann');
    const first = signIn(ann);
    const latest = renewed(ann, first);
    assert.strictEqual(claims(latest).jti, claims(first).jti, 'a renewal keeps the session');
    const otherDevice = signIn(ann);
    let r = await confirm(first);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.ok(r.body.redirect, 'before the sign-out the copy confirms');
    r = await logout({ cookie: { ov_sso: latest } });
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(r.cookies.some(c => /^ov_sso=;/.test(c)) && r.cookies.some(c => /^ov_token=;/.test(c)), 'both cookies cleared');
    const before = await codes(ann);
    r = await confirm(first);
    assert.strictEqual(r.status, 401, 'the copy left behind cannot sign the account back in: ' + JSON.stringify(r.body));
    assert.strictEqual(r.body.redirect, undefined);
    assert.ok(!r.cookies.some(c => /^ov_token=[^;]/.test(c)), 'and sets no session cookie');
    assert.strictEqual(await codes(ann), before, 'no code issued');
    assert.strictEqual((await confirm(latest)).status, 401, 'nor the latest renewal');
    assert.strictEqual((await me(latest)).status, 401, 'every Network route refuses it');
    assert.strictEqual((await me(otherDevice)).status, 200, 'the person stays signed in on their other device');
    assert.strictEqual((await logout({ cookie: { ov_sso: latest } })).status, 200, 'a second sign-out is fine');

    // ── The page hands over the tokens it is about to forget (the saved accounts); a token signed by another key is
    //    skipped, never an error.
    const bob = await mk('bob'); const cat = await mk('cat');
    const bobTok = signIn(bob); const catTok = signIn(cat);
    const forged = jwt.sign({ sub: cat.id, id: cat.id, jti: claims(catTok).jti }, other.privateKey, { algorithm: 'RS256', issuer: ISSUER, expiresIn: '1h' });
    r = await logout({ body: { tokens: [forged, 42, null] } });
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.strictEqual((await me(catTok)).status, 200, 'a forged token names no session to end');
    r = await logout({ body: { tokens: [bobTok, catTok] } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await confirm(bobTok)).status, 401);
    assert.strictEqual((await confirm(catTok)).status, 401);

    // ── A Bearer sign-out ends that session.
    const dan = await mk('dan'); const danTok = signIn(dan);
    assert.strictEqual((await logout({ bearer: danTok })).status, 200);
    assert.strictEqual((await me(danTok)).status, 401);

    // ── Only the sign-out page's own request ends the session its cookies name: ov_sso is SameSite=None, so it rides
    //    along with a request from a sibling site, an older browser's form post (no Sec-Fetch-Site) or an extension
    //    page. Those only drop the cookies, as POST /sso/sync refuses them (sso-check.js sameOriginWrite).
    const kim = await mk('kim'); const kimTok = signIn(kim);
    r = await logout({ cookie: { ov_token: kimTok, ov_sso: kimTok }, headers: { 'sec-fetch-site': 'same-site' } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.cookies.some(c => /^ov_sso=;/.test(c)), 'the cookies still go');
    assert.strictEqual((await me(kimTok)).status, 200, 'a sibling site ends no session');
    r = await logout({ cookie: { ov_sso: kimTok }, headers: { origin: 'https://sibling.openvibe.network' } });
    assert.strictEqual((await me(kimTok)).status, 200, 'nor a request from another origin without Sec-Fetch-Site');
    r = await logout({ cookie: { ov_sso: kimTok }, json: false });
    assert.strictEqual((await me(kimTok)).status, 200, 'nor an older browser\'s form post');
    r = await logout({ cookie: { ov_sso: kimTok }, headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' } });
    assert.strictEqual((await me(kimTok)).status, 200, 'nor an extension page');
    r = await logout({ cookie: { ov_sso: kimTok }, headers: { 'sec-fetch-site': 'same-origin', origin: base } });
    assert.strictEqual((await me(kimTok)).status, 401, 'the sign-out page itself does');

    // ── The Frame's own Sign out on a Network page (openvibe-shared navbar.js signOutOnNetwork, account-switcher.js
    //    serverLogout): a same-origin fetch with no body, so no JSON type. The browser says Sec-Fetch-Site:
    //    same-origin, which no other site can send. The Frame then clears storage and the page cookie before the
    //    fanout, so the fanout's request carries nothing: this first request is the only one that can end it.
    const lee = await mk('lee'); const leeTok = signIn(lee);
    r = await logout({ cookie: { ov_token: leeTok, ov_sso: leeTok }, headers: { 'sec-fetch-site': 'same-origin', origin: base }, json: false });
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    r = await logout({ body: { tokens: [] } });   // the fanout after it: storage and cookies already gone
    assert.strictEqual(r.status, 200);
    assert.strictEqual((await confirm(leeTok)).status, 401, 'the Frame\'s Sign out ends the session: a copy cannot confirm');
    assert.strictEqual((await me(leeTok)).status, 401);
    // Without Sec-Fetch-Site (an older browser) a body-less request is still only a cookie drop, as above.
    const mia = await mk('mia'); const miaTok = signIn(mia);
    await logout({ cookie: { ov_token: miaTok, ov_sso: miaTok }, headers: { origin: base }, json: false });
    assert.strictEqual((await me(miaTok)).status, 200, 'no Sec-Fetch-Site, no JSON: the cookies only');

    // ── Another site cannot end the session through the cookies (logout CSRF), it only drops them as before; the
    //    chooser's cookie-only drop (keep_session) keeps the session for the saved account.
    const eve = await mk('eve'); const eveTok = signIn(eve);
    r = await logout({ cookie: { ov_token: eveTok, ov_sso: eveTok }, headers: { 'sec-fetch-site': 'cross-site' } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.cookies.some(c => /^ov_sso=;/.test(c)));
    assert.strictEqual((await me(eveTok)).status, 200, 'a cross-site request ends no session');
    r = await logout({ cookie: { ov_token: eveTok, ov_sso: eveTok }, body: { keep_session: true } });
    assert.strictEqual(r.status, 200);
    assert.ok(r.cookies.some(c => /^ov_sso=;/.test(c)));
    assert.strictEqual((await me(eveTok)).status, 200, 'keep_session drops the cookies only');

    // ── Born before this change: a token without jti is ended by its own claims, and only it.
    const fay = await mk('fay');
    const oldA = preJti(fay, 10); const oldB = preJti(fay, 20);
    assert.strictEqual(claims(oldA).jti, undefined);
    assert.strictEqual((await me(oldA)).status, 200);
    assert.strictEqual((await logout({ cookie: { ov_sso: oldA } })).status, 200);
    assert.strictEqual((await confirm(oldA)).status, 401, 'the pre-jti token is ended');
    assert.strictEqual((await me(oldB)).status, 200, 'another pre-jti session of the person is not');
    // A jti-less token (before jti, or an OAuth access token) renewed by a Network route: the renewal is the same
    // session, so a sign-out with the token it renewed ends it too.
    const jon = await mk('jon');
    const oldC = preJti(jon, 40 * 60);   // past half its hour: the next request renews it
    const renewedC = (await fetch(base + '/api/auth/me', { headers: { authorization: `Bearer ${oldC}` } })).headers.get('x-ov-token');
    assert.ok(renewedC, 'renewed');
    assert.strictEqual(claims(renewedC).jti, require('../server/auth/session').sessionJti(claims(oldC)), 'named by the token it renews');
    assert.strictEqual(claims(renewed(jon, renewedC)).jti, claims(renewedC).jti, 'and kept by its own renewals');
    const otherC = preJti(jon, 41 * 60);
    const renewedOther = (await fetch(base + '/api/auth/me', { headers: { authorization: `Bearer ${otherC}` } })).headers.get('x-ov-token');
    assert.notStrictEqual(claims(renewedOther).jti, claims(renewedC).jti, 'another jti-less session renews to another');
    assert.strictEqual((await me(renewedC)).status, 200);
    assert.strictEqual((await logout({ body: { tokens: [oldC] } })).status, 200);
    assert.strictEqual((await me(renewedC)).status, 401, 'the renewal of the token signed out with is ended');
    assert.strictEqual((await confirm(renewedC)).status, 401, 'and confirms no app');
    assert.strictEqual((await me(renewedOther)).status, 200, 'the other session is not');

    // ── An error is not a sign-out: the session could not be ended → 503, the page offers a retry.
    const gus = await mk('gus'); const gusTok = signIn(gus);
    r = await logout({ cookie: { ov_token: gusTok, ov_sso: gusTok }, at: brokenBase });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.ok, false);
    assert.strictEqual((await me(gusTok)).status, 200, 'still signed in, and told so');
    // ov_sso stays for the retry to end, marked so it signs no one in meanwhile; the page cookie goes.
    assert.ok(!r.cookies.some(c => /^ov_sso=/.test(c)), 'ov_sso is not cleared: ' + r.cookies.join(' | '));
    assert.ok(r.cookies.some(c => /^ov_sso_unsettled=stale;/.test(c)), 'and marked stale');
    assert.ok(r.cookies.some(c => /^ov_token=;/.test(c)));
    const session = require('../server/auth/session');
    assert.strictEqual(session.requestToken({ headers: {}, cookies: { ov_sso: gusTok, ov_sso_unsettled: 'stale' } }), null, 'the marked ov_sso is no session');
    assert.deepStrictEqual(session.silentSignInToken({ headers: {}, cookies: { ov_sso: gusTok, ov_sso_unsettled: 'stale' } }).token, null);
    // The retry carries what the browser has left: ov_sso and the mark. It ends the session, then clears them.
    r = await logout({ cookie: { ov_sso: gusTok, ov_sso_unsettled: 'stale' }, body: { tokens: [] } });
    assert.deepStrictEqual([r.status, r.body], [200, { ok: true }]);
    assert.ok(r.cookies.some(c => /^ov_sso=;/.test(c)));
    assert.strictEqual((await me(gusTok)).status, 401, 'the retry signed it out');

    // ── Changed while it waited: a sign-out that lands while /oauth/confirm writes the consent answer gets no code.
    const hal = await mk('hal'); const halTok = signIn(hal);
    const realConsent = require('../server/consent').createConsent({ db });
    app.locals.consent = { ...realConsent, decideApp: async (...args) => {
        const out = await realConsent.decideApp(...args);
        assert.strictEqual((await logout({ cookie: { ov_sso: halTok } })).status, 200);
        return out;
    } };
    const halCodes = await codes(hal);
    r = await confirm(halTok, { scope: 'profile consent:ai.train', consent: { shown: ['ai.train'], allow: [], text_version: require('../server/consent/apps').APP_TEXT_VERSION } });
    assert.strictEqual(r.status, 401, 'signed out meanwhile: ' + JSON.stringify(r.body));
    assert.strictEqual(r.body.redirect, undefined);
    assert.strictEqual(await codes(hal), halCodes, 'no code issued after the sign-out');
    delete app.locals.consent;

    // ── Rows go once no token of the session could be renewed; the next sign-out sweeps them.
    await db.prepare("INSERT INTO ended_sessions (session_key, expires_at) VALUES ('jti:gone', now() - interval '1 second')").run();
    await logout({ bearer: signIn(await mk('ivy')) });
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM ended_sessions WHERE session_key = 'jti:gone'").get(), undefined);
    const kept = await db.prepare('SELECT expires_at FROM ended_sessions WHERE session_key = ?').get(`jti:${claims(first).jti}`);
    assert.ok(new Date(kept.expires_at).getTime() > Date.now() + 60 * 24 * 3600 * 1000, 'kept past the renewal grace');

    console.log('logout-ends-session: ok');
} finally {
    server.close(); brokenServer.close();
    if (db.close) await db.close();
}
})().catch((err) => { console.error(err); process.exit(1); });
