'use strict';
// GET /oauth/authorize?prompt=none (a site's silent sign-in) and an ov_sso cookie left behind by a sign-out.
//
// The sign-in page clears the ov_token page cookie itself; only the server moves the httpOnly ov_sso one. When the
// account chooser's late /sso/sync answer names the account before a sign-out and the connection drops before the
// correction (public/js/login.js carrySessionCookies), ov_sso still names that account with no page cookie beside it.
// A page load in the browser's own window always carries the Lax page cookie, so such a load with ov_sso alone is that
// sign-out: no code is issued, and ov_sso is marked (ov_sso_unsettled='stale', for whatever ov_sso is when it lands) so
// /sso/check and every other site's silent sign-in stop taking it. A hidden frame from another site (no Lax cookie there) and a browser that sends
// no Sec-Fetch-Dest keep the ov_sso fallback, except while a mark for it stands beside it: then no request takes ov_sso
// for anyone. Answers that land late (review 12-28 point 3) are run in a browser's cookie jar: an /sso/sync answer that
// lands after a sign-in as another account marks the ov_sso it writes back, and a late refusal never erases or blocks
// the ov_sso of the sign-in made meanwhile. The sign-in page's own reading of the mark (public/js/login.js) sees the
// server's mark, and a request that got no answer leaves it standing.
//   node --import ./test/helpers/pg-preload.mjs test/silent-sso-stale-cookie.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const cookieParser = require('cookie-parser');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { setSessionCookies, ssoMarkFor, ssoMarkNames, SSO_STALE_MARK } = require('../server/auth/session');
const { newUserSubjectId } = require('../server/identity/subjects');

