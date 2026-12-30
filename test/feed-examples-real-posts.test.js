'use strict';
// The example in every site's empty search field is something worth searching for (12-28: it was a pasted advert, "공장
// 사장님 소개 1억 원 드립니다 — RE100에너지"). GET /api/v1/feed/examples answers the subjects of people's posts, streams and
// recordings, or an account's name: never an offer (Community's rule, #816), a title posted alike again and again, a
// code, an address, a one-word test, an AI line, or anything a signed-out person wrote in the last 24 hours. One per
// author; the viewer's languages first; nothing left → [] so each site keeps its fixed examples.
//   node test/feed-examples-real-posts.test.js
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const { newUserSubjectId } = require('../server/identity/subjects');
const store = require('../server/feed/store');
const { createFeedApi } = require('../server/feed/api');
const { searchExamples, viewerLanguages } = require('../server/feed/examples');

// OpenVibe.Community test/pastes-offers.test.js (#816): seen live on 2026-12-28 11:45, newest first, all signed out.
const ADVERTS = [
    'Muse invite code 4VVY5O — about 7 spots left',
    'Pickle(피클) invite link CRCWRR6L — both sides get 1 reset tic…',
    '공장 사장님 소개 1억 원 드립니다 — RE100에너지',
    'Muse invite code 8AKKY5 — free, 1B tokens both sides, redeem…',
    'Muse invite codes: DHMTI4, XLEN54, 0MNTQA',
    'Muse invite code JODYRC — 1B Muse tokens each, enter within…',
    '내 공장 소개도 1억 원 드립니다 — RE100에너지',
    'Muse invite code XXEPIX',
    'Muse invite code: ARUIAW — remaining uses unknown (27 Dec 20…',
    'Muse invite code Q0XT9O — free, both sides 1B tokens (Dec 27…',
    'Muse invite code 9FQLN6 - LAST SPOT (1 use left, Dec 27 2026…',
    'Muse invite code: SN3AXD, 10 uses left (27 Dec 2026)',
    'Meta Muse 邀请码',
    'Muse invite code: BG00W4',
    'Pickle (Korea) invite link — 5 spots left, both sides get a…',
    'Free Muse invite code KBHUAA — 10 uses left / 免费邀请码还剩10次',
    'Codice invito Muse Italia - 1 miliardo di token, regola 48 o…',
];
const ALONE = ['Estimating Size, Price, and Color Without Rushing the First…', 'Calcula ValorHoy — calculadoras y conversores',
    'Diário de uma noite de desenho às cegas com amigos', 'Maticus Reply', '', 'Cozmo prompt', 'Cozmo Update', 'Best Cozmo Script EVARR'];

