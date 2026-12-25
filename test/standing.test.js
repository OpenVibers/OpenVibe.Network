'use strict';
// A person's standing (12-11; the owner: "give them higher limits … if they're a more active user … they have more
// OpenCoins, or they have Vibes, or they go live … and also other abuse prevention"): one level from what the network
// knows, in the session token for every site.
const assert = require('assert');
const { getDb } = require('../server/db/database');
const { createStanding, LEVELS } = require('../server/identity/standing');

(async () => {
    const db = getDb();
    const now = Date.parse('2026-12-11T12:00:00Z');
    const day = 86400000;
    const ago = (d) => new Date(now - d * day).toISOString();
    const user = (o) => ({ id: 1, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P56', role: 'user', is_banned: 0, email_verified: 1, created_at: ago(40), ...o });
    let bal = null;
    const s = createStanding({ db, now: () => now, holdings: async () => bal, log: null });

    assert.deepStrictEqual(LEVELS.map((l) => l.factor), [0.5, 1, 2, 4, 8]);
    assert.strictEqual(s.base(user({ is_banned: 1 })).level, 0, 'banned');
    assert.strictEqual(s.base(user({ role: 'admin' })).level, 4, 'staff');
    assert.strictEqual(s.base(user({ email_verified: 0 })).level, 1, 'not verified');
    assert.strictEqual(s.base(user({ created_at: ago(1) })).level, 1, 'a day old');
    assert.strictEqual(s.base(user({ created_at: ago(5) })).level, 2, 'a verified member');
    assert.strictEqual(s.base(user({ created_at: ago(40) })).level, 3, 'thirty days');
    assert.strictEqual(s.base(user({ created_at: ago(5), role: 'streamer' })).level, 3, 'a streamer');

    // Vibes and OpenCoins: Vibes worth 10 at par is Trusted, 1,000 OpenCoins a Regular; no money words, and never the
    // amount held (review of #1591: the reasons said "holds 12 Vibes", "holds 1,500 OpenCoins").
    bal = { vibesValue: 12, vibesShown: 12, opencoins: 0 };
    let v = await s.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P57', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name, v.factor], [4, 'Trusted', 8]);
    assert.deepStrictEqual(v.reasons, ['a verified member', 'holds Vibes'], JSON.stringify(v.reasons));
    assert.deepStrictEqual(v.why, [{ code: 'member' }, { code: 'vibes' }]);
    assert.ok(!/\$|dollar|cash|money/i.test(JSON.stringify(v)), 'Vibes are credits, never money words');
    assert.ok(!/12/.test(JSON.stringify(v)), 'no amount held');
    bal = { vibesValue: 0, vibesShown: 0, opencoins: 1500 };
    v = await s.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P58', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name], [3, 'Regular']);
    assert.deepStrictEqual(v.reasons, ['a verified member', 'holds OpenCoins']);
    assert.ok(!/1,?500/.test(JSON.stringify(v)), 'no amount held');
    bal = null;

    // A role is never a reason: staff and streamers are "raised by OpenVibe", not named.
    v = await s.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5C', role: 'admin' }));
    assert.deepStrictEqual([v.level, v.reasons, v.why], [4, ['raised by OpenVibe for this account'], [{ code: 'set_by_openvibe' }]]);
    v = await s.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5D', role: 'streamer', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.reasons], [3, ['a verified member', 'raised by OpenVibe for this account']]);
    for (const r of [user({ role: 'admin' }), user({ role: 'streamer' })]) {
        assert.ok(!/staff|admin|streamer|moderator|role/i.test(JSON.stringify(s.base(r))), JSON.stringify(s.base(r)));
    }

    // The default holdings: OpenCoins from the ledger, Vibes from the person's own reading (Billing's answer, scale 2).
    const { noteVibes, readVibes } = require('../server/identity/standing');
    const dflt = createStanding({ db, now: () => now, log: null });
    noteVibes('usr_01KKT9AC60KM7CRTB3WN1Z8P5A', { credit: 1500, bits_per_usd: 100, scale: 2 });
    v = await dflt.view(user({ id: 999999, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5A', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name], [4, 'Trusted'], JSON.stringify(v));
    assert.ok(v.reasons.includes('holds Vibes') && !/15/.test(JSON.stringify(v)), JSON.stringify(v.reasons));
    // readVibes sends only the person's own token to Billing's person route.
    let asked = null;
    await readVibes('usr_01KKT9AC60KM7CRTB3WN1Z8P5B', 'Bearer person-token', { billingUrl: 'http://billing.test', fetchImpl: async (url, o) => {
        asked = { url, auth: o.headers.authorization };
        return { ok: true, json: async () => ({ credit: 500, bits_per_usd: 100, scale: 2 }) };
    } });
    assert.deepStrictEqual(asked, { url: 'http://billing.test/api/me/vibes', auth: 'Bearer person-token' });
    v = await dflt.view(user({ id: 999998, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8P5B', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name], [3, 'Regular'], 'some Vibes: a Regular');

    // Going live raises it; twenty go-lives make Trusted.
    const store = require('../server/feed/store');
    const sub = 'usr_01KKT9AC60KM7CRTB3WN1Z8P59';
    for (let i = 0; i < 20; i++) {
        await store.upsertItem(db, { source_service: 'live', source_type: 'stream', source_id: `st-standing-${i}`, kind: 'live', title: `Live ${i}`,
            url: `https://openvibe.live/@x/${i}`, site: 'live', site_name: 'Live', actor_subject: sub, origin: 'user', visibility: 'public', counts: {} });
    }
    v = await s.view(user({ subject_id: sub, created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name], [4, 'Trusted'], JSON.stringify(v));
    assert.ok(v.reasons.includes('went live 20 times'));

    // A sanction in the last 90 days: Limited, whatever else (abuse prevention).
    await db.prepare(`INSERT INTO moderation_audit (event_id, service, action, actor_subject, target_type, target_subject, occurred_at, recorded_at)
        VALUES ('evt_standing_1', 'live', 'site_ban', 'usr_mod', 'user', ?, ?, ?)`).run(sub, ago(10), ago(10));
    v = await s.view(user({ subject_id: sub, created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.name, v.factor], [0, 'Limited', 0.5]);
    assert.ok(/90 days/.test(v.next));

    // The token reads the level without waiting: the account's own fields first, the computed level once it is in.
    const fresh = createStanding({ db, now: () => now, log: null });
    const u = user({ subject_id: sub, created_at: ago(5) });
    assert.strictEqual(fresh.levelFor(u), 2, 'before the look: what the account says');
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(fresh.levelFor(u), 0, 'after it: the sanction counts');

    // In force: the level the session token carries, read as the sites read it (openvibe-sdk/standing): a token
    // without stn is New; no claims, nothing claimed.
    const { inForce } = require('../server/identity/standing');
    assert.deepStrictEqual(inForce({ sub: 1, stn: 3 }, u), { level: 3, name: 'Regular', factor: 4 });
    assert.deepStrictEqual(inForce({ sub: 1, stn: 0 }, u), { level: 0, name: 'Limited', factor: 0.5 });
    assert.deepStrictEqual(inForce({ sub: 1 }, u), { level: 1, name: 'New', factor: 1 }, 'an older token: New');
    assert.strictEqual(inForce(null, u), null);

    // (Review of #1591, 1) The way up comes from the policy, for this account: a step that needs time says how long,
    // and Vibes are asked by value at par, said in the units the person's own wallet shows. Never an amount or a role.
    const zero = { opencoins: 0, vibesValue: 0, vibesShown: 0 };
    let hold = zero;
    const withPasskey = (n) => ({ prepare: (sql) => (/user_passkeys/.test(sql) ? { get: async () => ({ n }) } : db.prepare(sql)) });
    const g = createStanding({ db: withPasskey(0), now: () => now, holdings: async () => hold, log: null });
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q01', created_at: ago(5) }));
    assert.strictEqual(v.level, 2);
    assert.deepStrictEqual(v.steps, { to: 3, mode: 'any', steps: [{ code: 'go_live', n: 1 }, { code: 'passkey_add_wait', n: 2 },
        { code: 'vibes_any' }, { code: 'opencoins', n: 1000 }, { code: 'regular_wait', n: 25 }] }, JSON.stringify(v.steps));
    assert.strictEqual(v.next, 'To become a Regular: go live once, add a passkey (it counts once the account is a week old, in 2 days), hold any Vibes, hold 1,000 OpenCoins or stay 25 more days, until the account is 30 days old.');
    assert.ok(!/add a passkey(?! \(it counts once)|stay 30 days to/.test(v.next), 'no step promised now that needs time');
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q02', created_at: ago(10) }));
    assert.deepStrictEqual(v.steps.steps[1], { code: 'passkey_add' }, 'a week-old account: a passkey counts at once');
    const g2 = createStanding({ db: withPasskey(1), now: () => now, holdings: async () => hold, log: null });
    v = await g2.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q03', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.steps.steps[1]], [2, { code: 'passkey_wait', n: 2 }], 'a passkey on a young account counts later');
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q04', created_at: ago(1) }));
    assert.deepStrictEqual(v.steps, { to: 2, mode: 'all', steps: [{ code: 'member_wait', n: 2 }] });
    assert.strictEqual(v.next, 'To become a Member: wait 2 more days, until the account is three days old.');
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q05', email_verified: 0, created_at: ago(40) }));
    assert.deepStrictEqual(v.steps, { to: 3, mode: 'all', steps: [{ code: 'verify_email' }] }, 'verified, a 40-day account is a Regular');
    // A ban does not lift by itself; a sanction does, 90 days after the last one.
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q06', is_banned: 1 }));
    assert.deepStrictEqual(v.steps, { to: null, mode: 'all', steps: [{ code: 'ban_lifted' }] });
    assert.ok(!/by itself/.test(v.next), v.next);
    v = await s.view(user({ subject_id: sub, created_at: ago(5) }));
    assert.deepStrictEqual(v.steps, { to: null, mode: 'all', steps: [{ code: 'sanctions_lift', n: 80 }] });
    // Vibes for Trusted: worth 10 at par, said in the wallet's units, and the level counts the same threshold.
    const { STEP } = require('../server/identity/standing');
    const vsub = (k) => `usr_01KKT9AC60KM7CRTB3WN1Z8R0${k}`;
    for (const [k, credit, perPar, scale, shownAt, level] of [[1, 999, 100, 0, 1000, 3], [2, 1000, 100, 0, null, 4], [3, 1329, 133, 2, 13.3, 3],
        [4, 1330, 133, 2, null, 4], [5, 1499, 150, 2, 15, 3], [6, 999, 100, 2, 10, 3]]) {
        noteVibes(vsub(k), { credit, bits_per_usd: perPar, scale });
        v = await dflt.view(user({ id: 999990 + k, subject_id: vsub(k), created_at: ago(5) }));
        assert.strictEqual(v.level, level, `${credit}/${perPar}/${scale}: ${JSON.stringify(v)}`);
        if (shownAt != null) {
            assert.deepStrictEqual(v.steps.steps[1], { code: 'vibes_worth', n: shownAt }, JSON.stringify(v.steps));
            assert.ok(v.next.includes(`hold ${STEP.vibes_worth(shownAt).slice(5)}`), v.next);
            assert.ok(!new RegExp(`\\b${String(credit)}\\b|${String(credit / (scale === 2 ? 100 : 1)).replace('.', '\\.')}\\b`).test(JSON.stringify(v.steps)), 'no amount held');
        }
    }
    hold = { opencoins: 0, vibesValue: 2, vibesShown: 2 };
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q07', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.steps.steps[1]], [3, { code: 'vibes_worth' }], 'no rate known: no number guessed');
    assert.match(v.next, /hold enough Vibes \(how many is not available right now\)/);
    assert.strictEqual(v.next, 'To become Trusted: go live 20 times in all or hold enough Vibes (how many is not available right now).');
    // A streamer's and an OpenCoins holder's way up name neither the role nor the amount.
    hold = { opencoins: 999, vibesValue: 0, vibesShown: 0 };
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q08', created_at: ago(5), role: 'streamer' }));
    assert.ok(!/999|streamer|staff|admin|role/i.test(JSON.stringify([v.steps, v.next])), JSON.stringify(v));
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q09', created_at: ago(5) }));
    assert.ok(!/999/.test(JSON.stringify([v.steps, v.next])), JSON.stringify(v));
    assert.strictEqual((await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0A', role: 'admin' }))).steps, null, 'the top');

    // (Review of #1591, 2) What could not be read is not none: each source keeps its own last reading (for the token
    // too), and the answer says holdings are unavailable; a confirmed zero of either source lowers it (review of #1591,
    // 3: the whole last level used to stand while one source was unread, even after the other was confirmed zero).
    const u2 = user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0B', created_at: ago(5) });
    hold = { opencoins: 0, vibesValue: 12, vibesShown: 12 };
    v = await g.view(u2);
    assert.deepStrictEqual([v.level, v.holdings], [4, undefined]);
    hold = { opencoins: 0, vibesValue: null, vibesShown: null };
    v = await g.view(u2);
    assert.deepStrictEqual([v.level, v.holdings], [4, 'unavailable'], 'Vibes unread: not lowered');
    assert.strictEqual(g.levelFor(u2), 4, 'nor in the token');
    hold = { opencoins: null, vibesValue: 12, vibesShown: 12 };
    assert.deepStrictEqual([(await g.view(u2)).level, (await g.view(u2)).holdings], [4, undefined], 'OpenCoins unread: Trusted by the Vibes read now, nothing to flag');
    hold = { opencoins: null, vibesValue: 0, vibesShown: 0 };
    v = await g.view(u2);
    assert.deepStrictEqual([v.level, v.holdings], [2, 'unavailable'], 'Vibes confirmed zero while OpenCoins are unread: lowered, their last reading was none');
    assert.strictEqual(g.levelFor(u2), 2, 'nor kept in the token');
    hold = zero;
    v = await g.view(u2);
    assert.deepStrictEqual([v.level, v.holdings], [2, undefined], 'a confirmed zero lowers it');
    assert.strictEqual(g.levelFor(u2), 2);
    // No level confirmed before: nothing held is counted, and the answer says it could not be read.
    hold = { opencoins: 0, vibesValue: null, vibesShown: null };
    v = await g.view(user({ subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0C', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.holdings], [2, 'unavailable']);
    // The default holdings: no reading of the person's Vibes, or a ledger error, is unavailable; no wallet row is none.
    const broken = { prepare: (sql) => (/FROM wallets/.test(sql) ? { get: async () => { throw new Error('down'); } } : db.prepare(sql)) };
    const d2 = createStanding({ db: broken, now: () => now, log: null });
    noteVibes('usr_01KKT9AC60KM7CRTB3WN1Z8Q0D', { credit: 0, bits_per_usd: 100, scale: 2 });
    v = await d2.view(user({ id: 999980, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0D', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.holdings], [2, 'unavailable'], 'a ledger error is not none');
    v = await dflt.view(user({ id: 999981, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0D', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.holdings], [2, undefined], 'read: none held, and no wallet');
    v = await dflt.view(user({ id: 999982, subject_id: 'usr_01KKT9AC60KM7CRTB3WN1Z8Q0E', created_at: ago(5) }));
    assert.deepStrictEqual([v.level, v.holdings], [2, 'unavailable'], 'never read: unavailable, not none');
    // readVibes says whether it read: a refusal or an answer without credit is not a reading.
    assert.strictEqual(await readVibes('usr_01KKT9AC60KM7CRTB3WN1Z8Q0F', 'Bearer t', { billingUrl: 'http://b.test', fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }), false);
    assert.strictEqual(await readVibes('usr_01KKT9AC60KM7CRTB3WN1Z8Q0F', 'Bearer t', { billingUrl: 'http://b.test', fetchImpl: async () => ({ ok: true, json: async () => ({ credit: null }) }) }), false);
    assert.strictEqual(await readVibes('usr_01KKT9AC60KM7CRTB3WN1Z8Q0F', 'Bearer t', { billingUrl: 'http://b.test', fetchImpl: async () => ({ ok: true, json: async () => ({ credit: 0 }) }) }), true);

    // (Independent enforcement check of #1591) The session's own stn stands in only for evidence a restart forgot. A
    // level this process read and signed itself is no stand-in for Vibes that were simply never read (most people's
    // case): a confirmed zero of OpenCoins, a passkey removed or go-lives withdrawn lowers the renewed token at once.
    {
        const routes = require('../server/auth/routes');
        const jwt = require('jsonwebtoken');
        const cfg = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
        const { setShared } = require('../server/identity/standing');
        let pk = 0;
        let lives = 0;
        let h = null;
        const fake = { prepare: (sql) => ({ get: async () => (/moderation_audit/.test(sql) ? { n: 0 } : /feed_items/.test(sql) ? { rec: lives, st: lives }
            : /user_passkeys/.test(sql) ? { n: pk } : {}) }) };
        const warm = createStanding({ db: fake, now: () => now, holdings: async () => h, log: null });
        setShared(warm);
        // What a renewal does (server/auth/session.js): a fresh look with the verified claims, then the token signed.
        const renew = async (u, claims) => {
            await require('../server/identity/standing').readyForToken(u, claims);
            return jwt.decode(routes.signToken(u, 'standing-test-key', cfg, { renew: claims }));
        };
        const acct = (k) => ({ ...user({ subject_id: `usr_01KKT9AC60KM7CRTB3WN1Z8T0${k}`, created_at: ago(10) }), username: `standing${k}` });
        // OpenCoins: Regular by 1,500 held, Vibes never read; then spent to a confirmed zero.
        let ua = acct(1);
        h = { opencoins: 1500, vibesValue: null };
        let claims = await renew(ua, { sub: 1, id: 1, role: 'user', stn: 2, iat: Math.floor(now / 1000) - 60 });
        assert.strictEqual(claims.stn, 3, 'Regular by OpenCoins');
        h = { opencoins: 0, vibesValue: null };
        claims = await renew(ua, claims);
        assert.strictEqual(claims.stn, 2, 'OpenCoins confirmed zero: the session this process signed is no stand-in for Vibes never read');
        v = await warm.view(ua, { prior: claims });
        assert.ok(!v.why.some((w) => w.code === 'kept'), JSON.stringify(v.why));
        // A passkey removed.
        ua = acct(2);
        h = { opencoins: 0, vibesValue: null };
        pk = 1;
        claims = await renew(ua, { sub: 1, id: 1, role: 'user', stn: 2, iat: Math.floor(now / 1000) - 60 });
        assert.strictEqual(claims.stn, 3, 'Regular by a passkey');
        pk = 0;
        claims = await renew(ua, claims);
        assert.strictEqual(claims.stn, 2, 'a passkey removed lowers it');
        // Twenty go-lives withdrawn.
        ua = acct(3);
        lives = 20;
        claims = await renew(ua, { sub: 1, id: 1, role: 'user', stn: 2, iat: Math.floor(now / 1000) - 60 });
        assert.strictEqual(claims.stn, 4, 'Trusted by go-lives');
        lives = 0;
        claims = await renew(ua, claims);
        assert.strictEqual(claims.stn, 2, 'go-lives withdrawn lower it');
        assert.strictEqual(warm.levelFor(ua), 2);
        // What a restart forgot still stands: a level read before this process began, for a week from then.
        ua = acct(4);
        h = { opencoins: 0, vibesValue: null };
        const before = Math.floor((now - 2 * day) / 1000);
        claims = await renew(ua, { sub: 1, id: 1, role: 'user', stn: 4, stn_at: before, iat: Math.floor(now / 1000) - 60 });
        assert.deepStrictEqual([claims.stn, claims.stn_at], [4, before], 'a level read before the restart stands for the Vibes it forgot');
        // ...and keeps standing on the next renewal in the same process, from the same reading.
        claims = await renew(ua, claims);
        assert.deepStrictEqual([claims.stn, claims.stn_at], [4, before]);
        setShared(null);
    }

    // (Standing check of #1591, A) A failed evidence query is not none. The moderation log, the go-lives or the
    // passkeys could not be read: a renewal during that kept a sanctioned account as a Regular (×4 on every site), and
    // dropped a Trusted one to Member. The last complete look stands (else the session's own level, for a week from
    // its evidence), and the page is told the standing is unavailable.
    {
        const std = require('../server/identity/standing');
        const routesA = require('../server/auth/routes');
        const jwtA = require('jsonwebtoken');
        const cfgA = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
        const fail = { mod: false, lives: false, pk: false };
        let livesN = 0;
        const flaky = { prepare: (sql) => ({ get: async () => {
            if (/moderation_audit/.test(sql)) { if (fail.mod) throw new Error('statement timeout'); return sanctioned ? { n: 1, last: ago(10) } : { n: 0 }; }
            if (/feed_items/.test(sql)) { if (fail.lives) throw new Error('statement timeout'); return { rec: livesN, st: livesN }; }
            if (/user_passkeys/.test(sql)) { if (fail.pk) throw new Error('statement timeout'); return { n: 0 }; }
            return {};
        } }) };
        let sanctioned = true;
        const st = createStanding({ db: flaky, now: () => now, holdings: async () => ({ opencoins: 0, vibesValue: 0 }), log: null });
        std.setShared(st);
        const renewA = async (u, claims) => { await std.readyForToken(u, claims); return jwtA.decode(routesA.signToken(u, 'standing-test-key', cfgA, { renew: claims })); };
        const acctA = (k, o) => ({ ...user({ subject_id: `usr_01KKT9AC60KM7CRTB3WN1Z8U0${k}`, created_at: ago(40) }), username: `standinga${k}`, ...o });
        const t0 = Math.floor(now / 1000);
        // Sanctioned and seen so: a renewal while the moderation log cannot be read stays Limited.
        let ua = acctA(1);
        let claims = await renewA(ua, { sub: 1, id: 1, role: 'user', stn: 3, iat: t0 - 60 });
        assert.strictEqual(claims.stn, 0, 'a sanction found: Limited');
        fail.mod = true;
        claims = await renewA(ua, claims);
        assert.strictEqual(claims.stn, 0, 'the moderation log unreadable: the sanction is not lifted by an error');
        await assert.rejects(st.view(ua, { prior: claims }), /could not read all of its evidence/, 'the page is told it is unavailable, not a level');
        claims = await renewA(ua, claims);
        assert.strictEqual(claims.stn, 0, 'nor on the next renewal');
        // Cold (a restart: no look here yet): the person's own verified session, Limited, stands; not their fields (3).
        const cold = createStanding({ db: flaky, now: () => now, holdings: async () => ({ opencoins: 0, vibesValue: 0 }), log: null });
        std.setShared(cold);
        ua = acctA(2);
        claims = await renewA(ua, { sub: 1, id: 1, role: 'user', stn: 0, stn_at: t0 - 3600, iat: t0 - 60 });
        assert.strictEqual(claims.stn, 0, 'cold: the session\'s Limited stands while the log cannot be read');
        // ...but only the person's own session, and not past a week from its evidence.
        assert.strictEqual((await renewA(acctA(3), { sub: 2, id: 2, role: 'user', stn: 0, stn_at: t0 - 3600, iat: t0 - 60 })).stn, 3, 'another account\'s token is no evidence');
        assert.strictEqual((await renewA(acctA(4), { sub: 1, id: 1, role: 'user', stn: 0, stn_at: t0 - 8 * 86400, iat: t0 - 60 })).stn, 3, 'a week on, the fields alone');
        // An unverified email now still lowers it: what the account's own fields say is not masked.
        assert.strictEqual((await renewA(acctA(5, { email_verified: 0 }), { sub: 1, id: 1, role: 'user', stn: 3, stn_at: t0 - 3600, iat: t0 - 60 })).stn, 1);
        // The log readable again: the look is complete, and a sanction gone (here: none found) is lifted.
        fail.mod = false;
        sanctioned = false;
        assert.strictEqual((await renewA(acctA(2), claims)).stn, 3, 'readable again: what is read now');
        // Twenty go-lives: a renewal while the feed (or the passkeys) cannot be read keeps Trusted, not Member.
        std.setShared(st);
        const ub = acctA(6, { created_at: ago(10) });
        livesN = 20;
        claims = await renewA(ub, { sub: 1, id: 1, role: 'user', stn: 2, iat: t0 - 60 });
        assert.strictEqual(claims.stn, 4, 'Trusted by go-lives');
        fail.lives = true;
        assert.strictEqual((claims = await renewA(ub, claims)).stn, 4, 'the feed unreadable: not dropped to Member');
        fail.lives = false;
        fail.pk = true;
        livesN = 0;
        assert.strictEqual((claims = await renewA(ub, claims)).stn, 3, 'go-lives withdrawn are read; an unread passkey keeps at most what a passkey gives');
        fail.pk = false;
        assert.strictEqual((await renewA(ub, claims)).stn, 2, 'all read again: Member');
        fail.pk = false;
        std.setShared(null);
    }

    // (Standing check of #1591, B) The standing look a renewal now waits for is followed by the account checked again:
    // a ban (or a sign-out everywhere) that landed while it waited got a fresh token anyway, signed after the
    // revocation so no site refused it, and prompt=none even issued a sign-in code. Every path that signs again.
    {
        const express = require('express');
        const cookieParser = require('cookie-parser');
        const http = require('http');
        const jwtB = require('jsonwebtoken');
        const std = require('../server/identity/standing');
        const revocation = require('../server/auth/revocation');
        const { newUserSubjectId } = require('../server/identity/subjects');
        const KEYB = 'standing-race-test-key';
        const ISS = 'https://openvibe.network';
        const app = express();
        app.use(express.json());
        app.use(cookieParser());
        Object.assign(app.locals, { db, privateKey: KEYB, publicKey: KEYB,
            config: { baseUrl: ISS, loginUrl: ISS, networkUrl: ISS, jwt: { issuer: ISS, accessTokenExpiry: '1h', refreshTokenExpiry: '30d' } } });
        app.use('/oauth', require('../server/auth/oauth-routes'));
        app.use('/api/auth', require('../server/auth/routes'));
        app.use('/api/themes', require('../server/themes/routes'));
        // While the standing look reads the moderation log, staff ban the account (server/admin/routes.js: the flag,
        // then every token revoked).
        let banDuringLook = null;
        const slow = { prepare: (sql) => (/moderation_audit/.test(sql) ? { get: async (...a) => {
            const id = banDuringLook;
            banDuringLook = null;
            if (id) {
                await db.prepare('UPDATE users SET is_banned = 1 WHERE id = ?').run(id);
                await revocation.revokeTokens(db, id, { reason: 'banned' });
            }
            return db.prepare(sql).get(...a);
        } } : db.prepare(sql)) };
        std.setShared(createStanding({ db: slow, log: null }));
        const server = http.createServer(app);
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        const base = `http://127.0.0.1:${server.address().port}`;
        let k = 0;
        const person = async () => {
            k++;
            return db.prepare("INSERT INTO users (username, password_hash, subject_id, email_verified, created_at) VALUES (?, 'x', ?, 1, '2026-01-01 00:00:00') RETURNING *")
                .get(`standingrace${k}`, newUserSubjectId());
        };
        const T = Math.floor(Date.now() / 1000);
        // expired: past its exp, within the renewal grace (renewed); live: fresh (only the route itself signs again)
        const tok = (u, expired) => jwtB.sign({ sub: u.id, id: u.id, subject_id: u.subject_id, username: u.username, role: u.role, stn: 2,
            iat: expired ? T - 7200 : T - 60, exp: expired ? T - 3600 : T + 3600 }, KEYB, { algorithm: 'HS256', issuer: ISS });
        const call = async (method, p, { bearer, cookie, body } = {}) => {
            const r = await fetch(base + p, { method, redirect: 'manual', headers: { ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
                ...(cookie ? { cookie: `ov_token=${cookie}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
            const text = await r.text();
            let json = null;
            try { json = JSON.parse(text); } catch { /* a redirect */ }
            return { status: r.status, renewed: r.headers.get('x-ov-token'), location: r.headers.get('location'), body: json };
        };
        const REDIRECT = 'https://openvibe.live/api/auth/callback';
        const authorize = `/oauth/authorize?${new URLSearchParams({ client_id: 'live', redirect_uri: REDIRECT, response_type: 'code', scope: 'profile', state: 's', prompt: 'none' })}`;
        const paths = {
            'requireAuth renewal': async (u, ban) => { const r = await call('GET', '/api/auth/sessions', { bearer: tok(u, true) }); return { ok: r.status === 200, token: r.renewed, r }; },
            'POST /api/auth/refresh': async (u) => { const r = await call('POST', '/api/auth/refresh', { bearer: tok(u, true), body: {} }); return { ok: r.status === 200, token: r.body && r.body.token, r }; },
            'prompt=none': async (u) => { const r = await call('GET', authorize, { cookie: tok(u, true) }); const loc = new URL(r.location || 'x:/'); return { ok: !!loc.searchParams.get('code'), token: loc.searchParams.get('code'), r }; },
            'themes optional auth': async (u) => { const r = await call('GET', '/api/themes/no-such-theme', { bearer: tok(u, true) }); return { ok: !!r.renewed, token: r.renewed, r }; },
            'POST /api/auth/sessions': async (u) => { const r = await call('POST', '/api/auth/sessions', { bearer: tok(u, false), body: { device_name: 'x' } }); return { ok: r.status === 200, token: r.body && r.body.token, r }; },
            'DELETE /api/auth/sessions': async (u) => { const r = await call('DELETE', '/api/auth/sessions', { bearer: tok(u, false) }); return { ok: r.status === 200, token: r.body && r.body.token, r }; },
        };
        const signedBanned = [];
        for (const [name, run] of Object.entries(paths)) {
            const ctl = await run(await person());
            assert.ok(ctl.ok && ctl.token, `${name}: an account in good standing is signed again (${JSON.stringify(ctl.r)})`);
            const u = await person();
            banDuringLook = u.id;
            const out = await run(u);
            assert.strictEqual(banDuringLook, null, `${name}: the look ran`);
            if (out.ok || out.token) signedBanned.push(name);
        }
        assert.deepStrictEqual(signedBanned, [], 'banned while the look waited: no fresh token or sign-in code on any path');
        const orphan = await db.prepare("SELECT COUNT(*) AS n FROM user_sessions s JOIN users u ON u.id = s.user_id WHERE u.is_banned = 1 AND u.username LIKE 'standingrace%'").get();
        assert.strictEqual(Number(orphan.n), 0, 'no session row is made for an account banned meanwhile');
        server.close();
        std.setShared(null);
    }

    // Every session token carries it.
    const routes = require('../server/auth/routes');
    assert.ok(/stn: require\('\.\.\/identity\/standing'\)\.levelForToken\(user\)/.test(require('fs').readFileSync(require.resolve('../server/auth/routes'), 'utf8')));
    assert.ok(/stn_at: require\('\.\.\/identity\/standing'\)\.evidenceAtForToken\(user\)/.test(require('fs').readFileSync(require.resolve('../server/auth/routes'), 'utf8')));
    void routes;
    console.log('standing: one level from what the network knows, in every session token');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
