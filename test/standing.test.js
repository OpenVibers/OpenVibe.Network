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

    // Every session token carries it.
    const routes = require('../server/auth/routes');
    assert.ok(/stn: require\('\.\.\/identity\/standing'\)\.levelForToken\(user\)/.test(require('fs').readFileSync(require.resolve('../server/auth/routes'), 'utf8')));
    void routes;
    console.log('standing: one level from what the network knows, in every session token');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
