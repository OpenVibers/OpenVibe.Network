'use strict';
// "Your standing" on /my (plan card 07 ID-03): the person's own level from /api/v1/me/standing, how it scales their
// limits, why and what raises it; the limits that never scale said plainly; an unknown answer or an error draws only
// "not available"; an anonymous session asks nothing. No money words, no amount held, no role or access, no other person.
// The answers come from the real route (server/identity/standing.js meStandingRoute) behind the real requireAuth
// (server/auth/session.js), so the level in force is the one the session's signed token carries: a promotion or a
// sanction not yet in the session is said as pending, and a renewal brings it in.
//   node test/my-standing-card.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jwt = require('jsonwebtoken');
const standingMod = require('../server/identity/standing');
const { createStanding, meStandingRoute } = standingMod;
const { makeRequireAuth } = require('../server/auth/session');
const { signToken } = require('../server/auth/routes');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'my.html'), 'utf8');
const JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'standing.js'), 'utf8');
const PROFILE = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'my', 'profile.js'), 'utf8');

assert.match(HTML, /<section class="card" id="standing-card" aria-labelledby="standing-title" hidden>/, 'the card, hidden until it loads');
assert.ok(HTML.indexOf('id="account-id-card"') < HTML.indexOf('id="standing-card"'), 'after the account ID');
// Account › Standing and account ID (ask 152): the two cards are one part of the Account tab.
const part = HTML.slice(HTML.indexOf('id="sec-standing" data-my-tab="account"'), HTML.indexOf('id="sec-export"'));
assert.ok(part.includes('id="account-id-card"') && part.includes('id="standing-card"'), 'in Account, beside the account ID');
assert.ok(HTML.includes('<script src="/js/my/standing.js" defer></script>'), 'its script');
assert.match(PROFILE, /startUsernameEditor\(data\.user\);\s*myPageReads = Promise\.allSettled\(\[\s*loadStanding\(\),/, 'started for a signed-in person only');
const fixed = HTML.slice(HTML.indexOf('id="standing-card"'), HTML.indexOf('id="sec-export"'));
assert.match(fixed, /file size, disk space, how many things run at once, and limits for apps, services and people who are not signed in/, 'what never scales');
assert.match(fixed, /not what you may do/, 'a level is not access');
assert.match(fixed, /scales your limits by the level your session carries/, 'the session\'s level is the one in force');
assert.match(fixed, /A site may also cap a limit that grows/, 'a capped limit is not the full multiple');

class Node {
    constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.className = ''; this.hidden = false; this._text = ''; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? Object.assign(new Node('#text'), { _text: k }) : k); }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(''); }
    set textContent(v) { this._text = String(v); this.children = []; }
}

function page({ anon = false, answer } = {}) {
    const ids = { 'standing-card': Object.assign(new Node('section'), { hidden: true }), 'standing-body': new Node('div') };
    const asked = [];
    const sandbox = {
        document: { getElementById: (id) => ids[id] || null, createElement: (t) => new Node(t) },
        Number, String, Array, Object,
        isAnonSession: () => anon,
        apiFetch: async (p, o) => { asked.push([p, o]); if (answer instanceof Error) throw answer; return answer; },
    };
    vm.runInNewContext(JS, sandbox);
    return { card: ids['standing-card'], body: ids['standing-body'], asked, sandbox };
}
const lines = (body) => body.children.map((c) => c.textContent);

