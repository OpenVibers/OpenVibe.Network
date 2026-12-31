'use strict';
// Views on everything (12-25, the owner: "add the views feature to everything else, like pastes and posts"): a
// person's public page shows its own network:profile number beside the handle, and every card it draws of an item
// with a view ref (Lately on OpenVibe from the feed, the person's Community pastes) carries that ref as data-ov-view
// (site network) and a <span data-ov-view-count> in its meta line, which openvibe-shared's ov-views.js fills. The ref
// is the one the feed reads (views/counts refOf), so a picture is Media's object. A hidden profile, a test account,
// a DNT/GPC request, a followers-only item and an adults-only or burn-after-reading paste carry neither.
//   node --import ./test/helpers/pg-preload.mjs test/profile-view-counts.test.js
const assert = require('assert');
const express = require('express');
const { parseHTML } = require('linkedom');
const { getDb } = require('../server/db/database');
const { createPublicProfiles } = require('../server/profile/public');

const A = 'usr_01JZ0000000000000000000AAA';
const T = 'usr_01JZ0000000000000000000TTT';
const H = 'usr_01JZ0000000000000000000HHH';

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    await db.prepare(`INSERT INTO users (id, username, password_hash, role, display_name, subject_id, profile_public, is_test) VALUES
        (91, 'ana', 'x', 'user', 'Ana', '${A}', 1, 0), (92, 'tess', 'x', 'user', 'Tess', '${T}', 1, 1), (93, 'hidden', 'x', 'user', 'Hid', '${H}', 0, 0)`).run();
    const feed = (service, type, id, kind, title, url, subject, visibility = 'public') => db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name,
        actor_subject, visibility, occurred_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-12-20T10:00:00Z')`).run(service, type, id, kind, title, url, service, service, subject, visibility);
    await feed('pics', 'picture', 'pic_1', 'pic', 'A sunset', 'https://openvibe.pics/p/pic_1', A);
    await feed('blog', 'post', 'hello-world', 'post', 'Hello world', 'https://openvibe.blog/hello-world', A);
    await feed('community', 'post', 'fo1', 'post', 'Followers only', 'https://openvibe.community/p/fo1', A, 'followers');
    await feed('blog', 'post', 'tess-post', 'post', 'Tess writes', 'https://openvibe.blog/tess-post', T);
    await feed('blog', 'post', 'hid-post', 'post', 'Hidden writes', 'https://openvibe.blog/hid-post', H);

    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    const fetchImpl = async (url) => {
        const u = new URL(String(url));
        if (u.pathname === '/api/pastes/by-user/ana') return json(200, { subject_id: A, pastes: [
            { subject_id: A, slug: 'first-paste', title: 'A public note', visibility: 'public' },
            { subject_id: A, slug: 'adult-paste', title: 'Grown-up note', visibility: 'public', is_nsfw: 1 },
            { subject_id: A, slug: 'burn-paste', title: 'Read once', visibility: 'public', burn_after_read: true },
        ] });
        if (u.pathname === `/api/v1/people/${A}/spaces`) return json(200, { spaces: [
            { id: 'spc_' + '0'.repeat(26), slug: 'fixture-space', name: 'Fixture Space' },
            { slug: 'old-space', name: 'Old Space' },
        ] });
        return json(404, { code: 'unknown' });
    };
    const profiles = createPublicProfiles({ db, fetchImpl, liveUrl: 'http://x.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', inventoryUrl: 'http://x.test', questUrl: 'http://x.test', playUrl: 'http://x.test', now: () => Date.parse('2026-12-26T12:00:00Z'), log: { warn() {} } });
    const app = express();
    app.get('/@:username', profiles.pageHandler);
    app.use((req, res) => res.status(404).send('not found'));
    const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const get = async (p, headers = {}) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, { headers }); assert.strictEqual(r.status, 200, p); return r.text(); };
    const cardsOf = (html) => [...parseHTML(html).document.querySelectorAll('.pf-place a')].map((a) => ({
        title: a.querySelector('strong').textContent, ref: a.getAttribute('data-ov-view'), site: a.getAttribute('data-ov-view-site'),
        count: !!a.querySelector('.pf-meta [data-ov-view-count]'), line: [...a.querySelectorAll('.pf-meta-t, .pf-meta-w')].map((x) => x.textContent).join(''),
    }));

    try {
        // A public profile: its own number beside the handle, and every counted card its ref and its count place.
        let html = await get('/@ana');
        const doc = parseHTML(html).document;
        const own = doc.querySelector('.pf-handle [data-ov-view-count]');
        assert.ok(own, 'the handle line has the profile\'s count place');
        assert.strictEqual(own.getAttribute('data-ov-view-count'), `network:profile:${A}`, 'the profile counts under its one ref, the one OpenVibeViews.open sends');
        assert.ok(html.includes('<script src="/shared/ov-views.js" defer></script>'), 'the shared client that fills the count is loaded');
        const cards = cardsOf(html);
        const card = (title) => { const c = cards.find((x) => x.title === title); if (c) delete c.line; return c; };
        // The time stays readable beside the number: this year's item drops its year, so the line keeps one line.
        assert.strictEqual(cards.find((c) => c.title === 'A sunset').line, 'Picture · pics\u00a0·\u00a0Dec 20', 'the card\'s line says when, without this year');
        assert.ok(html.includes('<span class="pf-meta-w">&#160;·&#160;Dec 20</span><span class="pf-views" data-ov-view-count></span>'), 'the time and the number stand together, after what and where');
        assert.deepStrictEqual(card('A sunset'), { title: 'A sunset', ref: 'media:object:pic_1', site: 'network', count: true }, 'a picture counts as Media\'s object, as the feed reads it');
        assert.deepStrictEqual(card('Hello world'), { title: 'Hello world', ref: 'blog:post:hello-world', site: 'network', count: true }, 'a post carries its source ref and the count place');
        assert.deepStrictEqual(card('A public note'), { title: 'A public note', ref: 'community:paste:first-paste', site: 'network', count: true }, 'a paste carries community:paste:<slug> and the count place');
        assert.ok(!card('Followers only'), 'a followers-only item is not on the public page');
        for (const t of ['Grown-up note', 'Read once']) assert.deepStrictEqual(card(t), { title: t, ref: null, site: null, count: false }, `${t}: an adults-only or burn-after-reading paste is not counted and says nothing`);
        assert.deepStrictEqual(card('Fixture Space'), { title: 'Fixture Space', ref: 'space:space:spc_' + '0'.repeat(26), site: 'network', count: true }, 'a Space card carries its immutable gallery ref and count place');
        assert.deepStrictEqual(card('Old Space'), { title: 'Old Space', ref: null, site: null, count: false }, 'an older row without an id is still a card');
        const again = cardsOf(await get('/@ana')).find(c => c.title === 'Fixture Space');
        assert.deepStrictEqual([again.ref, again.site, again.count], ['space:space:spc_' + '0'.repeat(26), 'network', true], 'a second render uses the same cached display ref');
        assert.strictEqual(doc.querySelectorAll('[data-ov-view]').length, 4, 'only the four countable cards are tracked');
        assert.strictEqual(doc.querySelectorAll('[data-ov-view-count]').length, 5, 'the profile and the four cards show a number');

        // DNT or GPC: nothing is counted, so no card carries a ref and nothing says a number.
        for (const [header, value] of [['DNT', '1'], ['Sec-GPC', '1']]) {
            html = await get('/@ana', { [header]: value });
            assert.ok(html.includes('Hello world'), `${header}: the cards are still shown`);
            assert.ok(!html.includes('data-ov-view'), `${header}: no ref and no count place`);
        }
        // A test account and a hidden profile: no ref, no count place, no subject.
        html = await get('/@tess');
        assert.ok(html.includes('Tess writes') && !html.includes('data-ov-view'), 'a test account\'s page counts nothing and says nothing');
        html = await get('/@hidden');
        assert.ok(html.includes('This profile is private.') && !html.includes('data-ov-view') && !html.includes(H), 'a hidden profile shows no count and no subject');
    } finally { srv.close(); }
    console.log('profile view counts: the profile and its cards carry one ref and a count place; private, test and DNT carry none');
})().catch((err) => { console.error(err); process.exit(1); });
