'use strict';
const assert = require('node:assert/strict');
const { local } = require('./read-only');

const projection = row => ({ ...row, network_user_id: row.network_id, subject: { type: 'user', id: row.subject } });

// Replay actual Network projections at the HTTP/SDK seams. In outage mode both
// directions are unavailable; the services still have their own pre-reuse state.
function directory(fallback, old) {
    let people = [], offline = false, link;
    const batch = ids => ({ results: Object.fromEntries(ids.map(id => {
        const row = people.find(p => p.subject === id);
        return [id, row ? projection(row) : null];
    })) });
    return {
        set(rows, resolved) { people = Object.values(rows); link = resolved; },
        stop() { offline = true; },
        shareNetwork: { async json({ json }) {
            if (offline) throw Error('authority offline');
            return batch(json.subject_ids);
        } },
        async fetchImpl(url, init) {
            const { pathname: path, searchParams } = new URL(url);
            if (path === '/internal/identity/resolve' && old) {
                assert.equal(searchParams.get('legacy_username'), old);
                // Either strategy must keep the service token on its original
                // origin. Newer Tips inspects redirects without following them.
                assert.ok(['error', 'manual'].includes(init.redirect));
                assert.match(new Headers(init.headers).get('authorization'), /^Bearer .+/);
                if (offline) return new Response(null, { status: 503 });
                return link ? Response.json(link) : new Response(null, { status: 404 });
            }
            if (path === '/internal/identity/resolve-batch') {
                return offline ? new Response(null, { status: 503 }) : Response.json(batch(JSON.parse(init.body).subject_ids));
            }
            if (path.startsWith('/api/v1/users/names/')) {
                if (offline) return new Response(null, { status: 503 });
                const row = people.find(p => p.username === path.split('/').pop());
                if (!row) return new Response(null, { status: 404 });
                return Response.json({ current: row.username, display_name: row.display_name, subject_id: row.subject,
                    renamed: false, identity_version: row.identity_version });
            }
            return fallback(url, init);
        },
    };
}

async function Tips(load, { before, held, after, legacy }) {
    const { boot } = load('./test/helpers/app');
    const network = directory(fetch, before.a.username);
    const opts = { env: { TIPS_NETWORK_USERNAMES: 'on', TIPS_LEGACY_PROFILE_STRICT: '1' },
        appOpts: { fetchImpl: network.fetchImpl, liveNow: { list: async () => [] } } };
    const t = await boot(opts);
    try {
        const enable = async user => assert.equal((await t.call('PATCH', '/api/v1/profiles/me', { user, body: { page_enabled: true } })).status, 200);
        const profile = (app, ref) => app.call('GET', '/api/v1/profiles/' + ref, { token: null });
        const payment = user => t.call('POST', '/api/v1/checkout', { user, key: 'proof-payment-replay-1',
            body: { creator: { type: 'user', id: before.a.subject }, amount: 15 } });
        network.set(before, legacy.before);
        await enable(before.a);
        t.billing.fund(before.b.subject, 10000);
        const handle = '/@' + before.a.username, pinned = '/u/' + before.a.subject;
        const headers = { Cookie: 'ov_token=' + t.network.signUser(before.b) };
        const page = async (app, path, status) => {
            const r = await fetch(app.base + path, { headers, redirect: 'manual' });
            assert.equal(r.status, status);
            assert.match(r.headers.get('cache-control'), /no-store/);
            assert.equal(r.headers.get('location'), status === 302 ? pinned : null);
            return r.text();
        };
        await page(t, handle, 302);
        network.set(before, { ...legacy.before, legacy_link: undefined });
        await page(t, handle, 503); // N-1 response without affirmative proof
        network.set(before, legacy.before);
        const html = await page(t, pinned, 200);
        assert.ok(html.includes('action="' + pinned + '/tip"'));
        const form = new URLSearchParams({ kind: 'tip', amount: '100' });
        for (const key of ['csrf', 'idem', 'creator_subject']) {
            const value = html.match(new RegExp('name="' + key + '" value="([^"]+)"'))?.[1];
            assert.ok(value);
            form.set(key, value);
        }
        assert.equal(form.get('creator_subject'), before.a.subject);
        const paid = await payment(before.b);
        assert.equal(paid.status, 201);
        network.set(held, legacy.held);
        assert.equal((await profile(t, before.a.username)).status, 404);
        await enable(held.a);
        await page(t, handle, 302);
        network.set(after, legacy.after);
        await enable(after.b);
        assert.equal((await profile(t, before.a.username)).json.profile.creator.id, after.b.subject);
        assert.equal((await profile(t, before.a.subject)).json.profile.handle, after.a.username);
        await page(t, handle, 404);
        const current = await page(t, pinned, 200);
        assert.ok(current.includes('action="' + pinned + '/tip"'));
        assert.ok(current.includes('name="creator_subject" value="' + after.a.subject + '"'));
        const stale = await fetch(t.base + handle + '/tip', { method: 'POST', headers, body: form, redirect: 'manual' });
        assert.equal(stale.status, 409);
        const replay = await payment(after.b);
        assert.equal(replay.json.interaction.id, paid.json.interaction.id);
        const stored = await t.domain.interactions.get(t.db, paid.json.interaction.id);
        assert.equal(stored.creator_subject, after.a.subject);
        assert.equal(stored.supporter_subject, after.b.subject);
        await local('Tips', t.db, { before, after }, { interaction: stored.id, transaction: stored.billing_txn_id });
        assert.deepEqual(t.billing.transfers().map(x => x.body.to.id), [after.a.subject]);
        const rollback = await boot({ ...opts, env: { ...opts.env, TIPS_NETWORK_USERNAMES: 'off' }, db: t.db, share: t });
        try {
            await page(rollback, handle, 404);
            assert.ok((await page(rollback, pinned, 200)).includes('action="' + pinned + '/tip"'));
            network.stop();
            await page(rollback, handle, 503);
        } finally { await rollback.close(); }
        const cold = await boot({ ...opts, db: t.db, share: t });
        try {
            for (const ref of [before.a.username, before.a.subject]) assert.equal((await profile(cold, ref)).status, 503);
            for (const path of [handle, pinned]) await page(cold, path, 503);
            assert.equal(t.billing.transfers().length, 1);
        } finally { await cold.close(); }
    } finally { await t.close(); }
}