(async () => {
    // A person, the standing that computes their level, and the session guard that signs it into their token.
    const now = Date.now();
    const KEY = 'standing-card-test-key';
    const config = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    let sanctions = 0;
    let held = { opencoins: 0, vibesValue: 0, vibesShown: 0 };
    let row = null;
    // No session here was signed out of (ended_sessions has no row).
    const db = { prepare: (sql) => ({ get: async () => (/FROM users/.test(sql) ? row
        : /ended_sessions/.test(sql) ? undefined
        : /moderation_audit/.test(sql) ? { n: sanctions } : { n: 0, balance: 0 }) }) };
    const s = createStanding({ db, now: () => now, holdings: async () => held, log: null });
    standingMod.setShared(s);   // the token signer's standing (server/index.js)
    const person = (o) => ({ id: 1, username: 'standing', subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', role: 'user', is_banned: 0,
        email_verified: 1, created_at: new Date(now - 5 * 86400000).toISOString(), token_valid_after: null, ...o });
    const requireAuth = makeRequireAuth(async () => ({ db, publicKey: KEY, config }), signToken);
    const route = meStandingRoute({ db, standing: s, readVibesImpl: async () => {} });
    // A session token as an older sign-in left it: its own stn (or none), its own age.
    const session = ({ stn, ageS = 60, claims = {} } = {}) => {
        const iat = Math.floor(now / 1000) - ageS;
        return jwt.sign({ sub: row.id, id: row.id, subject_id: row.subject_id, username: row.username, role: row.role, ...(stn === undefined ? {} : { stn }), iat, exp: iat + 3600, ...claims },
            KEY, { algorithm: 'HS256', issuer: config.jwt.issuer });
    };
    // GET /api/v1/me/standing through requireAuth, as /my's apiFetch sends it.
    async function ask(token) {
        const req = { headers: { authorization: `Bearer ${token}` }, cookies: {}, app: { locals: { privateKey: KEY } } };
        const res = { statusCode: 200, headers: {}, body: undefined,
            set(k, v) { if (typeof k === 'object') Object.assign(this.headers, k); else this.headers[k.toLowerCase()] = v; return this; },
            cookie() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        let passed = false;
        await requireAuth(req, res, () => { passed = true; });
        assert.ok(passed, JSON.stringify(res.body));
        await route(req, res);
        assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
        assert.strictEqual(res.headers['cache-control'], 'private, no-store');
        return { body: JSON.parse(JSON.stringify(res.body)), renewed: res.headers['x-ov-token'] || null };
    }
    async function shown(answer) {
        const p = page({ answer });
        await p.sandbox.loadStanding();
        assert.deepStrictEqual(p.asked.map((a) => a[0]), ['/api/v1/me/standing'], 'only their own standing, nothing else asked');
        assert.strictEqual(p.asked[0][1], undefined, 'a plain read');
        assert.strictEqual(p.card.hidden, false);
        return p;
    }

    // In force and fresh agree: one line, the level the session carries.
    row = person();
    let a = await ask(session({ stn: 2 }));
    assert.deepStrictEqual([a.body.level, a.body.in_force], [2, { level: 2, name: 'Member', factor: 2 }]);
    let p = await shown(a.body);
    assert.strictEqual(lines(p.body)[0], 'In force now: Member. Your limits that grow with standing are up to 2 times what a new account gets.');
    assert.deepStrictEqual(p.body.children[1].children.map((c) => c.textContent), ['a verified member'], 'why');
    assert.strictEqual(lines(p.body)[2], 'To become a Regular: go live once, add a passkey (it counts once the account is a week old, in 2 days), hold any Vibes, hold 1,000 OpenCoins or stay 25 more days, until the account is 30 days old.', 'what raises it, from the steps');
    assert.strictEqual(lines(p.body).length, 3);

    // (1) What is held and a role are never drawn: not the amount, not "staff" or "streamer".
    held = { opencoins: 1500, vibesValue: 12, vibesShown: 12 };
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5A', role: 'streamer' });
    a = await ask(session({ stn: 4 }));
    p = await shown(a.body);
    assert.deepStrictEqual(p.body.children[1].children.map((c) => c.textContent),
        ['a verified member', 'raised by OpenVibe for this account', 'holds Vibes', 'holds OpenCoins']);
    assert.ok(!/\d,?\d\d\d|\b12\b|staff|streamer|admin|moderator/i.test(p.body.textContent), p.body.textContent);
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5B', role: 'admin' });
    a = await ask(session({ stn: 4 }));
    p = await shown(a.body);
    assert.deepStrictEqual(p.body.children[1].children.map((c) => c.textContent), ['raised by OpenVibe for this account']);
    assert.ok(!/staff|admin/i.test(p.body.textContent), p.body.textContent);
    assert.strictEqual(lines(p.body).at(-1), 'This is the top level.');
    // An answer that still carries amounts or a role in its free words draws only from the codes.
    p = await shown({ ...a.body, reasons: ['OpenVibe staff', 'holds 1,500 OpenCoins'] });
    assert.ok(!/staff|1,500/.test(p.body.textContent), p.body.textContent);
    held = { opencoins: 0, vibesValue: 0, vibesShown: 0 };

    // (2) A promotion not yet in the session: Member is in force, Regular is pending until the session refreshes.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5E', created_at: new Date(now - 40 * 86400000).toISOString() });
    a = await ask(session({ stn: 2 }));
    assert.strictEqual(a.renewed, null, 'a young session is not renewed');
    assert.deepStrictEqual([a.body.level, a.body.in_force.level], [3, 2]);
    p = await shown(a.body);
    assert.strictEqual(lines(p.body)[0], 'In force now: Member. Your limits that grow with standing are up to 2 times what a new account gets.');
    assert.strictEqual(lines(p.body)[1], 'Your standing is now Regular (limits that grow with standing are up to 4 times what a new account gets). It applies on each site once your session there refreshes; until then the level above is the one in force.');
    // The session refresh (requireAuth's renewal past half its life) signs the new level in; the card then says one level.
    a = await ask(session({ stn: 2, ageS: 2400 }));
    assert.ok(a.renewed, 'renewed');
    assert.strictEqual(jwt.decode(a.renewed).stn, 3, 'the renewed session carries the fresh level');
    assert.deepStrictEqual([a.body.level, a.body.in_force.level], [3, 3], 'in force is the renewed session\'s');
    p = await shown(a.body);
    assert.strictEqual(lines(p.body)[0], 'In force now: Regular. Your limits that grow with standing are up to 4 times what a new account gets.');
    assert.ok(!/Your standing is now/.test(p.body.textContent));

    // A sanction not yet in the session: Regular is still in force, Limited is pending; neither is passed off as the other.
    sanctions = 1;
    a = await ask(session({ stn: 3 }));
    assert.deepStrictEqual([a.body.level, a.body.in_force.level], [0, 3]);
    p = await shown(a.body);
    assert.strictEqual(lines(p.body)[0], 'In force now: Regular. Your limits that grow with standing are up to 4 times what a new account gets.');
    assert.match(lines(p.body)[1], /^Your standing is now Limited \(limits that grow with standing are half of what a new account gets\)\. It applies on each site once your session there refreshes/);
    assert.match(p.body.textContent, /1 sanction in the last 90 days/);
    assert.match(p.body.textContent, /lifts by itself 90 days after the last one/);
    sanctions = 0;

    // An older session with no stn is New wherever the sites read it, so New is in force.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5F' });
    a = await ask(session({}));
    assert.deepStrictEqual(a.body.in_force, { level: 1, name: 'New', factor: 1 });
    p = await shown(a.body);
    assert.strictEqual(lines(p.body)[0], 'In force now: New. Your limits that grow with standing are the same as a new account gets.');
    assert.match(lines(p.body)[1], /^Your standing is now Member/);
    standingMod.setShared(null);

    // (Review of #1591, 2) Vibes are read with the verified session this request ends with: after a renewal the request's
    // header still carries the expired token Billing refuses, and a page-cookie session has no header at all. What
    // could not be read is said, and never lowers the level.
    let billingUp = true;
    const billingAsked = [];
    const billing = async (url, o) => {
        const bearer = String(o.headers.authorization || '').replace(/^Bearer\s+/i, '');
        billingAsked.push(bearer);
        if (!billingUp) throw new Error('billing away');
        try { jwt.verify(bearer, KEY, { algorithms: ['HS256'], issuer: config.jwt.issuer }); } catch { return { ok: false, status: 401, json: async () => ({}) }; }
        return { ok: true, json: async () => ({ credit: 1500, bits_per_usd: 100, scale: 2 }) };
    };
    const sv = createStanding({ db, now: () => now, log: null });   // the real holdings: the ledger and the Vibes read
    standingMod.setShared(sv);
    const routeV = meStandingRoute({ db, standing: sv, readVibesImpl: (sub, auth) => standingMod.readVibes(sub, auth, { billingUrl: 'http://billing.test', fetchImpl: billing }) });
    async function askV(req) {
        Object.assign(req, { cookies: req.cookies || {}, app: { locals: { privateKey: KEY } } });
        const res = { statusCode: 200, headers: {}, set(k, v) { if (typeof k === 'object') Object.assign(this.headers, k); else this.headers[k.toLowerCase()] = v; return this; },
            cookie() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        let passed = false;
        await requireAuth(req, res, () => { passed = true; });
        assert.ok(passed, JSON.stringify(res.body));
        await routeV(req, res);
        assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
        return { body: JSON.parse(JSON.stringify(res.body)), renewed: res.headers['x-ov-token'] || null };
    }
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5G' });
    const expired = session({ stn: 2, ageS: 4000 });   // past its exp, within the renewal grace
    a = await askV({ headers: { authorization: `Bearer ${expired}` } });
    assert.ok(a.renewed, 'renewed');
    assert.strictEqual(billingAsked.at(-1), a.renewed, 'Billing is asked with the renewed session, not the expired header');
    assert.deepStrictEqual([a.body.level, a.body.name, a.body.holdings], [4, 'Trusted', undefined], JSON.stringify(a.body));
    // A page-cookie session (no Authorization header) reads them too.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5H' });
    const cookieSession = session({ stn: 2 });
    a = await askV({ headers: {}, cookies: { ov_token: cookieSession } });
    assert.strictEqual(billingAsked.at(-1), cookieSession);
    assert.deepStrictEqual([a.body.level, a.body.holdings], [4, undefined], JSON.stringify(a.body));
    // Billing away: the level confirmed before stands, and the card says what could not be checked.
    billingUp = false;
    a = await askV({ headers: { authorization: `Bearer ${session({ stn: 4 })}` } });
    assert.deepStrictEqual([a.body.level, a.body.holdings], [4, undefined], 'this week\'s reading stands');
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5J' });
    a = await askV({ headers: { authorization: `Bearer ${session({ stn: 2 })}` } });
    assert.deepStrictEqual([a.body.level, a.body.holdings], [2, 'unavailable'], 'never read: unavailable, not a confirmed none');
    p = await shown(a.body);
    assert.ok(lines(p.body).includes('What you hold could not be checked right now. It is not counted as none: your standing is never lowered for it, and it may rise once it can be checked.'), lines(p.body).join('\n'));
    billingUp = true;
    p = await shown({ ...a.body, holdings: undefined });
    assert.ok(!/could not be checked/.test(p.body.textContent), 'said only when it is so');
    standingMod.setShared(null);

    // (Review of #1591, 3) cold-renewal-and-per-source-zero-outage-both-orders.
    // A cold start (a restart: no look cached, no Vibes reading kept) and a session renewal: the renewed token carries
    // the standing read now, not the account's own fields alone; a sanction found now is carried, not masked.
    async function through(st, token, dbx = db) {
        const req = { headers: { authorization: `Bearer ${token}` }, cookies: {}, app: { locals: { privateKey: KEY } } };
        const res = { statusCode: 200, headers: {}, set(k, v) { if (typeof k === 'object') Object.assign(this.headers, k); else this.headers[k.toLowerCase()] = v; return this; },
            cookie() { return this; }, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
        let passed = false;
        await makeRequireAuth(async () => ({ db: dbx, publicKey: KEY, config }), signToken)(req, res, () => { passed = true; });
        assert.ok(passed, JSON.stringify(res.body));
        const renewed = res.headers['x-ov-token'] || null;
        const claims = renewed ? jwt.decode(renewed) : null;
        await meStandingRoute({ db: dbx, standing: st, readVibesImpl: async () => false })(req, res);
        assert.strictEqual(res.statusCode, 200, JSON.stringify(res.body));
        return { body: JSON.parse(JSON.stringify(res.body)), renewed, claims };
    }
    const DAY = 86400000;
    const wentLive = { prepare: (sql) => (/feed_items/.test(sql) ? { get: async () => ({ rec: 1, st: 1 }) } : db.prepare(sql)) };
    let heldC = { opencoins: 0, vibesValue: 0, vibesShown: 0 };
    const cold = (dbx = db) => { const st = createStanding({ db: dbx, now: () => now, holdings: async () => heldC, log: null }); standingMod.setShared(st); return st; };
    // Unchanged, verified by what is read now (went live once): still a Regular after the renewal.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S01' });
    let st = cold(wentLive);
    a = await through(st, session({ stn: 3, ageS: 4000 }), wentLive);
    assert.ok(a.renewed, 'renewed');
    assert.strictEqual(a.claims.stn, 3, 'a cold renewal keeps the level what is read now gives');
    assert.deepStrictEqual([a.body.level, a.body.in_force.level], [3, 3]);
    // A sanction since: the cold renewal carries Limited, not the session's Regular.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S02' });
    st = cold(wentLive);
    sanctions = 1;
    a = await through(st, session({ stn: 3, ageS: 4000 }), wentLive);
    sanctions = 0;
    assert.strictEqual(a.claims.stn, 0, 'a demotion is carried, not masked');
    assert.deepStrictEqual([a.body.level, a.body.in_force.level], [0, 0]);
    // Vibes not read since the restart: the session's level stands for them, a week from when it was read, and says so.
    heldC = { opencoins: 0, vibesValue: null, vibesShown: null };
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S03' });
    st = cold();
    const readAt = Math.floor((now - 6 * DAY) / 1000);
    a = await through(st, session({ stn: 4, ageS: 4000, claims: { stn_at: readAt } }));
    assert.strictEqual(a.claims.stn, 4, 'what cannot be read is not none: the verified session\'s level stands');
    assert.strictEqual(a.claims.stn_at, readAt, 'kept from when it was read, not from the renewal');
    assert.deepStrictEqual([a.body.level, a.body.holdings, a.body.in_force.level], [4, 'unavailable', 4]);
    p = await shown(a.body);
    assert.ok(p.body.children[1].children.map((c) => c.textContent).includes('kept from your last check, while what you hold cannot be checked'), p.body.textContent);
    assert.ok(/could not be checked right now/.test(p.body.textContent));
    // Read more than a week ago: not kept.
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S04' });
    st = cold();
    a = await through(st, session({ stn: 4, ageS: 4000, claims: { stn_at: Math.floor((now - 8 * DAY) / 1000) } }));
    assert.deepStrictEqual([a.claims.stn, a.body.level], [2, 2], 'a week after it was read, it lapses');
    // OpenCoins unknown can explain Regular, never Trusted; a confirmed zero of both explains nothing.
    heldC = { opencoins: null, vibesValue: 0, vibesShown: 0 };
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S05' });
    st = cold();
    a = await through(st, session({ stn: 4, ageS: 4000 }));
    assert.deepStrictEqual([a.claims.stn, a.body.level], [3, 3]);
    heldC = { opencoins: 0, vibesValue: 0, vibesShown: 0 };
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S06' });
    st = cold();
    a = await through(st, session({ stn: 4, ageS: 4000 }));
    assert.deepStrictEqual([a.claims.stn, a.body.level, a.body.holdings], [2, 2, undefined], 'everything read: a demotion is not masked');
    // A role changed since the session was signed: its level is no evidence.
    heldC = { opencoins: 0, vibesValue: null, vibesShown: null };
    row = person({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8S07' });
    st = cold();
    a = await through(st, session({ stn: 3, ageS: 4000, claims: { role: 'streamer' } }));
    assert.deepStrictEqual([a.claims.stn, a.body.level], [2, 2]);

    // Each source of what is held on its own: an outage of one keeps that source's last reading, never the last level;
    // a confirmed zero of the other lowers it; reading again recovers. Both orders, through the route and the token.
    let heldP = null;
    const ps = createStanding({ db, now: () => now, holdings: async () => heldP, log: null });
    standingMod.setShared(ps);
    const step = async (sub, h, want, label) => {
        heldP = h;
        row = person({ subject_id: sub });
        const r = await through(ps, session({ stn: 2 }));
        assert.deepStrictEqual([r.body.level, r.body.holdings], want, `${label}: ${JSON.stringify(r.body)}`);
        assert.strictEqual(ps.levelFor(row), want[0], `${label}: the token's level`);
        return r;
    };
    const C = (n) => n;   // OpenCoins held
    // OpenCoins first: their reading stands while the ledger is away; Vibes confirmed zero meanwhile lowers nothing more.
    let sub = 'usr_01KKT9AC60KM7CRTB3WN1Z8S10';
    await step(sub, { opencoins: C(1500), vibesValue: null }, [3, 'unavailable'], 'OpenCoins read, Vibes never');
    await step(sub, { opencoins: null, vibesValue: 0 }, [3, 'unavailable'], 'ledger away: its last reading stands');
    await step(sub, { opencoins: C(0), vibesValue: null }, [2, 'unavailable'], 'OpenCoins confirmed zero while Vibes are away');
    await step(sub, { opencoins: C(1500), vibesValue: 0 }, [3, undefined], 'recovered');
    sub = 'usr_01KKT9AC60KM7CRTB3WN1Z8S11';
    await step(sub, { opencoins: C(1500), vibesValue: 0 }, [3, undefined], 'both read');
    await step(sub, { opencoins: C(0), vibesValue: null }, [2, 'unavailable'], 'a confirmed zero is not masked by the other source being away');
    await step(sub, { opencoins: C(1500), vibesValue: null }, [3, 'unavailable'], 'recovered while Vibes are away');
    // Vibes first, the other order.
    sub = 'usr_01KKT9AC60KM7CRTB3WN1Z8S12';
    await step(sub, { opencoins: null, vibesValue: 12 }, [4, undefined], 'Vibes read, ledger never');
    await step(sub, { opencoins: C(0), vibesValue: null }, [4, 'unavailable'], 'Vibes away: their last reading stands');
    await step(sub, { opencoins: null, vibesValue: 0 }, [2, 'unavailable'], 'Vibes confirmed zero while the ledger is away');
    await step(sub, { opencoins: C(0), vibesValue: 12 }, [4, undefined], 'recovered');
    sub = 'usr_01KKT9AC60KM7CRTB3WN1Z8S13';
    await step(sub, { opencoins: C(0), vibesValue: 12 }, [4, undefined], 'both read');
    await step(sub, { opencoins: null, vibesValue: 0 }, [2, 'unavailable'], 'a confirmed zero of Vibes is not masked by the ledger being away');
    await step(sub, { opencoins: null, vibesValue: 12 }, [4, undefined], 'recovered while the ledger is away (at the top by what is read now)');
    // The renewed token carries the per-source level too.
    heldP = { opencoins: null, vibesValue: 0 };
    a = await through(ps, session({ stn: 4, ageS: 4000 }));
    assert.deepStrictEqual([a.claims.stn, a.body.level], [2, 2], 'a renewal after a confirmed zero carries the lower level');
    standingMod.setShared(null);

    // (3) Unknown answers and errors: no level, no factor and no name guessed, the limits left as they are.
    const unavailable = 'Your standing is not available right now. Your limits stay as they are.';
    const member = { level: 2, name: 'Member', factor: 2, why: [{ code: 'member' }], in_force: { level: 2, name: 'Member', factor: 2 },
        steps: { to: 3, mode: 'any', steps: [{ code: 'go_live', n: 1 }, { code: 'regular_wait', n: 25 }] } };
    for (const answer of [{}, null, { level: 7, name: 'Gold', factor: 16 }, { ...member, factor: 16 }, { ...member, level: '2' },
        { ...member, name: '' }, { ...member, name: 'Trusted' }, { ...member, factor: '2' }, { ...member, factor: [2] }, { ...member, level: 2.0001 },
        new Error('503')]) {
        p = await shown(answer);
        assert.deepStrictEqual(lines(p.body), [unavailable], JSON.stringify(answer && answer.message || answer));
    }
    // Missing or malformed guidance below the top level is not the top level, and the server's free words are never drawn.
    for (const steps of [undefined, null, '', 7, [], {}, { to: 3, mode: 'any', steps: [] }, { to: 2, mode: 'any', steps: member.steps.steps },
        { to: 5, mode: 'any', steps: member.steps.steps }, { to: '3', mode: 'any', steps: member.steps.steps }, { to: null, mode: 'any', steps: member.steps.steps },
        { to: 3, mode: 'some', steps: member.steps.steps }, { to: 3, mode: 'any', steps: [{ code: 'buy_more' }, { code: 'go_live', n: 0 }] }]) {
        p = await shown({ ...member, steps, next: 'Add a passkey now to become a Regular.' });
        assert.ok(!/top level|Add a passkey now/.test(p.body.textContent), p.body.textContent);
        assert.strictEqual(lines(p.body).at(-1), 'What raises your standing is not available right now.', JSON.stringify(steps));
    }
    p = await shown({ ...member, level: 4, name: 'Trusted', factor: 8, steps: null, in_force: { level: 4, name: 'Trusted', factor: 8 } });
    assert.strictEqual(lines(p.body).at(-1), 'This is the top level.');
    // A missing or malformed level in force is said, never assumed to be the fresh one.
    for (const in_force of [undefined, null, {}, { level: 3, name: 'Member', factor: 2 }, { level: 2, name: 'Member', factor: '2' }]) {
        p = await shown({ ...member, in_force });
        assert.strictEqual(lines(p.body)[0], 'Your standing is now Member (limits that grow with standing are up to 2 times what a new account gets).');
        assert.strictEqual(lines(p.body)[1], 'Which level your current session carries is not available right now, so the limits in force may differ.');
        assert.ok(!/In force now/.test(p.body.textContent));
    }
    // Missing, unknown or malformed reasons: what is known is drawn, the rest said to be not available.
    p = await shown({ ...member, why: undefined });
    assert.ok(lines(p.body).includes('Why is not available right now.'));
    p = await shown({ ...member, why: [{ code: 'member' }, { code: 'holds_1500' }, { code: 'went_live', n: -1 }, 'x', null] });
    assert.deepStrictEqual(p.body.children[1].children.map((c) => c.textContent), ['a verified member']);
    assert.ok(lines(p.body).includes('Some of why is not available right now.'));
    assert.ok(!/1500|-1/.test(p.body.textContent));

    // Free words and a stray field (a balance, someone else) are never drawn; malformed steps are dropped and said.
    p = await shown({ ...member, next: '<b>x</b> hold 999 Vibes', balance: 999, subject_id: 'usr_other', email: 'x@example.test' });
    assert.strictEqual(lines(p.body).at(-1), 'To become a Regular: go live once or stay 25 more days, until the account is 30 days old.');
    assert.ok(!/999|usr_other|example|<b>/.test(p.body.textContent), 'only the level, why and the steps');
    p = await shown({ ...member, steps: { to: 3, mode: 'any', steps: [{ code: 'go_live', n: 1 }, { code: 'holds_1500' }, { code: 'regular_wait', n: -1 }, { code: 'vibes_worth', n: 'lots' }] } });
    assert.deepStrictEqual(lines(p.body).slice(-2), ['To become a Regular: go live once.', 'Some of what raises your standing is not available right now.']);
    assert.ok(!/1500|-1|lots/.test(p.body.textContent));
    // (Review of #1591, 1) Each step from the policy, in this page's words: time-bound ones say how long, Vibes in the
    // wallet's units.
    p = await shown({ ...member, level: 3, name: 'Regular', factor: 4, in_force: { level: 3, name: 'Regular', factor: 4 },
        steps: { to: 4, mode: 'any', steps: [{ code: 'go_live_more', n: 17 }, { code: 'vibes_worth', n: 13.3 }] } });
    assert.strictEqual(lines(p.body).at(-1), 'To become Trusted: go live 17 more times or hold 13.3 Vibes.');
    p = await shown({ ...member, level: 3, name: 'Regular', factor: 4, in_force: { level: 3, name: 'Regular', factor: 4 },
        steps: { to: 4, mode: 'any', steps: [{ code: 'go_live', n: 20 }, { code: 'vibes_worth' }] } });
    assert.strictEqual(lines(p.body).at(-1), 'To become Trusted: go live 20 times in all or hold enough Vibes (how many is not available right now).');
    p = await shown({ ...member, level: 1, name: 'New', factor: 1, in_force: { level: 1, name: 'New', factor: 1 },
        steps: { to: 2, mode: 'all', steps: [{ code: 'verify_email' }, { code: 'member_wait', n: 1 }] } });
    assert.strictEqual(lines(p.body).at(-1), 'To become a Member: verify your email and wait 1 more day, until the account is three days old.');
    p = await shown({ ...member, steps: { to: 3, mode: 'any', steps: [{ code: 'passkey_wait', n: 2 }, { code: 'passkey_add_wait', n: 3 }, { code: 'passkey_add' }] } });
    assert.strictEqual(lines(p.body).at(-1), 'To become a Regular: wait 2 days for your passkey to count, once the account is a week old, add a passkey (it counts once the account is a week old, in 3 days) or add a passkey.');
    p = await shown({ level: 0, name: 'Limited', factor: 0.5, why: [{ code: 'banned' }], in_force: { level: 0, name: 'Limited', factor: 0.5 },
        steps: { to: null, mode: 'all', steps: [{ code: 'ban_lifted' }] } });
    assert.strictEqual(lines(p.body).at(-1), 'A ban limits the account until OpenVibe lifts it.');
    p = await shown({ level: 0, name: 'Limited', factor: 0.5, why: [{ code: 'sanctions', n: 1 }], in_force: { level: 0, name: 'Limited', factor: 0.5 },
        steps: { to: 3, mode: 'all', steps: [{ code: 'ban_lifted' }] } });
    assert.strictEqual(lines(p.body).at(-1), 'What raises your standing is not available right now.', 'a Limited account has no level to become');
    assert.ok(!/\$(?!\{)|dollar|money|cash|admin|role/i.test(JS.replace(/\/\*[\s\S]*?\*\//, '') + fixed.replace(/<[^>]*>/g, ' ')), 'no money or role words');

    // An anonymous session asks nothing and shows nothing.
    p = page({ anon: true, answer: member });
    await p.sandbox.loadStanding();
    assert.strictEqual(p.asked.length, 0);
    assert.strictEqual(p.card.hidden, true);

    console.log('my-standing-card: all passed');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
