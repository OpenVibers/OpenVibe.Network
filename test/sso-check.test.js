'use strict';
// GET /sso/check — origin allow-list, headers that let exactly one OpenVibe origin frame it,
// and the postMessage payload for signed-in / signed-out browsers. POST /sso/sync — the httpOnly ov_sso cookie follows
// the page cookie the request carried (the account chooser's switch), never the other way round, same-origin only.
//   node test/sso-check.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const { allowedOrigin, renderCheck, createSsoCheckRoute, createSsoSyncRoute } = require('../server/auth/sso-check');

assert.strictEqual(allowedOrigin('https://openvibe.tools'), 'https://openvibe.tools');
assert.strictEqual(allowedOrigin('https://openvibe.space'), 'https://openvibe.space');
assert.strictEqual(allowedOrigin('https://json.openvibe.tools/'), 'https://json.openvibe.tools');
assert.strictEqual(allowedOrigin('https://play.openvibe.games'), 'https://play.openvibe.games');
assert.strictEqual(allowedOrigin('https://ingest.openre.stream'), 'https://ingest.openre.stream');
assert.strictEqual(allowedOrigin('https://openvibe.tools.evil.com'), null, 'suffix spoof rejected');
assert.strictEqual(allowedOrigin('https://evilopenvibe.tools'), null);
assert.strictEqual(allowedOrigin('https://openvibe.xyz'), null, 'a TLD we do not own is not ours');
assert.strictEqual(allowedOrigin('https://x.openvibe.deals'), 'https://x.openvibe.deals');
assert.strictEqual(allowedOrigin('http://openvibe.tools'), null, 'plain http rejected');
assert.strictEqual(allowedOrigin('https://openvibe.tools/path'), null, 'origins only');
assert.strictEqual(allowedOrigin('http://localhost:4301', { NODE_ENV: 'development' }), 'http://localhost:4301');
assert.strictEqual(allowedOrigin('http://localhost:4301', { NODE_ENV: 'production' }), null);
// Every site a service manifest names, exact host only: openvibe.video and its siblings were not on the hand-kept zones,
// so their hidden check was refused and none of them signed a network-signed-in browser in by itself (2026-10-20).
for (const site of ['https://openvibe.video', 'https://openvibe.download', 'https://openvibe.pics', 'https://openvibe.quest', 'https://openvibe.food',
    'https://openvibe.rent', 'https://openvibe.homes', 'https://openvibe.work', 'https://openvibe.help', 'https://openvibe.bot', 'https://ai.openvibe.services']) {
    assert.strictEqual(allowedOrigin(site), site, site);
}
assert.strictEqual(allowedOrigin('https://evil.openvibe.video'), null, 'a manifest host trusts no subdomain of it');
assert.strictEqual(allowedOrigin('https://x.openvibe.host'), null, 'a Host tenant site is still not trusted');
assert.strictEqual(allowedOrigin('https://openvibe.video:8443'), null, 'no ports');
// openvibe.website is OpenVibe.Website's front door since 2026-10-31 (Space serves it); its tenants are not sites.
assert.strictEqual(allowedOrigin('https://openvibe.website'), 'https://openvibe.website', 'the front door is a site');
assert.strictEqual(allowedOrigin('https://x.openvibe.website'), null, 'a Space tenant site is not trusted');
// The account chooser names the site being signed in to, not the OAuth client that serves several sites.
const { siteNameForHost } = require('../server/auth/oauth-routes');
assert.strictEqual(siteNameForHost('openvibe.video'), 'OpenVibe.Video', 'not "OpenVibe.Download" (the media-hub client)');
assert.strictEqual(siteNameForHost('openvibe.pics'), 'OpenVibe.Pics');
assert.strictEqual(siteNameForHost('openvibe.download'), 'OpenVibe.Download');
assert.strictEqual(siteNameForHost('openre.stream'), 'OpenRe.Stream');
assert.strictEqual(siteNameForHost('example.com'), null);
assert.strictEqual(require('../server/auth/fedcm').rpOrigin ? require('../server/auth/fedcm').rpOrigin('https://openvibe.video') : 'https://openvibe.video', 'https://openvibe.video', 'FedCM trusts the same sites');
assert.ok(renderCheck('https://openvibe.tools', { signedIn: true, username: 'a"b' }).includes('"username":"a\\"b"'), 'payload is JSON-escaped');

