'use strict';
// Account AI activity consent switches (plan-ai-activity-1217): two self-only, default-off booleans stored in
// user_preferences.site_prefs, returned by GET /api/auth/me preferences.ai_activity and written by PUT
// /api/auth/me/preferences with validation; feed_previews keeps working beside them.
const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { getDb } = require('../server/db/database');

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare("INSERT INTO users (id, username, password_hash, role) VALUES (73, 'ada', 'x', 'user'), (74, 'grace', 'x', 'user') ON CONFLICT DO NOTHING").run();
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const cfg = { jwt: { issuer: 'https://openvibe.network', accessTokenExpiry: '1h' } };
    const { signToken } = require('../server/auth/routes');
    const app = express();
    app.use(express.json());
    Object.assign(app.locals, { db, config: cfg, privateKey: keys.privateKey, publicKey: keys.publicKey });
    app.use('/api/auth', require('../server/auth/routes'));
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const token = async (id) => signToken(await db.prepare('SELECT * FROM users WHERE id = ?').get(id), keys.privateKey, cfg);
    const call = async (method, p, { body, as } = {}) => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(as ? { authorization: `Bearer ${await token(as)}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
        .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

    let r = await call('GET', '/api/auth/me', { as: 73 });
    assert.deepStrictEqual(r.body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: false }, 'both switches default off');
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, expect_user_id: '73' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.ai_activity, { show_ai_activity: true, show_me_as_lender: false }, 'lender stays separate and off');
    r = await call('GET', '/api/auth/me', { as: 73 });
    assert.deepStrictEqual(r.body.preferences.ai_activity, { show_ai_activity: true, show_me_as_lender: false }, 'follows the account');
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_me_as_lender: true }, feed_previews: 'wifi', expect_user_id: 73 } });
    assert.deepStrictEqual([r.status, r.body.feed_previews, r.body.ai_activity], [200, 'wifi', { show_ai_activity: true, show_me_as_lender: true }], 'combined write keeps both');
    r = await call('GET', '/api/auth/me', { as: 74 });
    assert.deepStrictEqual(r.body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: false }, 'another account keeps its own defaults');
    for (const bad of [{ show_ai_activity: 'yes' }, { show_me_as_lender: 1 }, { unknown: true }, {}, null]) {
        r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: bad } });
        assert.strictEqual(r.status, 400, `invalid ai_activity refused: ${JSON.stringify(bad)}`);
    }
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: {} });
    assert.strictEqual(r.status, 400, 'an empty preferences write is refused');
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { feed_previews: 'sometimes' } });
    assert.strictEqual(r.status, 400, 'feed_previews validation stays');
    assert.strictEqual((await call('PUT', '/api/auth/me/preferences', { body: { ai_activity: { show_ai_activity: true } } })).status, 401, 'a signed-out write is refused');
    // Turning a withdrawn switch back on names its current revision and the page's account (as /my does); the helper
    // reads the revision first.
    const onAgain = async (body) => {
        const revs = (await call('GET', '/api/auth/me', { as: 73 })).body.preferences.ai_activity_rev;
        const ifRev = Object.fromEntries(Object.keys(body.ai_activity).map((k) => [k, revs[k]]));
        const res = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ...body, ai_activity_if_rev: ifRev, expect_user_id: '73' } });
        assert.strictEqual(res.status, 200, JSON.stringify(res.body));
        return res;
    };
    // Concurrent/related saves update only their own fields; every order keeps earlier revocations.
    for (const order of ['ai-first', 'feed-first']) {
        await onAgain({ ai_activity: { show_ai_activity: true }, feed_previews: 'on' });
        if (order === 'ai-first') {
            await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false } } });
            await call('PUT', '/api/auth/me/preferences', { as: 73, body: { feed_previews: 'off' } });
        } else {
            await call('PUT', '/api/auth/me/preferences', { as: 73, body: { feed_previews: 'off' } });
            await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false } } });
        }
        r = await call('GET', '/api/auth/me', { as: 73 });
        assert.strictEqual(r.body.preferences.feed_previews, 'off', `feed_previews kept (${order})`);
        assert.strictEqual(r.body.preferences.ai_activity.show_ai_activity, false, `revocation kept (${order})`);
    }
    for (let i = 0; i < 4; i++) {
        await onAgain({ ai_activity: { show_ai_activity: true, show_me_as_lender: true }, feed_previews: 'on' });
        const [a, b] = await Promise.all([
            call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false } } }),
            call('PUT', '/api/auth/me/preferences', { as: 73, body: { feed_previews: 'off' } }),
        ]);
        assert.strictEqual(a.status, 200);
        assert.strictEqual(b.status, 200);
        r = await call('GET', '/api/auth/me', { as: 73 });
        assert.strictEqual(r.body.preferences.feed_previews, 'off', `concurrent feed save kept (${i})`);
        assert.strictEqual(r.body.preferences.ai_activity.show_ai_activity, false, `concurrent revocation kept (${i})`);
        assert.strictEqual(r.body.preferences.ai_activity.show_me_as_lender, true, `other consent choice kept (${i})`);
    }
    // Review of #1665, point 3: an opt-in that timed out in the browser reaches the server after the opt-out that
    // followed it was saved. Both name the revision the page last read; the opt-out is stored, the older opt-in is
    // refused (409, nothing changed) instead of turning the withdrawn consent back on.
    await db.prepare('DELETE FROM user_preferences WHERE user_id = 73').run();
    r = await call('GET', '/api/auth/me', { as: 73 });
    assert.deepStrictEqual(r.body.preferences.ai_activity_rev, { show_ai_activity: 0, show_me_as_lender: 0 }, 'a row made before this release (or none) is revision 0');
    await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_me_as_lender: true }, expect_user_id: '73' } });
    r = await call('GET', '/api/auth/me', { as: 73 });
    const seen = r.body.preferences.ai_activity_rev.show_ai_activity;
    assert.strictEqual(seen, 0, 'a write of the lender switch does not move the other switch');
    const optOut = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false }, ai_activity_if_rev: { show_ai_activity: seen } } });
    assert.strictEqual(optOut.status, 200, JSON.stringify(optOut.body));
    assert.ok(optOut.body.ai_activity_rev.show_ai_activity > seen, 'the opt-out moves the revision');
    const lateOptIn = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, feed_previews: 'wifi', ai_activity_if_rev: { show_ai_activity: seen }, expect_user_id: '73' } });
    assert.strictEqual(lateOptIn.status, 409, 'the older opt-in is refused');
    assert.strictEqual(lateOptIn.body.code, 'preferences.ai_activity_stale');
    assert.deepStrictEqual(lateOptIn.body.ai_activity, { show_ai_activity: false, show_me_as_lender: true }, 'the refusal answers the stored choices');
    assert.strictEqual(lateOptIn.body.ai_activity_rev.show_ai_activity, optOut.body.ai_activity_rev.show_ai_activity);
    r = await call('GET', '/api/auth/me', { as: 73 });
    assert.deepStrictEqual(r.body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: true }, 'the consent stays off');
    assert.notStrictEqual(r.body.preferences.feed_previews, 'wifi', 'a refused write changes nothing beside it either');
    // The same choice sent again with the revision the refusal answered is stored (the page's retry of the newest click).
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: { show_ai_activity: lateOptIn.body.ai_activity_rev.show_ai_activity }, expect_user_id: '73' } });
    assert.deepStrictEqual([r.status, r.body.ai_activity.show_ai_activity], [200, true]);
    // Two writes based on the same revision at once: exactly one is stored.
    const rev = r.body.ai_activity_rev.show_ai_activity;
    const both = await Promise.all([false, true].map((v) => call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: v }, ai_activity_if_rev: { show_ai_activity: rev }, expect_user_id: '73' } })));
    assert.deepStrictEqual(both.map((x) => x.status).sort(), [200, 409], 'two writes from one revision: one stored, one refused');
    r = await call('GET', '/api/auth/me', { as: 73 });
    assert.strictEqual(r.body.preferences.ai_activity.show_ai_activity, both.find((x) => x.status === 200).body.ai_activity.show_ai_activity);
    // A deleted row never gives back a revision an old page holds.
    await db.prepare('DELETE FROM user_preferences WHERE user_id = 73').run();
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: { show_ai_activity: rev }, expect_user_id: '73' } });
    assert.strictEqual(r.status, 409, 'an old revision on a fresh row is refused');
    // A stored value that is not JSON (or a page that sends no revision, loaded before this release) still saves.
    await db.prepare("UPDATE user_preferences SET site_prefs = 'not json' WHERE user_id = 73").run();
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false } } });
    assert.deepStrictEqual([r.status, r.body.ai_activity.show_ai_activity], [200, false]);
    for (const bad of [{ show_ai_activity: -1 }, { show_ai_activity: 1.5 }, { show_me_as_lender: 0 }, [0]]) {
        r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: bad } });
        assert.strictEqual(r.status, 400, `invalid ai_activity_if_rev refused: ${JSON.stringify(bad)}`);
    }
    // Review of 006a9f18, point 2 (mixed versions): a tab loaded before revisions existed sends both switches, each as
    // its box showed at load, and no revision (origin/main public/js/my/tools.js saveAiActivityPrefs). Both were on
    // when it loaded; a new tab then turns activity off. Changing only the lender switch in the old tab sends its stale
    // activity `true`. Before: stored, and public attribution was on again. Now: refused whole, nothing changes.
    await db.prepare('DELETE FROM user_preferences WHERE user_id = 73').run();
    const oldPage = (choices, as = 73) => call('PUT', '/api/auth/me/preferences', { as, body: { ai_activity: choices } });
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true, show_me_as_lender: true }, expect_user_id: '73' } });
    assert.strictEqual(r.status, 200, 'a page that names its account turns switches never stored on');
    r = await oldPage({ show_ai_activity: true, show_me_as_lender: true });
    assert.strictEqual(r.status, 200, 'an old page may resend opt-ins the account still holds');
    const newTab = (await call('GET', '/api/auth/me', { as: 73 })).body.preferences.ai_activity_rev;
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: false }, ai_activity_if_rev: { show_ai_activity: newTab.show_ai_activity } } });
    assert.strictEqual(r.status, 200, 'the new tab withdraws');
    r = await oldPage({ show_ai_activity: true, show_me_as_lender: false });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'preferences.ai_activity_stale'], 'the old tab\'s stale opt-in is refused');
    assert.ok(/Reload/.test(r.body.error), 'the old page shows why: ' + r.body.error);
    assert.deepStrictEqual(r.body.ai_activity, { show_ai_activity: false, show_me_as_lender: true }, 'the refusal answers the stored choices');
    r = await call('GET', '/api/auth/me', { as: 73 });
    assert.deepStrictEqual(r.body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: true }, 'the withdrawal stays and the lender change is not half stored');
    // An old page's write that turns nothing on still goes: withdrawing never needs a revision. (An old page that
    // stored an off itself is refused the same way when it turns that switch on again: the server cannot tell its own
    // off from another tab's, and the answer asks for a reload.)
    r = await oldPage({ show_ai_activity: false, show_me_as_lender: false });
    assert.deepStrictEqual([r.status, r.body.ai_activity], [200, { show_ai_activity: false, show_me_as_lender: false }]);
    // Review of 02753264, point 2 (two accounts): an old page (no owner, no revision) loaded for account 73 with
    // activity on. Its token is replaced by 74's (the multi-account entry), and 74 never stored either switch. The
    // person changes only lender on 73's page; it sends 74's token with activity `true`. Before: stored, and 74 was
    // publicly attributed without opting in. Now: a turn-on without the page's account is refused unless the account
    // already holds it on, so 74 keeps both switches off.
    await db.prepare('DELETE FROM user_preferences WHERE user_id = 74').run();
    for (const choices of [{ show_ai_activity: true, show_me_as_lender: true }, { show_ai_activity: true, show_me_as_lender: false }, { show_me_as_lender: true }]) {
        r = await oldPage(choices, 74);
        assert.deepStrictEqual([r.status, r.body.code], [409, 'preferences.ai_activity_stale'], `another account's never-stored switch is not turned on: ${JSON.stringify(choices)}`);
        assert.ok(/Reload/.test(r.body.error), r.body.error);
        assert.deepStrictEqual((await call('GET', '/api/auth/me', { as: 74 })).body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: false }, 'account 74 stays off');
    }
    // A revision of 0 (never stored) with no account named is no better: 73's page and 74's row both read 0.
    r = await call('PUT', '/api/auth/me/preferences', { as: 74, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: { show_ai_activity: 0 } } });
    assert.strictEqual(r.status, 409, 'a revision alone does not bind the write to the page\'s account');
    // A new page names its account: 73's page with 74's token stores nothing.
    r = await call('PUT', '/api/auth/me/preferences', { as: 74, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: { show_ai_activity: 0 }, expect_user_id: '73' } });
    assert.deepStrictEqual([r.status, r.body.code], [409, 'preferences.account_mismatch']);
    assert.deepStrictEqual((await call('GET', '/api/auth/me', { as: 74 })).body.preferences.ai_activity, { show_ai_activity: false, show_me_as_lender: false }, 'account 74 still off');
    // 74's own page (naming 74) turns it on; after that an old page's resend of an on 74 holds changes nothing and is
    // accepted, and its off always goes.
    r = await call('PUT', '/api/auth/me/preferences', { as: 74, body: { ai_activity: { show_ai_activity: true }, ai_activity_if_rev: { show_ai_activity: 0 }, expect_user_id: '74' } });
    assert.deepStrictEqual([r.status, r.body.ai_activity], [200, { show_ai_activity: true, show_me_as_lender: false }]);
    r = await oldPage({ show_ai_activity: true, show_me_as_lender: false }, 74);
    assert.deepStrictEqual([r.status, r.body.ai_activity], [200, { show_ai_activity: true, show_me_as_lender: false }]);
    r = await oldPage({ show_ai_activity: false, show_me_as_lender: false }, 74);
    assert.deepStrictEqual([r.status, r.body.ai_activity], [200, { show_ai_activity: false, show_me_as_lender: false }]);
    // A turn-on that names the revision of only the other switch is still blind for this one.
    const revs = r.body.ai_activity_rev;
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true, show_me_as_lender: true }, ai_activity_if_rev: { show_me_as_lender: revs.show_me_as_lender }, expect_user_id: '73' } });
    assert.strictEqual(r.status, 409, 'every switch turned on needs its own revision');
    // A withdrawal stored before this release (an explicit off, revision 0) counts too.
    await db.prepare(`UPDATE user_preferences SET site_prefs = '{"ai_activity":{"show_ai_activity":false,"show_me_as_lender":false}}' WHERE user_id = 73`).run();
    r = await oldPage({ show_ai_activity: true, show_me_as_lender: false });
    assert.strictEqual(r.status, 409, 'an explicit off from before revisions is not turned on blind');
    r = await call('PUT', '/api/auth/me/preferences', { as: 73, body: { ai_activity: { show_ai_activity: true }, expect_user_id: '73' } });
    assert.strictEqual(r.status, 409, 'naming the account does not replace the revision over an explicit off');
    // With the current revision the same choice is stored (a reloaded page, or a fresh click on /my).
    r = await onAgain({ ai_activity: { show_ai_activity: true } });
    assert.strictEqual(r.body.ai_activity.show_ai_activity, true);
    await db.prepare('DELETE FROM user_preferences WHERE user_id IN (73, 74)').run();
    server.close();
    console.log('ai activity account switches: ok');
})().catch((error) => { console.error(error); process.exit(1); });
