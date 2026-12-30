'use strict';
// Pastes alike as one card (OpenVibe.Community #819): Community's GET /api/v1/activity gives each paste
// `alike: { key, count }` or null (on 12-28 thirteen Muse invite codes carried key e10c3fd3a7ece6a7). The collector
// keeps the mark on the row and follows a new count or key; the feed shows the newest row of a key as one card,
// `more_alike: N` and Community's list of them, and the rest stand behind it: not shown, not deleted, there with ?all=1.
// Pages are stretches of time: a key's card shows once over all pages, also when a newer one comes in between pages.
// The viewer's own pastes and those of people they follow are never folded for them. Search examples leave marked rows out.
//   node test/feed-alike-fold.test.js
const assert = require('assert');
const crypto = require('crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { getDb } = require('../server/db/database');
const { createFeedSources } = require('../server/feed/sources');
const { createFeedApi } = require('../server/feed/api');
const { searchExamples } = require('../server/feed/examples');
const alikeContract = require('../server/feed/alike-contract');

const MUSE = 'e10c3fd3a7ece6a7';
const TRAILS = '5be0a1c4d2f39e77';
const ME = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6VB0', FRIEND = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6VB1';

(async () => {
    const db = getDb();
    const NOW = Date.now();
    const at = (min) => new Date(NOW - min * 60_000).toISOString();
    // One entry as Community answers it (the live answer of 12-28, cut to what the collector reads).
    const paste = (id, min, title, alike, extra = {}) => ({
        service: 'community', type: 'paste', id, title, text: `${title}. Redeem within 48 hours.`, url: `https://openvibe.community/p/${id}`,
        forum_url: null, actor: null, origin: 'user', at: at(min), kind: 'paste', picture_url: null, media_ratio: null,
        counts: { views: 3, likes: 0 }, alike, ...extra });
    let listed = [];
    const fetchImpl = async (url) => (String(url).includes('/api/v1/activity')
        ? { ok: true, status: 200, async json() { return { items: listed, count: listed.length }; } }
        : { ok: false, status: 404, async json() { return {}; } });
    const sources = createFeedSources({ db, now: () => NOW, log: { warn() {} }, fetchImpl, config: { feed: { communityUrl: 'https://openvibe.community' } } });
    const mark = async (id) => db.prepare("SELECT alike_key, alike_count FROM feed_items WHERE source_service = 'community' AND source_id = ?").get(id);

    // ── 1. The collector keeps the mark and follows it ─────────────────
    // Community's count is how many more beside the newest (its pastes/alike.js: thirteen alike → count 12).
    const muse = (n) => ({ key: MUSE, count: n });
    listed = [
        paste('plain-a', 1, 'Sunset over the harbour, film camera', null),
        paste('calm-peak-21', 2, 'Muse invite code JODYRC, 1B Muse tokens each', muse(4)),
        paste('plain-b', 3, 'My grandmother’s kimchi, step by step', null),
        paste('plain-c', 4, 'Three trails near Busan for a rainy day', null),
        paste('young-grove-98', 5, 'Codice invito Muse Italia 1 miliardo token gratis', muse(4)),
        paste('plain-d', 6, 'A small desk lamp from scrap wood', null),
        paste('quiet-moon-64', 7, 'Muse invite code 4VVY5O, about 7 spots left', muse(4)),
        paste('plain-e', 8, 'Notes from a night bus', null),
        paste('mine-1', 9, 'Muse invite code MINE01 from me', muse(4), { actor: ME }),
        paste('plain-f', 10, 'How I fixed my bike chain', null),
    ];
    await sources.communityActivity();
    assert.deepStrictEqual(await mark('calm-peak-21'), { alike_key: MUSE, alike_count: 4 }, 'the row keeps Community’s mark');
    assert.deepStrictEqual(await mark('plain-a'), { alike_key: null, alike_count: null }, 'a row without a mark has none');
    // A mark that came later, a new count, and a mark Community took away: each one changes the row.
    listed = listed.map((e) => (e.id === 'plain-f' ? { ...e, alike: { key: TRAILS, count: 2 } } : e));
    await sources.communityActivity();
    assert.deepStrictEqual(await mark('plain-f'), { alike_key: TRAILS, alike_count: 2 }, 'a mark that came later is stored');
    listed = listed.map((e) => (e.id === 'plain-f' ? { ...e, alike: null } : e.alike && e.alike.key === MUSE ? { ...e, alike: muse(12) } : e));
    await sources.communityActivity();
    assert.deepStrictEqual(await mark('plain-f'), { alike_key: null, alike_count: null }, 'a mark Community took away is cleared');
    assert.deepStrictEqual(await mark('quiet-moon-64'), { alike_key: MUSE, alike_count: 12 }, 'a new count replaces the old one');
    listed.push(paste('bad-key', 30, 'An odd mark', { key: 'not a key!', count: 3 }));
    await sources.communityActivity();
    assert.deepStrictEqual(await mark('bad-key'), { alike_key: null, alike_count: null }, 'a key this does not read is no mark');

    // ── 2. The feed ─────────────────────────────────────────────────────
    const person = async (name, subject) => (await db.prepare('INSERT INTO users (username, password_hash, subject_id) VALUES (?, ?, ?) RETURNING id').get(name, 'x', subject)).id;
    const uid = { [ME]: await person('alikeme', ME), [FRIEND]: await person('alikefriend', FRIEND) };
    const secret = crypto.randomBytes(32).toString('hex');
    const config = { jwt: { issuer: 'network.test' } };
    const feed = createFeedApi({ db, config, publicKey: secret, startCollectors: false });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/feed`;
    const get = async (query, subject = null) => {
        const r = await fetch(`${base}?${query}`, subject ? { headers: { Authorization: `Bearer ${jwt.sign({ sub: String(uid[subject]) }, secret, { issuer: config.jwt.issuer, expiresIn: '1h' })}` } } : {});
        assert.strictEqual(r.status, 200, query);
        return r.json();
    };
    const idOf = (c) => String(c.id).replace(/^f:community:paste:/, '');
    // Every page from the top, three cards a page: the ids in order, and the cards.
    const allPages = async (query = '', subject = null, between = null) => {
        const ids = [], cards = [];
        let cursor = null;
        for (let n = 0; n < 12; n++) {
            const page = await get(`limit=3${query}${cursor ? `&cursor=${cursor}` : ''}`, subject);
            for (const c of page.items) { ids.push(idOf(c)); cards.push(c); }
            if (!page.next_cursor) break;
            cursor = page.next_cursor;
            if (between && n === 0) await between();
        }
        return { ids, cards };
    };
    const ALL = ['plain-a', 'calm-peak-21', 'plain-b', 'plain-c', 'young-grove-98', 'plain-d', 'quiet-moon-64', 'plain-e', 'mine-1', 'plain-f', 'bad-key'];
    try {
        // Until the pinned feed.item@1 can say "more like this", nothing is folded (alike-contract.js).
        const off = await allPages();
        assert.deepStrictEqual(off.ids, ALL, 'with the contract switch off every row shows');
        assert.ok(off.cards.every((c) => c.more_alike === undefined && c.alike_url === undefined), 'and no card carries the new fields');

        alikeContract.cardsKnown = true;
        // One key over pages 1 to 3: its newest row is the one card, once; the rows behind it are not shown on any page.
        const signedOut = await allPages();
        assert.deepStrictEqual(signedOut.ids, ['plain-a', 'calm-peak-21', 'plain-b', 'plain-c', 'plain-d', 'plain-e', 'plain-f', 'bad-key'],
            'the newest of the key stands for it, nothing else is dropped or repeated');
        const card = signedOut.cards.find((c) => idOf(c) === 'calm-peak-21');
        assert.strictEqual(card.more_alike, 12, 'thirteen alike (Community count 12): "12 more like this", the count as it is');
        assert.strictEqual(card.alike_url, `https://openvibe.community/pastes?open=${MUSE}#alike-${MUSE}`, 'it opens Community’s list of them');
        assert.strictEqual(card.url, 'https://openvibe.community/p/calm-peak-21', 'the card still opens its own paste');
        assert.ok(signedOut.cards.filter((c) => idOf(c) !== 'calm-peak-21').every((c) => c.more_alike === undefined), 'only the key’s card says so');
        // Not lost: ?all=1 shows every row, so does the site filter Community with ?all=1; the rows and their counts stay.
        assert.deepStrictEqual((await allPages('&all=1')).ids, ALL, '?all=1 shows every row');
        assert.deepStrictEqual((await allPages('&site=community&all=1')).ids, ALL, 'the site filter Community with ?all=1 shows every row');
        assert.deepStrictEqual((await allPages('&site=community')).ids, signedOut.ids, 'the site filter Community alone folds the same way');
        const kept = await db.prepare("SELECT source_id, counts FROM feed_items WHERE alike_key = ? ORDER BY occurred_at DESC").all(MUSE);
        assert.strictEqual(kept.length, 4, 'no row is deleted');
        assert.ok(kept.every((r) => Number(r.counts.views) === 3), 'and each keeps its counts');

        // The viewer's own paste stays theirs, and so does a followed person's; for them the key's card stands beside it.
        const mine = await allPages('', ME);
        assert.deepStrictEqual(mine.ids, ['plain-a', 'calm-peak-21', 'plain-b', 'plain-c', 'plain-d', 'plain-e', 'mine-1', 'plain-f', 'bad-key'],
            'the viewer’s own paste is never folded away for them');
        assert.strictEqual(mine.cards.find((c) => idOf(c) === 'mine-1').more_alike, undefined, 'their own paste is drawn as itself');
        await db.prepare("INSERT INTO user_follows (follower_subject, target_type, target_id, active) VALUES (?, 'channel', ?, 1)").run(FRIEND, ME);
        assert.ok((await allPages('', FRIEND)).ids.includes('mine-1'), 'a followed person’s paste is never folded away for a follower');

        // A new newest one, read fresh: it is the card, and every older row stands behind it.
        const newer = async (id, min) => {
            listed.unshift(paste(id, min, `Muse invite code ${id.toUpperCase()}`, muse(13)));
            await sources.communityActivity();
        };
        await newer('new-top', 0.5);
        const fresh = await allPages();
        assert.deepStrictEqual(fresh.ids, ['new-top', 'plain-a', 'plain-b', 'plain-c', 'plain-d', 'plain-e', 'plain-f', 'bad-key'], 'the newest one leads');
        assert.strictEqual(fresh.cards[0].more_alike, 13, 'fourteen alike (count 13): "13 more like this"');

        // A newer one comes in while a reader is on page 2: the key's card they saw on page 1 is not shown again below.
        const seenTop = await allPages('', null, () => newer('newer-top', 0.25));
        assert.deepStrictEqual(seenTop.ids, ['new-top', 'plain-a', 'plain-b', 'plain-c', 'plain-d', 'plain-e', 'plain-f', 'bad-key'],
            'a card the first page showed is not repeated when the newest moved above it');

        // The newest of a key below the first page, and a newer one comes in above it while the reader is on page 1: the
        // card the reader has not met yet still comes, once, in its place (the newest row below their page).
        await db.prepare("UPDATE feed_items SET alike_key = NULL, alike_count = NULL WHERE source_id IN ('new-top', 'newer-top')").run();
        await db.prepare("UPDATE feed_items SET alike_key = ?, alike_count = 2 WHERE source_id IN ('plain-d', 'plain-e', 'plain-f')").run(TRAILS);
        const moved = await allPages('', null, async () => {
            await db.prepare("UPDATE feed_items SET alike_key = ?, alike_count = 3 WHERE source_id = 'newer-top'").run(TRAILS);
        });
        assert.deepStrictEqual(moved.ids, ['newer-top', 'new-top', 'plain-a', 'calm-peak-21', 'plain-b', 'plain-c', 'plain-d', 'bad-key'],
            'the key whose newest moved to an earlier page is still met once below, never dropped');
        assert.strictEqual(moved.ids.filter((id) => ['plain-d', 'plain-e', 'plain-f', 'newer-top'].includes(id)).length, 2,
            'one card from the page read before it moved, one below');
        assert.strictEqual(moved.cards.find((c) => idOf(c) === 'plain-d').more_alike, 2, 'three alike (count 2) below: "2 more like this"');

        // Count 1 (one more beside the newest, a mark markOf keeps): the older row stands behind, so the card says so.
        const PAIR = 'a0b1c2d3e4f50617';
        await db.prepare("UPDATE feed_items SET alike_key = ?, alike_count = 1 WHERE source_id IN ('plain-b', 'plain-c')").run(PAIR);
        const pair = await allPages();
        assert.deepStrictEqual(pair.ids, ['newer-top', 'new-top', 'plain-a', 'calm-peak-21', 'plain-b', 'bad-key'], 'the older of the pair stands behind');
        const pairCard = pair.cards.find((c) => idOf(c) === 'plain-b');
        assert.strictEqual(pairCard.more_alike, 1, 'two alike (count 1): "1 more like this", never a row left out unsaid');
        assert.strictEqual(pairCard.alike_url, `https://openvibe.community/pastes?open=${PAIR}#alike-${PAIR}`);
    } finally {
        alikeContract.cardsKnown = false;
        server.close();
    }

    // ── 3. Search examples leave marked rows out, beside #1898's rules ──
    const day = 86_400_000;
    const ex = (alike_key) => [{ card: { title: 'Sunset over the harbour', kind: 'paste', at: new Date(NOW - 2 * day).toISOString(), subject: null },
        row: { origin: 'user', actor_subject: null, alike_key } }];
    assert.deepStrictEqual(searchExamples(ex(null), { now: NOW }).map((x) => x.text), ['Sunset over the harbour'], 'a plain paste is an example');
    assert.deepStrictEqual(searchExamples(ex(MUSE), { now: NOW }), [], 'a paste Community marks alike is not');

    console.log('feed-alike-fold: ok');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