// Route: a stub verifySession through a real express app.
const app = express();
app.use(cookieParser());
// The route reads the session through server/auth/session.js; give it a key it can verify with.
const jwt = require('jsonwebtoken');
const secret = 'test-secret';
const config = { jwt: { issuer: 'https://openvibe.network', expiresIn: '1h' } };
// No session here was signed out of (ended_sessions has no row).
const db = { prepare: (sql) => ({ get: (id) => (/ended_sessions/.test(sql) ? undefined : { id, username: 'goosely', is_banned: 0, token_valid_after: null }) }) };
app.get('/sso/check', createSsoCheckRoute(() => ({ db, publicKey: secret, config })));
app.post('/sso/sync', createSsoSyncRoute(() => ({ db, publicKey: secret, config })));
const server = http.createServer(app);
(async () => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = (q, cookie) => fetch(`${base}/sso/check${q}`, { headers: cookie ? { cookie } : {} }).then(async r => ({ status: r.status, headers: r.headers, body: await r.text() }));

    let r = await get('?origin=https://phish.example');
    assert.strictEqual(r.status, 400);

    r = await get('?origin=https://openvibe.tools');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('content-security-policy'), "frame-ancestors https://openvibe.tools; default-src 'none'; script-src 'unsafe-inline'");
    assert.ok(!r.headers.get('x-frame-options'), 'no X-Frame-Options (the frame-ancestors directive is the rule)');
    assert.ok(/no-store/.test(r.headers.get('cache-control')));
    assert.ok(r.body.includes('"signedIn":false') && r.body.includes('"https://openvibe.tools"'), 'signed-out answer addressed to the origin');

    const token = jwt.sign({ sub: 7, id: 7, username: 'goosely' }, secret, { issuer: config.jwt.issuer, expiresIn: '1h' });
    r = await get('?origin=https://openvibe.community', `ov_sso=${token}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.includes('"signedIn":true') && r.body.includes('"username":"goosely"'), 'the httpOnly cross-site cookie alone is enough');
    r = await get('?origin=https://openvibe.community', `ov_token=${token}`);
    assert.ok(r.body.includes('"signedIn":true'), 'the page cookie works too');
    r = await get('?origin=https://openvibe.community', `ov_sso=not-a-jwt`);
    assert.ok(r.body.includes('"signedIn":false'), 'garbage cookie → signed out, still 200');

    // POST /sso/sync: ov_sso becomes the page cookie the request carried; ov_token itself is never written.
    const sync = (cookie, headers = {}) => fetch(`${base}/sso/sync`, {
        method: 'POST', body: '{}',
        headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: base, ...(cookie ? { cookie } : {}), ...headers },
    }).then(async (res) => ({ status: res.status, headers: res.headers, cookies: res.headers.getSetCookie(), body: await res.json().catch(() => null) }));
    const ssoSet = (cookies) => cookies.find((c) => c.startsWith('ov_sso='));
    const B = jwt.sign({ sub: 8, id: 8, username: 'bea' }, secret, { issuer: config.jwt.issuer, expiresIn: '1h' });
    r = await sync(`ov_token=${B}; ov_sso=${token}`);
    assert.strictEqual(r.status, 200);
    // `mark`: the mark it set beside ov_sso (a hash, no token), which the page compares with the cookie before it takes
    // the mark away: a later /sso/sync answer's mark is another one (public/js/login.js mirrorSsoCookie).
    const { ssoMarkFor, ssoMarkNames } = require('../server/auth/session');
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['mark', 'ok', 'signed_in'], 'no token in the answer');
    assert.deepStrictEqual([r.body.ok, r.body.signed_in, ssoMarkNames(r.body.mark, B)], [true, true, true], 'its mark is bound to B');
    assert.ok(!r.body.mark.includes(B), 'a hash, not the token');
    assert.ok(ssoSet(r.cookies) && ssoSet(r.cookies).startsWith(`ov_sso=${B};`), 'ov_sso is the page cookie\'s session now');
    assert.ok(/HttpOnly/i.test(ssoSet(r.cookies)) && /SameSite=None/i.test(ssoSet(r.cookies)) && /Secure/i.test(ssoSet(r.cookies)), ssoSet(r.cookies));
    assert.ok(!r.cookies.some((c) => c.startsWith('ov_token=')), 'the page cookie is never written: a late answer cannot restore it');
    // Beside it, the mark bound to the ov_sso it wrote (review 12-28 point 3): landing after a sign-in as another
    // account, this answer writes B back with no page left to correct it, and the mark keeps that ov_sso from anyone
    // until the page that asked sees it follows the page cookie and clears the mark.
    const markSet = (cookies) => cookies.find((c) => c.startsWith('ov_sso_unsettled='));
    assert.ok(markSet(r.cookies) && markSet(r.cookies).startsWith(`ov_sso_unsettled=${r.body.mark};`), `marked: ${markSet(r.cookies)}`);
    // Each answer's mark is its own (review 12-28 e896431b point 3): a second sync for the same session leaves another,
    // so the page's settling of the first never counts for a second that lands after its last check.
    const again = await sync(`ov_token=${B}; ov_sso=${B}`);
    assert.ok(ssoMarkNames(again.body.mark, B) && again.body.mark !== r.body.mark, 'a second answer for B, a mark of its own');
    assert.ok(markSet(again.cookies).startsWith(`ov_sso_unsettled=${again.body.mark};`));
    assert.ok(/SameSite=None/i.test(markSet(r.cookies)) && /Secure/i.test(markSet(r.cookies)) && !/HttpOnly/i.test(markSet(r.cookies)), 'a frame carries it, the page reads it');
    // The page settles a bound mark by setting ov_sso_settled to it, never by a delete (review 12-28 4c763d82 point 3). This
    // answer clears that settling, carried or not: one written for an earlier ov_sso never counts for the one it writes.
    const settledSet = (cookies) => cookies.find((c) => c.startsWith('ov_sso_settled='));
    assert.ok(settledSet(r.cookies) && /^ov_sso_settled=;/.test(settledSet(r.cookies)) && /Expires=Thu, 01 Jan 1970/.test(settledSet(r.cookies)), `settling cleared: ${settledSet(r.cookies)}`);
    {
        const seen = (cookie) => get('?origin=https://openvibe.community', cookie).then((x) => x.body.includes('"signedIn":true'));
        const mB = ssoMarkFor(B);
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=${mB}`), false, 'marked: no one');
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=${mB}; ov_sso_settled=${mB}`), true, 'settled by the page: B');
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=${mB}; ov_sso_settled=${ssoMarkFor(token)}`), false, 'settled for another ov_sso: no one');
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=${mB}; ov_sso_settled=${ssoMarkFor(B)}`), false, 'settled for another answer for B: no one');
        assert.strictEqual(await seen(`ov_sso=${token}; ov_sso_unsettled=${mB}`), true, 'a mark bound to B stands for B alone');
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=p1; ov_sso_settled=p1`), false, 'a page mark is never settled that way');
        assert.strictEqual(await seen(`ov_sso=${B}; ov_sso_unsettled=stale; ov_sso_settled=stale`), false, 'nor the server\'s stale one');
    }
    assert.strictEqual(r.headers.get('set-login'), 'logged-in');
    assert.ok(/no-store/.test(r.headers.get('cache-control')));
    // No page cookie (signed out meanwhile): ov_sso is cleared, not left naming the account before.
    r = await sync(`ov_sso=${B}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body, { ok: true, signed_in: false, mark: null });
    assert.ok(/^ov_sso=;/.test(ssoSet(r.cookies)) && /Expires=Thu, 01 Jan 1970/.test(ssoSet(r.cookies)), 'cleared');
    assert.ok(!r.cookies.some((c) => c.startsWith('ov_token=')));
    assert.ok(!r.cookies.some((c) => c.startsWith('ov_sso_unsettled=')), 'nothing to mark once ov_sso is cleared');
    assert.strictEqual(r.headers.get('set-login'), 'logged-out');
    // A page cookie that is no person's session (garbage, a token for something else) is not copied.
    r = await sync('ov_token=not-a-jwt');
    assert.deepStrictEqual(r.body, { ok: true, signed_in: false, mark: null });
    assert.ok(/^ov_sso=;/.test(ssoSet(r.cookies)));
    const fedcm = jwt.sign({ sub: 8, typ: 'fedcm' }, secret, { issuer: config.jwt.issuer, expiresIn: '1h' });
    r = await sync(`ov_token=${fedcm}`);
    assert.deepStrictEqual(r.body, { ok: true, signed_in: false, mark: null }, 'a FedCM assertion is not a session');
    // A write another site started is refused before anything is read or written.
    for (const [why, headers] of [
        ['another site (Sec-Fetch-Site)', { 'sec-fetch-site': 'cross-site' }],
        ['a sibling subdomain', { 'sec-fetch-site': 'same-site' }],
        ['a foreign Origin', { 'sec-fetch-site': '', origin: 'https://openvibe.tools' }],
        ['a form post (not JSON)', { 'content-type': 'application/x-www-form-urlencoded' }],
    ]) {
        r = await sync(`ov_token=${B}`, headers);
        assert.strictEqual(r.status, 403, why);
        assert.deepStrictEqual(r.cookies, [], `${why}: no cookie written`);
    }

    server.close();
    console.log('sso check: all checks passed');
})().catch((err) => { console.error(err); server.close(); process.exit(1); });