async function Billing(load, { before, after }) {
    const { post } = load('./server/ledger');
    const { entry } = load('./server/ops/common');
    const { A_INF } = load('./server/ops/credits');
    const balances = load('./server/ops/balance'), transfers = load('./server/ops/transfers');
    const t = await load('./test/helpers/app').boot({ env: { BILLING_CREDITS: '1', BILLING_VIBES_FROM_BALANCE: '1' } });
    try {
        const from = before.b.subject, to = before.a.subject;
        await post(t.ctx, { type: 'credit', idempotencyKey: 'proof-fund-1', test: true, actor: { type: 'service', id: 'billing' },
            toSubject: from, provider: 'stripe',
            entries: [entry(A_INF.clearing('stripe'), -3000000000n), entry(A_INF.credit(from, null), 3000000000n)],
            metadata: { credit: 'topup', amount_nano_usd: '3000000000' } });
        await balances.buyVibes(t.ctx, { subject: from, vibes: 100, idempotencyKey: 'proof-vibes-1' });
        const input = { from, to, amount: 25, idempotencyKey: 'proof-tip-1', actor: { type: 'service', id: 'tips' } };
        const { txn } = await transfers.create(t.ctx, input);
        const line = async user => {
            const token = t.network.signUser({ subject_id: from, username: user.username });
            const res = await fetch(t.base + '/api/me/activity', { headers: { Authorization: 'Bearer ' + token } });
            assert.equal(res.status, 200);
            const rows = (await res.json()).activity.filter(x => x.id === txn.id);
            assert.equal(rows.length, 1);
            assert.equal(rows[0].amount, -25);
            return rows[0].subject;
        };
        t.network.publicProfiles.set(to, projection(before.a));
        const original = await line(before.b);
        assert.equal(original.name, '@' + before.a.display_name);
        t.network.publicProfiles.set(to, projection(after.a));
        t.network.publicProfiles.set(from, projection(after.b));
        const retry = await transfers.create(t.ctx, input);
        assert.equal(retry.replay, true);
        assert.equal(retry.txn.id, txn.id);
        assert.equal(retry.txn.to_subject, after.a.subject);
        const refreshed = await line(after.b);
        assert.equal(refreshed.name, '@' + after.a.display_name);
        const unavailable = { name: 'a creator', url: null };
        t.network.publicProfiles.set(to, projection(after.b));
        assert.deepEqual(await line(after.b), unavailable);
        t.network.publicProfiles.set(to, projection(after.a));
        t.network.state.down = true;
        assert.deepEqual(await line(after.b), unavailable);
        await local('Billing', t.db, { before, after }, { transaction: txn.id });
        return { original: original.url, refreshed: refreshed.url };
    } finally { await t.close(); }
}

async function Report(load, { before, after }) {
    const { boot, stubFetch } = load('./test/helpers/boot');
    const network = directory(stubFetch());
    const analytics = { async channel(name, days, { creatorSubject }) {
        if (creatorSubject !== before.a.subject) return null;
        return { totals: { streams: 3 }, revenue: { transactions: 1, settled_bits: 25 } };
    } };
    const opts = { db: true, analytics, env: { REPORT_NETWORK_USERNAMES: '1' }, fetchImpl: network.fetchImpl, shareNetwork: network.shareNetwork };
    const t = await boot(opts);
    try {
        network.set(before);
        const user = { ...before.a, subject_id: before.a.subject };
        await t.ctx.meStats.setPublished({ user, published: { made: true, money: true } });
        const byName = name => '/api/v1/u/' + name + '/stats';
        const url = '/people/' + before.a.subject;
        assert.equal((await t.get(byName(before.a.username))).status, 200);
        assert.equal((await t.get(url)).status, 200);
        network.set(after);
        assert.equal((await t.get(byName(before.a.username))).status, 404);
        assert.equal((await t.get(byName(after.a.username))).status, 200);
        const original = await t.get(url);
        assert.equal(original.status, 200);
        assert.equal(original.headers.get('cache-control'), 'private, no-store');
        assert.equal(original.headers.get('location'), null);
        assert.ok(original.text.includes(after.a.display_name));
        assert.ok(original.text.includes('id="rp-u-made"'));
        assert.ok(original.text.includes('id="rp-u-money"'));
        assert.ok(original.text.includes('/u/' + before.a.subject));
        assert.equal((await t.get('/people/' + after.b.subject)).status, 404);
        await local('Report', t.testdatabase.db, { before, after });
        network.stop();
        assert.equal((await t.get(url)).status, 404);
        assert.equal((await t.get(byName(after.a.username))).status, 404);
    } finally { await t.close(); }
}

module.exports = { Tips, Billing, Report };