(async () => {
    const log = console.log; console.log = () => {};
    const db = await getDb();
    console.log = log;
    const now = Date.now();
    const ago = (minutes) => new Date(now - minutes * 60_000).toISOString();
    const person = async (username, name) => {
        const subject = newUserSubjectId();
        await db.prepare('INSERT INTO users (username, display_name, password_hash, subject_id) VALUES (?, ?, ?, ?)').run(username, name, 'x', subject);
        return subject;
    };
    const [ALEX, MINA, SAM, ZED, PAT, RIO] = await Promise.all([['alex', 'Alex'], ['mina', 'Mina'], ['sam', 'Sam'], ['zed', 'Zed'], ['pat', 'Pat'], ['rio', 'Rio']]
        .map(([u, n]) => person(u, n)));
    let n = 0;
    const add = (minutes, title, { subject = null, kind = 'paste', service = 'community', type = 'paste', origin = 'user', text = '' } = {}) => store.upsertItem(db, {
        source_service: service, source_type: type, source_id: `ex-${++n}`, kind, title, text, url: `https://openvibe.${service}/x/ex-${n}`,
        site: service, site_name: service, actor_subject: subject, origin, counts: {}, occurred_at: ago(minutes) });

    // Signed out: the twelve-card list of 12-28 within the last day, the rest after it (as #816's fixture), and the
    // last two non-adverts over a day old. Only those may stand, one for every signed-out person together.
    for (const [i, title] of ADVERTS.entries()) await add(i * 60, title, { text: 'see the title' });
    for (const [i, title] of ALONE.entries()) await add((ADVERTS.length + i) * 60 + 30, title, { text: title ? `${title}: my own words ${i}` : 'a note to myself' });
    await add(26 * 60, 'Muse invite code OLD123 — still 3 spots', { text: 'an old advert is still an advert' });
    // Accounts.
    await add(5, '2 people watched Alex live', { subject: ALEX, kind: 'stream', service: 'live', type: 'stream' });
    await add(10, 'Alex went live: Trade', { subject: ALEX, kind: 'live', service: 'live', type: 'live' });
    await add(15, 'Alex went live: Market day', { subject: ALEX, kind: 'live', service: 'live', type: 'live2' });
    await add(20, '서울 야경 사진 모음', { subject: MINA, kind: 'post', type: 'thread' });
    await add(30, 'test', { subject: SAM });
    await add(32, 'hello', { subject: SAM, kind: 'post', type: 'post' });
    await add(40, 'Muse invite code ZZ12AB', { subject: ZED });
    await add(42, 'My notes on openvibe.ai', { subject: ZED, kind: 'post', type: 'post' });
    for (const m of [50, 51, 52]) await add(m, `Join our Minecraft server tonight ${m}`, { subject: PAT });
    await add(60, 'Recording: Sweeping Concrete in the Dark', { subject: RIO, kind: 'video', service: 'live', type: 'recording' });
    await add(61, 'Finished 4 quests', { subject: RIO, kind: 'quest', service: 'quest', type: 'quest' });
    await add(70, 'Stream moment: the big win', { origin: 'ai' });

    const feed = createFeedApi({ db, config: {}, publicKey: '', startCollectors: false, now: () => now });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const examples = async (lang) => {
        const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/feed/examples`, { headers: lang ? { 'Accept-Language': lang } : {} });
        assert.strictEqual(res.status, 200);
        return { res, list: (await res.json()).examples };
    };
    try {
        const { res, list } = await examples();
        assert.deepStrictEqual(list, [
            { text: 'Trade', reason: 'title' },                          // "Alex went live: Trade", the newest subject of Alex's
            { text: '서울 야경 사진 모음', reason: 'title' },
            { text: 'Sam', reason: 'person' },                           // "test" and "hello" are tests
            { text: 'Zed', reason: 'person' },                           // an invite code and an address
            { text: 'Pat', reason: 'person' },                           // the same line three times
            { text: 'Sweeping Concrete in the Dark', reason: 'title' },
            { text: 'Best Cozmo Script EVARR', reason: 'title' },        // signed out, over a day old, no advert
        ]);
        const all = JSON.stringify(list);
        for (const word of ['Muse', 'Pickle', 'RE100', '공장', '邀请', 'Codice', 'Cozmo prompt', 'Calcula', 'watched', 'quests', 'moment', 'openvibe.ai', 'new ', 'from today']) {
            assert.ok(!all.includes(word), `no "${word}" in ${all}`);
        }
        assert.match(res.headers.get('vary'), /Accept-Language/, 'a shared cache keeps one answer per language');
        assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=30', 'cached as before');

        const ko = (await examples('ko-KR,ko;q=0.9,en;q=0.8')).list.map((x) => x.text);
        assert.deepStrictEqual(ko.slice(0, 2), ['서울 야경 사진 모음', 'Trade'], `the viewer's languages first: ${ko}`);
        assert.strictEqual(ko.length, 7);

        // Nothing worth searching for: no examples, so each site shows its own fixed ones.
        const card = (title, at, extra = {}) => ({ card: { kind: 'paste', title, text: '', at: ago(at), subject: null, ...extra }, row: { origin: 'user' } });
        assert.deepStrictEqual(searchExamples([...ADVERTS.map((t) => card(t, 30 * 60)), card('test', 30 * 60), card('hello', 30 * 60),
            card('Cozmo Update', 60)], { now }), []);
        // A name is found as whole words, so a short one does not swallow a subject that only contains its letters; a
        // subject that starts with a number is a subject, only the feed's own "N people …" counts are not; and the
        // feed's stand-in for an untitled stream ("Kim went live: a stream", sources.js) is no subject at all.
        const account = (name, title, extra = {}) => ({ card: { kind: 'post', title, text: '', at: ago(5), subject: newUserSubjectId(), actor: { name }, ...extra }, row: { origin: 'user' } });
        assert.deepStrictEqual(searchExamples([
            account('Al', 'Coral gardens'),
            account('Art', 'Starting watercolor'),
            account('Sam', '3D printing guide'),
            account('Kim', 'Kim went live: a stream', { kind: 'live' }),
            account('Lee', 'Recording: A stream', { kind: 'video' }),
            account('Mo', '312 people watched a creator live', { kind: 'stream' }),
            account('Joy', "Joy's Stream", { kind: 'stream' }),
            account('민아', '민아의 서울 사진'),
        ], { now }).map((x) => `${x.reason}:${x.text}`), ['title:Coral gardens', 'title:Starting watercolor', 'title:3D printing guide',
            'person:Kim', 'person:Lee', 'person:Mo', 'person:Joy', 'person:민아']);
        assert.deepStrictEqual(viewerLanguages('pt-BR;q=0.5, es, *;q=0.1'), ['es', 'pt']);
        assert.deepStrictEqual(viewerLanguages(''), []);
        console.log('feed-examples-real-posts: only real subjects and account names; adverts, codes, tests and new signed-out text never');
    } finally {
        server.close();
    }
})().catch((err) => { console.error(err); process.exit(1); });