(async () => {
    const db = getDb();
    const KEY = 'silent-sso-stale-test-key';
    const ISS = 'https://openvibe.network';
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    Object.assign(app.locals, { db, privateKey: KEY, publicKey: KEY,
        config: { baseUrl: ISS, loginUrl: ISS, networkUrl: ISS, jwt: { issuer: ISS, accessTokenExpiry: '1h', refreshTokenExpiry: '30d' } } });
    app.use('/oauth', require('../server/auth/oauth-routes'));
    app.get('/sso/check', require('../server/auth/sso-check').createSsoCheckRoute(() => ({ db, publicKey: KEY, config: app.locals.config })));
    app.post('/sso/sync', require('../server/auth/sso-check').createSsoSyncRoute(() => ({ db, publicKey: KEY, config: app.locals.config })));
    // A sign-in's answer (password, passkey, QR, MFA, an app's confirm): both session cookies set by setSessionCookies.
    app.post('/test-sign-in/:who', (req, res) => { setSessionCookies(res, app.locals.tokens[req.params.who]); res.json({ ok: true }); });
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const u = await db.prepare("INSERT INTO users (username, password_hash, subject_id, email_verified, created_at) VALUES (?, 'x', ?, 1, '2026-01-01 00:00:00') RETURNING *")
            .get('silentstale', newUserSubjectId());
        const T = Math.floor(Date.now() / 1000);
        const B = jwt.sign({ sub: u.id, id: u.id, subject_id: u.subject_id, username: u.username, role: u.role, iat: T - 60, exp: T + 3600 }, KEY, { algorithm: 'HS256', issuer: ISS });
        const REDIRECT = 'https://openvibe.live/api/auth/callback';
        const authorize = `/oauth/authorize?${new URLSearchParams({ client_id: 'live', redirect_uri: REDIRECT, response_type: 'code', scope: 'profile', state: 's', prompt: 'none' })}`;
        const silent = async (cookie, dest) => {
            const r = await fetch(base + authorize, { redirect: 'manual', headers: { cookie, ...(dest ? { 'sec-fetch-dest': dest } : {}) } });
            await r.text();
            const loc = new URL(r.headers.get('location') || 'x:/');
            const set = typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : [];
            return { status: r.status, code: loc.searchParams.get('code'), error: loc.searchParams.get('error'), sso: set.find((c) => c.startsWith('ov_sso=')) || null,
                mark: set.find((c) => c.startsWith('ov_sso_unsettled=')) || null, login: r.headers.get('set-login') };
        };
        const check = async (cookie) => {
            const r = await fetch(`${base}/sso/check?origin=${encodeURIComponent('https://openvibe.live')}`, { headers: { cookie, 'sec-fetch-dest': 'iframe' } });
            const m = (await r.text()).match(/postMessage\((\{.*?\}),/);
            return JSON.parse(m[1]);
        };

        // The sign-out's leftover: a page load with ov_sso and no page cookie. Before, ov_sso was taken for the session
        // and the site got a code for the account the person had just signed out of.
        let r = await silent(`ov_sso=${B}`, 'document');
        assert.strictEqual(r.status, 302);
        assert.strictEqual(r.code, null, 'no sign-in code for a session the browser signed out of');
        assert.strictEqual(r.error, 'login_required');
        assert.strictEqual(r.sso, null, 'the leftover ov_sso is not cleared (a late clear would erase a newer sign-in)');
        assert.ok(r.mark && r.mark.startsWith(`ov_sso_unsettled=${SSO_STALE_MARK};`), `it is marked, for whatever ov_sso is: ${r.mark}`);
        assert.ok(/SameSite=None/i.test(r.mark) && /Secure/i.test(r.mark) && !/HttpOnly/i.test(r.mark), r.mark);
        assert.strictEqual(r.login, null, 'no logged-out login status that could land on a newer sign-in');
        // Marked so: every other site's hidden look and silent sign-in take it for no one.
        assert.deepStrictEqual(await check(`ov_sso=${B}; ov_sso_unsettled=${SSO_STALE_MARK}`).then((x) => x.signedIn), false);
        r = await silent(`ov_sso=${B}; ov_sso_unsettled=${SSO_STALE_MARK}`, 'iframe');
        assert.strictEqual(r.code, null, 'a hidden frame gets no code for the marked ov_sso');

        // The page cookie on a page load: signed in as before.
        r = await silent(`ov_token=${B}; ov_sso=${B}`, 'document');
        assert.ok(r.code, 'the page cookie still signs in silently');
        r = await silent(`ov_token=${B}`, 'document');
        assert.ok(r.code, 'with the page cookie alone too');

        // A hidden frame from another site sends no Lax cookie: ov_sso is its only session, as before.
        r = await silent(`ov_sso=${B}`, 'iframe');
        assert.ok(r.code, 'a hidden frame still signs in through ov_sso');
        assert.strictEqual(r.sso && /^ov_sso=;/.test(r.sso), false, 'and it is not cleared');
        // A browser that sends no Sec-Fetch-Dest: unchanged.
        r = await silent(`ov_sso=${B}`, null);
        assert.ok(r.code, 'no fetch metadata: the fallback stays');

        // Review point 3: the late answer named B after a sign-out, the correction got no answer and the sign-in tab
        // closed. The page had set its ov_sso_unsettled mark before that request left (public/js/login.js
        // mirrorSsoCookie), and it stands beside B's ov_sso. Before, a hidden frame from another site, or a browser that
        // sends no Sec-Fetch-Dest, still took ov_sso for B's session and got B's code. Now no request takes it.
        for (const dest of ['iframe', null, 'document']) {
            r = await silent(`ov_sso=${B}; ov_sso_unsettled=1`, dest);
            assert.strictEqual(r.code, null, `${dest}: no code for B while ov_sso is unsettled`);
            assert.strictEqual(r.error, 'login_required');
            // Nothing is written: the mark already keeps it from anyone, and this answer may land after a sign-in.
            assert.strictEqual(r.sso, null, `${dest}: the refusal writes no ov_sso`);
            assert.strictEqual(r.mark, null, `${dest}: the mark stays (only an answer that settles ov_sso removes it)`);
            assert.strictEqual(r.login, null);
        }
        // /sso/check (every other site's hidden look) does not show B either; without the mark it does, as before.
        assert.deepStrictEqual(await check(`ov_sso=${B}; ov_sso_unsettled=1`).then((x) => [x.signedIn, x.username]), [false, null], '/sso/check shows no one');
        assert.deepStrictEqual(await check(`ov_sso=${B}`).then((x) => [x.signedIn, x.username]), [true, 'silentstale']);
        // The page cookie on a page load is the session whatever the mark; setting both cookies to it settles the mark.
        r = await silent(`ov_token=${B}; ov_sso=${B}; ov_sso_unsettled=1`, 'document');
        assert.ok(r.code, 'the page cookie still signs in');
        assert.ok(r.mark && /^ov_sso_unsettled=;/.test(r.mark), `both cookies name one session again: the mark goes: ${r.mark}`);
        r = await silent(`ov_token=${B}; ov_sso=${B}`, 'document');
        assert.strictEqual(r.mark, null, 'no mark, nothing to clear');

        // ── Answers that land late, in a browser's cookie jar (review 12-28 point 3). A request is answered by the server
        // with the cookies it left with; the browser stores its Set-Cookie when it arrives, which may be after others.
        const c = await db.prepare("INSERT INTO users (username, password_hash, subject_id, email_verified, created_at) VALUES (?, 'x', ?, 1, '2026-01-01 00:00:00') RETURNING *")
            .get('silentstalec', newUserSubjectId());
        const C = jwt.sign({ sub: c.id, id: c.id, subject_id: c.subject_id, username: c.username, role: c.role, iat: T - 30, exp: T + 3600 }, KEY, { algorithm: 'HS256', issuer: ISS });
        app.locals.tokens = { c: C };
        const jarOf = (init) => {
            const m = new Map(Object.entries(init));
            return {
                // A hidden frame from another site carries only the SameSite=None cookies: ov_sso, the mark and its settling.
                header: (frame) => [...m].filter(([k]) => !frame || k === 'ov_sso' || k === 'ov_sso_unsettled' || k === 'ov_sso_settled').map(([k, v]) => `${k}=${v}`).join('; '),
                apply: (set) => {
                    for (const line of set) {
                        const nv = line.split(';')[0];
                        const k = nv.slice(0, nv.indexOf('=')), v = nv.slice(nv.indexOf('=') + 1);
                        if (!v || /Expires=Thu, 01 Jan 1970/.test(line)) m.delete(k); else m.set(k, v);
                    }
                },
                get: (k) => m.get(k), set: (k, v) => m.set(k, v), delete: (k) => m.delete(k),
            };
        };
        const post = async (p, cookie) => {
            const res = await fetch(base + p, { method: 'POST', body: '{}', headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: base } });
            await res.text();
            return res.headers.getSetCookie();
        };
        const silentSet = async (cookie, dest) => {
            const res = await fetch(base + authorize, { redirect: 'manual', headers: { cookie, 'sec-fetch-dest': dest } });
            await res.text();
            return { code: new URL(res.headers.get('location') || 'x:/').searchParams.get('code'), set: res.headers.getSetCookie() };
        };
        const seenAs = async (jar) => (await check(jar.header(true))).username;

        // The review's case: the chooser's /sso/sync for B is out (the page set its mark before it left) when the browser
        // signs in as C, whose answer sets both cookies to C and takes the mark away. B's answer lands after, writing
        // ov_sso = B, and the tab closes before the page can correct it. Before, nothing marked that ov_sso: a hidden
        // frame from another site got B's code on C's browser, and /sso/check showed B. Now B's answer marks the ov_sso
        // it writes.
        {
            const jar = jarOf({ ov_token: B, ov_sso: B, ov_sso_unsettled: '1' });
            const lateSync = await post('/sso/sync', jar.header());
            jar.apply(await post('/test-sign-in/c', jar.header()));
            assert.deepStrictEqual([jar.get('ov_token'), jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [C, C, undefined], 'C signed in: both cookies C, the mark gone');
            jar.apply(lateSync);
            assert.strictEqual(jar.get('ov_sso'), B, 'the late answer wrote B back');
            assert.ok(ssoMarkNames(jar.get('ov_sso_unsettled'), B), 'and marked it');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');
            assert.strictEqual((await silentSet(jar.header(true), '')).code, null, 'nor without fetch metadata');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // The page, had it stayed open, sees its cookie is C and asks again; once that answer shows ov_sso follows
            // the page cookie it settles the mark (public/js/login.js mirrorSsoCookie). Then C is seen everywhere.
            jar.apply(await post('/sso/sync', jar.header()));
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C)], [C, true]);
            jar.set('ov_sso_settled', jar.get('ov_sso_unsettled'));
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'settled: C signs in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');
        }
        // A sync answer for the session the page still has, read before anything else lands: the page settles its mark.
        {
            const jar = jarOf({ ov_token: C, ov_sso: B, ov_sso_unsettled: '1' });
            jar.apply(await post('/sso/sync', jar.header()));
            jar.set('ov_sso_settled', jar.get('ov_sso_unsettled'));
            assert.strictEqual(await seenAs(jar), 'silentstalec', 'a sync on its own still makes ov_sso the page’s session');
        }
        // A marked frame's refusal answered late, after a sign-in as C. Before, the refusal cleared ov_sso, which by then
        // was C's fresh one: C was seen by no other site. Now it writes nothing.
        {
            const jar = jarOf({ ov_sso: B, ov_sso_unsettled: '1' });
            const late = await silentSet(jar.header(true), 'iframe');
            assert.strictEqual(late.code, null);
            jar.apply(await post('/test-sign-in/c', jar.header()));
            jar.apply(late.set);
            assert.strictEqual(jar.get('ov_sso'), C, 'C’s fresh ov_sso stands');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'and signs C in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');
        }
        // A page load's refusal (ov_sso without the page cookie) answered late, after a sign-in as C. Before, it cleared
        // C's ov_sso and said logged-out. Now it only marks: C's ov_sso is untouched, kept from other sites (never
        // erased) until C's next answer that sets both cookies or the sign-in page settles it.
        {
            const jar = jarOf({ ov_sso: B });
            const late = await silentSet(jar.header(), 'document');
            assert.strictEqual(late.code, null);
            jar.apply(await post('/test-sign-in/c', jar.header()));
            jar.apply(late.set);
            assert.deepStrictEqual([jar.get('ov_token'), jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [C, C, SSO_STALE_MARK], 'C’s cookies stand beside the mark');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'marked: no frame signs in until it settles');
            // C's own page load still signs in silently on the page cookie, and its answer takes the mark away.
            const top = await silentSet(jar.header(), 'document');
            assert.ok(top.code, 'C’s page load signs in');
            jar.apply(top.set);
            assert.strictEqual(jar.get('ov_sso_unsettled'), undefined, 'settled');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'C signs in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');
        }
        // Review 12-28 (1e9efe4c) point 3: after C signs in, B's late /sso/sync answer writes B's ov_sso and the mark bound
        // to it; then a page load's refusal for an earlier ov_sso (X, the one before C) lands. Before, that refusal wrote a
        // mark bound to X over B's: the mark no longer matched ov_sso, so B's ov_sso signed in again and a hidden frame on
        // C's browser got B's code. Now the refusal's mark stands for whatever ov_sso is: B stays marked.
        {
            const x = await db.prepare("INSERT INTO users (username, password_hash, subject_id, email_verified, created_at) VALUES (?, 'x', ?, 1, '2026-01-01 00:00:00') RETURNING *")
                .get('silentstalex', newUserSubjectId());
            const X = jwt.sign({ sub: x.id, id: x.id, subject_id: x.subject_id, username: x.username, role: x.role, iat: T - 90, exp: T + 3600 }, KEY, { algorithm: 'HS256', issuer: ISS });
            const jar = jarOf({ ov_sso: X });
            const lateRefusal = await silentSet(jar.header(), 'document');
            assert.strictEqual(lateRefusal.code, null);
            const lateSync = await post('/sso/sync', `ov_token=${B}; ov_sso=${X}; ov_sso_unsettled=1`);
            jar.apply(await post('/test-sign-in/c', jar.header()));
            jar.apply(lateSync);
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), B)], [B, true], 'B’s late answer and its mark');
            jar.apply(lateRefusal.set);
            assert.strictEqual(jar.get('ov_sso'), B);
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');
            assert.strictEqual((await silentSet(jar.header(true), '')).code, null, 'nor without fetch metadata');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // The sign-in page settles it: its sync writes C with C's mark, then settles that mark.
            jar.apply(await post('/sso/sync', jar.header()));
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C)], [C, true]);
            jar.set('ov_sso_settled', jar.get('ov_sso_unsettled'));
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'settled: C signs in silently');
        }
        // A sync that clears ov_sso (no page cookie) takes the mark the request carried away with it: nothing left to mark.
        {
            const jar = jarOf({ ov_sso: B, ov_sso_unsettled: SSO_STALE_MARK });
            jar.apply(await post('/sso/sync', jar.header()));
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [undefined, undefined]);
        }
        // A mark that is neither the page's nor the SHA-256 of an ov_sso stands for whatever ov_sso is.
        assert.strictEqual(await check(`ov_sso=${B}; ov_sso_unsettled=x`).then((x) => x.signedIn), false);

        // The sign-in page reads the server's mark as a mark (public/js/login.js ssoMarkCookie), and a /sso/sync that
        // gets no answer leaves it standing. Before, the page knew only its own '1': it took the server's mark for none,
        // and a request that failed put the mark back as it thought it was, removing the server's, so B's ov_sso signed in
        // again.
        {
            const login = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'login.js'), 'utf8');
            const fn = (name) => {
                const at = login.search(new RegExp(`(?:async )?function ${name}\\(`));
                assert.ok(at >= 0, name);
                let depth = 0;
                for (let i = login.indexOf('{', at); i < login.length; i++) {
                    if (login[i] === '{') depth++;
                    else if (login[i] === '}' && --depth === 0) return login.slice(at, i + 1);
                }
                throw new Error(name);
            };
            const cookies = new Map([['ov_sso_unsettled', ssoMarkFor(B)]]);
            const ctx = {
                location: { protocol: 'https:' }, API_BASE: 'https://openvibe.network', String, RegExp, crypto: globalThis.crypto, TextEncoder, btoa,
                localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
                fetch: async () => { throw new TypeError('Failed to fetch'); },
                document: {},
            };
            Object.defineProperty(ctx.document, 'cookie', {
                get: () => [...cookies].map(([k, v]) => `${k}=${v}`).join('; '),
                set: (line) => { const nv = line.split(';')[0]; const k = nv.slice(0, nv.indexOf('=')), v = nv.slice(nv.indexOf('=') + 1); if (!v || /max-age=0(?:;|$)/.test(line)) cookies.delete(k); else cookies.set(k, v); },
            });
            vm.createContext(ctx);
            vm.runInContext(['ssoMarkSameSite', 'setSsoMarkCookie', 'settleSsoMarkCookie', 'ssoMarkCookie', 'ssoMarkValue', 'ssoMarkNamesToken', 'pageCookieToken', 'mirrorSsoCookie'].map(fn).join('\n')
                + "\nconst SSO_UNSETTLED = 'ov_sso_unsettled';\nthis.ssoMarkCookie = ssoMarkCookie; this.mirrorSsoCookie = mirrorSsoCookie;", ctx);
            assert.strictEqual(ctx.ssoMarkCookie(), true, 'the server’s mark is a mark');
            assert.strictEqual(await ctx.mirrorSsoCookie(), null, 'offline: no answer');
            assert.ok(cookies.get('ov_sso_unsettled'), 'the mark still stands after a request that got no answer');

            // Two syncs out at once (review 12-28 point 3), through the page's own mirrorSsoCookie and the real
            // /sso/sync, in one cookie jar: the chooser's sync for B left, then the page cookie became C and C's sync
            // left. C's answer lands first (ov_sso = C, its mark), then B's late answer writes ov_sso = B and B's mark,
            // all before C's page reads its JSON. Before, C's page saw its page cookie unchanged and took the mark away:
            // ov_sso = B, unmarked, and a hidden frame on C's browser got B's code. Now the page takes away only the
            // mark its own answer left; B's stays, and asking again settles ov_sso as C.
            const jar = jarOf({ ov_token: B, ov_sso: B });
            let afterRead = null;
            const page = {
                location: { protocol: 'https:' }, API_BASE: base, String, RegExp, JSON, decodeURIComponent, crypto: globalThis.crypto, TextEncoder, btoa,
                localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
                document: {},
            };
            // The page sees the cookies it may read: not the httpOnly ov_sso.
            Object.defineProperty(page.document, 'cookie', {
                get: () => {
                    const seen = ['ov_token', 'ov_sso_unsettled', 'ov_sso_settled'].filter((k) => jar.get(k)).map((k) => `${k}=${jar.get(k)}`).join('; ');
                    // An answer the browser stores right after this read, before the page's next cookie operation.
                    // `{ reads, land }`: right after the page's nth read instead (its last check before it settles).
                    if (afterRead && (typeof afterRead === 'function' || --afterRead.reads === 0)) {
                        const land = typeof afterRead === 'function' ? afterRead : afterRead.land; afterRead = null; land();
                    }
                    return seen;
                },
                set: (line) => { const nv = line.split(';')[0]; const k = nv.slice(0, nv.indexOf('=')), v = nv.slice(nv.indexOf('=') + 1); if (!v || /max-age=0(?:;|$)/.test(line)) jar.delete(k); else jar.set(k, v); },
            });
            // The first request (B's) is answered by the server at once but its Set-Cookie is held; the second (C's)
            // lands, then B's, then C's body is read.
            let heldB = null, releaseB = null;
            const bLanded = new Promise((r) => { releaseB = r; });
            page.fetch = async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                const set = res.headers.getSetCookie();
                const body = await res.json();
                const answer = { ok: res.ok, status: res.status, json: async () => body };
                if (!heldB) { heldB = set; await bLanded; return answer; }
                jar.apply(set);
                jar.apply(heldB);
                releaseB();
                return answer;
            };
            vm.createContext(page);
            vm.runInContext(['ssoMarkSameSite', 'setSsoMarkCookie', 'settleSsoMarkCookie', 'ssoMarkCookie', 'ssoMarkValue', 'ssoMarkNamesToken', 'pageCookieToken', 'mirrorSsoCookie'].map(fn).join('\n')
                + "\nconst SSO_UNSETTLED = 'ov_sso_unsettled';\nthis.mirrorSsoCookie = mirrorSsoCookie;", page);
            const syncB = page.mirrorSsoCookie();
            await new Promise((r) => setImmediate(r));
            jar.set('ov_token', C);
            const [answerB, answerC] = await Promise.all([syncB, page.mirrorSsoCookie()]);
            assert.strictEqual(jar.get('ov_sso'), B, 'B’s late answer wrote ov_sso = B after C’s');
            assert.ok(ssoMarkNames(jar.get('ov_sso_unsettled'), B), 'B’s mark stands beside it');
            assert.deepStrictEqual([answerB.settled, answerC.settled], [false, false], 'neither page call counts ov_sso as following the page cookie');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // Asked again (settleSsoCookie, carrySessionCookies) with nothing else out: ov_sso is C, the mark goes.
            heldB = [];
            page.fetch = async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C), jar.get('ov_sso_settled') === jar.get('ov_sso_unsettled')], [C, true, true], 'C’s mark, settled');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'C signs in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');

            // A sync that gets no answer while another's late answer lands (B's, for the page cookie before): the page deletes
            // no mark (its own stays until a later answer). Earlier, it cleared whatever mark stood when it had found none, B's bound one too.
            const late = await (async () => { const j = jarOf({ ov_token: B }); return (await fetch(`${base}/sso/sync`, { method: 'POST', body: '{}', headers: { cookie: j.header(), 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', origin: base } })).headers.getSetCookie(); })();
            page.fetch = async () => { jar.apply(late); throw new TypeError('Failed to fetch'); };
            assert.strictEqual(await page.mirrorSsoCookie(), null, 'no answer');
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), B)], [B, true], 'B’s late answer and its mark stand');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');

            // Review 12-28 (1e9efe4c) point 3, through the page: signed out here, the page's sync clears ov_sso; before it
            // reads the answer, B's late sync (ov_sso = B and B's mark) and a page load's late refusal land. The page
            // sees the server's 'stale' mark, not its own: ov_sso may be B's, so it does not take the mark away.
            const out = jarOf({ ov_sso: B });
            jar.delete('ov_token'); jar.delete('ov_sso_unsettled');
            jar.set('ov_sso', B);
            const refusal = (await silentSet(out.header(), 'document')).set;
            const lateB = await post('/sso/sync', `ov_token=${B}; ov_sso=${B}`);
            page.fetch = async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                jar.apply(lateB);
                jar.apply(refusal);
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            const cleared = await page.mirrorSsoCookie();
            assert.deepStrictEqual([cleared.signedIn, cleared.settled], [false, false], 'not settled over the server’s mark');
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [B, SSO_STALE_MARK], 'B’s late ov_sso stays marked');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B after the sign-out');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // Asked again with nothing else out: ov_sso and the mark are cleared together, and the page settles.
            page.fetch = async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [undefined, undefined]);

            // Review 12-28 (c3f55a48) point 4: signed out here, the page's sync clears ov_sso; before it reads the answer,
            // B's late sync lands (ov_sso = B and B's mark) and a retry on the sign-in page (settleSsoCookie, another tab)
            // writes the page's mark over B's and leaves, then gets no answer. Before, every page mark was '1': the earlier
            // sync took the retry's '1' for its own and took it away, the failed retry put nothing back, and B's ov_sso
            // stood unmarked, so a hidden frame got B's code. Now each write is its own value and the earlier sync
            // settles nothing over another's.
            jar.delete('ov_token'); jar.delete('ov_sso_unsettled'); jar.delete('ov_sso');
            const lateB2 = await post('/sso/sync', `ov_token=${B}; ov_sso=${B}`);
            let retrying = false, retry = null, failRetry = null;
            page.fetch = async (url, opts) => {
                if (retrying) return new Promise((_, reject) => { failRetry = () => reject(new TypeError('Failed to fetch')); });
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                jar.apply(lateB2);
                assert.ok(ssoMarkNames(jar.get('ov_sso_unsettled'), B), 'B’s late answer and its mark');
                retrying = true;
                retry = page.mirrorSsoCookie();
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            const first = await page.mirrorSsoCookie();
            assert.strictEqual(first.settled, false, 'the earlier sync does not settle over the retry’s mark');
            failRetry();
            assert.strictEqual(await retry, null, 'the retry gets no answer');
            assert.strictEqual(jar.get('ov_sso'), B, 'B’s late ov_sso stands');
            assert.ok(jar.get('ov_sso_unsettled'), 'and stays marked');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B after the sign-out');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // Asked again with nothing else out: cleared together, settled.
            page.fetch = async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [undefined, undefined]);

            // Review 12-28 (4c763d82) point 3: the page's read of the mark and what it does about it are two cookie
            // operations, and the browser stores another answer's Set-Cookie whenever it arrives. Signed out here, the
            // page's sync clears ov_sso; the page reads no mark, and right after that read B's late sync answer lands
            // (ov_sso = B and B's mark). The page cookie is still empty, so the page counts it settled. Before, it then
            // deleted the mark, which by then was B's: B's ov_sso stood unmarked and a hidden frame got B's code after
            // the sign-out. Now the page never deletes the mark: B's stays.
            const answered = (land) => async (url, opts) => {
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => { if (land) afterRead = land; return body; } };
            };
            jar.delete('ov_token'); jar.delete('ov_sso_unsettled'); jar.delete('ov_sso_settled'); jar.delete('ov_sso');
            const lateB3 = await post('/sso/sync', `ov_token=${B}; ov_sso=${B}`);
            page.fetch = answered(() => jar.apply(lateB3));
            const signedOut = await page.mirrorSsoCookie();
            assert.deepStrictEqual([signedOut.signedIn, signedOut.settled], [false, true], 'its own answer did settle ov_sso');
            assert.strictEqual(afterRead, null, 'B landed between the page’s read of the mark and what came after');
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), B)], [B, true], 'B’s late ov_sso stays marked');
            assert.strictEqual(jar.get('ov_sso_settled'), undefined, 'and unsettled');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B after the sign-out');
            assert.strictEqual((await silentSet(jar.header(true), '')).code, null, 'nor without fetch metadata');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // The page loaded again (settleSsoCookie: the mark is not settled, so it asks): cleared together.
            page.fetch = answered(null);
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [undefined, undefined]);

            // The same between a signed-in answer and its settling: the page is C, its sync writes C with C's mark, the page
            // reads C's mark, and B's late answer lands. Before, the page deleted B's mark: B signed in on C's browser.
            // Now it settles C's mark, which is not B's, and B's answer cleared any settling beside it.
            jar.set('ov_token', C);
            const lateB4 = await post('/sso/sync', `ov_token=${B}; ov_sso=${B}`);
            page.fetch = answered(() => jar.apply(lateB4));
            const asC = await page.mirrorSsoCookie();
            assert.deepStrictEqual([asC.signedIn, asC.settled], [true, true]);
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), B), ssoMarkNames(jar.get('ov_sso_settled'), C)], [B, true, true], 'C’s settling does not count for B');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            page.fetch = answered(null);
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'C signs in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');

            // A settled ov_sso written again by a late answer for the same session, after a sign-out (POST /api/auth/logout
            // cleared both session cookies, not the mark or its settling): the answer clears the settling it did not carry.
            const lateC = await post('/sso/sync', `ov_token=${C}; ov_sso=${C}`);
            jar.delete('ov_token'); jar.delete('ov_sso');
            assert.ok(ssoMarkNames(jar.get('ov_sso_settled'), C), 'C’s settling is still in the jar');
            jar.apply(lateC);
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C), jar.get('ov_sso_settled')], [C, true, undefined]);
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for C after the sign-out');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');

            // Review 12-28 (e896431b) point 3: two sync answers for the same session, and the second lands after the
            // first page call's last cookie check but before it settles. Signed in as C, the page's sync writes C and its
            // mark; the page reads that mark, then its page cookie (still C), and right after that read the person signs
            // out (both session cookies cleared) and a late sync for C lands (ov_sso = C and its mark). Before, both answers
            // carried the same mark (the SHA-256 of C alone): the page's settling counted for the late one, C's ov_sso
            // signed in after the sign-out and a hidden frame got C's code. Now each answer's mark is its own.
            jar.set('ov_token', C);
            page.fetch = answered(null);
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'C’s browser, settled');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'C signs in silently');
            const lateC2 = await post('/sso/sync', `ov_token=${C}; ov_sso=${C}`);
            page.fetch = answered({ reads: 2, land: () => { jar.delete('ov_token'); jar.delete('ov_sso'); jar.apply(lateC2); } });
            const raced = await page.mirrorSsoCookie();
            assert.deepStrictEqual([raced.signedIn, raced.settled], [true, true], 'the page saw its own answer and settled it');
            assert.strictEqual(afterRead, null, 'the sign-out and the late answer landed after the page’s last check');
            assert.strictEqual(jar.get('ov_token'), undefined, 'signed out');
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C)], [C, true], 'the late answer wrote C back, marked');
            assert.ok(ssoMarkNames(jar.get('ov_sso_settled'), C), 'the page’s settling is for C');
            assert.notStrictEqual(jar.get('ov_sso_settled'), jar.get('ov_sso_unsettled'), 'but for its own answer, not the late one');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for C after the sign-out');
            assert.strictEqual((await silentSet(jar.header(true), '')).code, null, 'nor without fetch metadata');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // The page loaded again, signed out: ov_sso and the mark are cleared together.
            page.fetch = answered(null);
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), jar.get('ov_sso_unsettled')], [undefined, undefined]);

            // Review 12-28 (07cfbc38) point 4: the page reads its page cookie (C), another tab switches it to B before the
            // browser sends the request, and back to C before the answer lands. The request carried B: the answer wrote
            // B's ov_sso and the mark bound to B. The page's last check reads C again. Before, the page settled that mark
            // (it was this answer's own), and a hidden frame on C's browser got B's code. Now the mark must name the token
            // the page read: B's mark is not C's, so it stays unsettled, and asking again makes ov_sso C.
            jar.set('ov_token', C);
            page.fetch = async (url, opts) => {
                jar.set('ov_token', B);                 // another tab's switch, after the page read C
                const res = await fetch(url, { method: opts.method, body: opts.body, headers: { ...opts.headers, cookie: jar.header(), 'sec-fetch-site': 'same-origin', origin: base } });
                jar.apply(res.headers.getSetCookie());
                jar.set('ov_token', C);                 // and back, before the answer is read
                const body = await res.json();
                return { ok: res.ok, status: res.status, json: async () => body };
            };
            const flipped = await page.mirrorSsoCookie();
            assert.deepStrictEqual([flipped.signedIn, flipped.settled], [true, false], 'B’s answer does not settle C’s page');
            assert.deepStrictEqual([jar.get('ov_token'), jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), B)], [C, B, true], 'B’s ov_sso, marked, beside C’s page cookie');
            assert.notStrictEqual(jar.get('ov_sso_settled'), jar.get('ov_sso_unsettled'), 'B’s mark is not settled');
            assert.strictEqual((await silentSet(jar.header(true), 'iframe')).code, null, 'no code for B on C’s browser');
            assert.strictEqual((await silentSet(jar.header(true), '')).code, null, 'nor without fetch metadata');
            assert.strictEqual(await seenAs(jar), null, '/sso/check shows no one');
            // Asked again with nothing else out (settleSsoCookie, carrySessionCookies retry): ov_sso is C, settled.
            page.fetch = answered(null);
            assert.strictEqual((await page.mirrorSsoCookie()).settled, true, 'asked again: settled');
            assert.deepStrictEqual([jar.get('ov_sso'), ssoMarkNames(jar.get('ov_sso_unsettled'), C), jar.get('ov_sso_settled') === jar.get('ov_sso_unsettled')], [C, true, true], 'C’s mark, settled');
            assert.ok((await silentSet(jar.header(true), 'iframe')).code, 'C signs in silently');
            assert.strictEqual(await seenAs(jar), 'silentstalec');
        }
        // A bound mark is one answer's: a settling written for another answer for the same ov_sso counts for nothing, and
        // the earlier form (the SHA-256 of the token alone, the same for every answer) is no bound mark any more.
        {
            const one = ssoMarkFor(C), two = ssoMarkFor(C);
            assert.notStrictEqual(one, two, 'two answers for one session, two marks');
            assert.ok(ssoMarkNames(one, C) && ssoMarkNames(two, C) && !ssoMarkNames(one, B), 'each bound to C alone');
            assert.strictEqual(await check(`ov_sso=${C}; ov_sso_unsettled=${two}; ov_sso_settled=${one}`).then((x) => x.signedIn), false, 'settled for the other answer: no one');
            assert.strictEqual(await check(`ov_sso=${C}; ov_sso_unsettled=${two}; ov_sso_settled=${two}`).then((x) => x.signedIn), true, 'settled for this answer: C');
            const legacy = require('crypto').createHash('sha256').update(C).digest('base64url');
            assert.strictEqual(await check(`ov_sso=${C}; ov_sso_unsettled=${legacy}; ov_sso_settled=${legacy}`).then((x) => x.signedIn), false, 'the earlier form stands for whatever ov_sso is');
        }

        // No cookie at all: nobody.
        r = await silent('', 'document');
        assert.strictEqual(r.error, 'login_required');
        assert.strictEqual(r.sso, null, 'nothing to clear');
    } finally { server.close(); }
    console.log('silent-sso-stale-cookie: a page load with ov_sso alone signs no one in and marks it; late answers neither leave B signed in nor erase C');
})().catch((e) => { console.error(e); process.exit(1); });
