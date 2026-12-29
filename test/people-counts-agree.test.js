'use strict';
// How many people (12-27, the owner: the menu's "Today on OpenVibe" said 2 people, the footer 165 people today): the
// footer, the menu's Today and the feed's Report cards read one function, say which count each number is, and give the
// same number for the same thing in one minute. Then: two reads at once, a reading that comes back late, a source that
// fails, and rows written before this change.
//   npm test -- people-counts-agree
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const seen = require('../server/frame/seen');
const counts = require('../server/frame/people-counts');
const peopleCounts = counts;
const { createToday } = require('../server/frame/today');
const { createFrameService } = require('../server/frame/service');
const { createFeedApi } = require('../server/feed/api');

const REAL = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7A';
const OTHER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7B';
const PROBE = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7C';
const BANNED = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7D';
const LATER = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7E';
const MIN = 60_000;

(async () => {
    const log = console.log; console.log = () => {};
    const db = getDb();
    console.log = log;
    let NOW = Date.parse('2026-12-27T14:00:05Z');
    const DAY = '2026-12-27';
    await db.prepare(`INSERT INTO users (username, password_hash, subject_id, is_test, is_banned) VALUES
        ('pc_real', 'x', ?, 0, 0), ('pc_other', 'x', ?, 0, 0), ('pc_probe', 'x', ?, 1, 0), ('pc_banned', 'x', ?, 0, 1), ('pc_later', 'x', ?, 0, 0)`)
        .run(REAL, OTHER, PROBE, BANNED, LATER);
    const beat = new Date(NOW - 3600_000).toISOString();
    const heartbeat = (s, at) => db.prepare('INSERT INTO person_presence (subject_id, last_heartbeat_at, updated_at) VALUES (?, ?, ?)').run(s, at, at);
    for (const s of [REAL, OTHER, PROBE, BANNED]) await heartbeat(s, beat);
    // 163 browsers came today before this process started (frame/visitors.js keeps them through an update).
    await db.prepare("INSERT INTO frame_visitors (day, host, v) SELECT ?, '*guests', 'g' || i FROM generate_series(1, 163) i").run(DAY);
    seen.reset();
    seen.seenMember(REAL, 'live', NOW);
    seen.seenMember(PROBE, 'live', NOW);
    seen.seenMember(BANNED, null, NOW);
    seen.seenGuest('192.0.2.1', 'Mozilla/5.0 Firefox/130', NOW, 'live');
    seen.seenGuest('192.0.2.2', 'Mozilla/5.0 Safari/605', NOW, 'media-hub');

    // Report knows the day's new accounts: 2, the number the menu called "People".
    const report = async (url) => (String(url).includes('/api/v1/stats')
        ? { ok: true, status: 200, json: async () => ({ accounts: { daily: [{ day: DAY, n: 2 }] }, pageviews_daily: [{ day: DAY, n: 900 }] }) }
        : { ok: false, status: 404, json: async () => ({}) });
    const people = counts.createPeopleCounts({ db, seen, now: () => NOW });
    const menu = createToday({ reportUrl: 'https://report.test', fetchImpl: report, now: () => NOW, people });
    const footer = await createFrameService(db, { services: { live: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null,
        { now: () => NOW, people, today: () => menu.get() });
    const feed = createFeedApi({ db, config: { jwt: { issuer: 'network.test' }, feed: { reportUrl: 'https://report.test' } }, publicKey: 'x', fetchImpl: report,
        now: () => NOW, presence: seen, people, startCollectors: false, log: { warn() {}, info() {}, error() {} } });
    const app = express();
    app.use('/api/v1/feed', feed.router);
    app.use('/api/v1/frame/today', menu.router);
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const cards = async () => {
        const r = await fetch(`${base}/api/v1/feed?limit=40`);
        const items = (await r.json()).items;
        const peak = items.find((c) => c.id === `f:report:peak:peak:${DAY}`);
        const where = items.find((c) => c.id === `f:report:where:where:${DAY}`);
        const fact = (label) => ((peak && peak.stat && peak.stat.facts) || []).find((f) => f.label === label)?.n;
        return { cache: r.headers.get('cache-control'), peak, where, today: fact('people today'), signedIn: fact('signed in today'),
            here: where ? where.counts.people : undefined, peakN: peak ? Number(/: ([\d,]+) /.exec(peak.title)[1].replace(/,/g, '')) : undefined };
    };
    const everywhere = async () => {
        const f = await footer.online('live');
        const m = await (await fetch(`${base}/api/v1/frame/today`)).json();
        return { f, m, c: await cards() };
    };

    try {
        // Rows an earlier release wrote today: a where card without the marker keeps its words until its next write.
        await db.prepare(`INSERT INTO feed_items (source_service, source_type, source_id, kind, title, url, site, site_name, origin, occurred_at, stat)
            VALUES ('report', 'where', ?, 'report', 'Online now: 9 people on OpenVibe', 'https://openvibe.report/stats', 'report', 'Report', 'system', ?, ?)`)
            .run(`where:${DAY}`, new Date(NOW - 10 * MIN).toISOString(), JSON.stringify({ at: new Date(NOW - 10 * MIN).toISOString(), facts: [{ label: 'on Live', n: 9 }] }));
        assert.strictEqual((await cards()).where.title, 'Online now: 9 people on OpenVibe', 'a where row from before this change is left as written');

        // The words: each number says which count it is.
        assert.deepStrictEqual({ ...counts.WORDS }, { here_now: 'here now', today: 'people today', signed_in: 'signed in today', peak: 'most at once today' });
        assert.strictEqual(await feed.sources.samplePeak(), 1);
        assert.ok(await feed.sources.reportCard() >= 1);
        let { f, m, c } = await everywhere();
        assert.deepStrictEqual(c.peak.stat.facts.slice(0, 2).map((x) => x.label), ['people today', 'signed in today'], "the peak card's side numbers say which count");
        assert.match(c.where.title, /^Online now: 3 people on 2 sites$/, 'the where card says it is who is on now');
        assert.match(c.peak.title, /^Most at once today: 3 people online together$/);
        for (const k of ['people_today', 'people_here_now', 'joined_today']) assert.ok(k in m, `the menu's answer names ${k}`);

        // One number for each thing, wherever it is shown. A test account and a banned one are in none of them.
        assert.strictEqual(f.total, 3, 'here now: one signed-in person and two guests');
        assert.strictEqual(m.people_here_now, 3);
        assert.strictEqual(c.here, 3);
        assert.strictEqual(f.today.people, 165, "today: the stored 163 browsers and the day's 2 signed-in people");
        assert.strictEqual(m.people_today, 165, "the menu's people today is the footer's, not the day's new accounts");
        assert.strictEqual(c.today, 165);
        assert.strictEqual(m.series[13].people, 165, "the menu's line ends on the same number");
        assert.strictEqual(m.joined_today, 2, 'new accounts keep their own name');
        assert.strictEqual(f.today.signed_in, 2);
        assert.strictEqual(c.signedIn, 2);
        assert.strictEqual(f.today.peak, 3);
        assert.strictEqual(c.peakN, 3);

        // More people come within the same minute: every place still says the minute's numbers, all alike.
        NOW += 50_000;
        seen.seenMember(LATER, 'live', NOW);
        await heartbeat(LATER, new Date(NOW).toISOString());
        seen.seenGuest('192.0.2.3', 'Mozilla/5.0 Chrome/131', NOW, 'live');
        ({ f, m, c } = await everywhere());
        assert.deepStrictEqual([f.total, m.people_here_now, c.here], [3, 3, 3], 'the same minute, the same here now');
        assert.deepStrictEqual([f.today.people, m.people_today, c.today], [165, 165, 165], 'the same minute, the same today');
        const left = Number(/max-age=(\d+)/.exec(c.cache)[1]);
        assert.ok(left <= 5, `a feed page with these numbers is kept no longer than its minute (${c.cache})`);
        const menuCache = (await fetch(`${base}/api/v1/frame/today`)).headers.get('cache-control');
        assert.ok(Number(/max-age=(\d+)/.exec(menuCache)[1]) <= 5, `nor is the menu's (${menuCache})`);

        // The next minute: the new numbers, everywhere, though the feed's cards were written a minute ago.
        NOW += 20_000;
        ({ f, m, c } = await everywhere());
        assert.deepStrictEqual([f.total, m.people_here_now, c.here], [5, 5, 5], 'here now moved together');
        assert.deepStrictEqual([f.today.people, m.people_today, c.today], [166, 166, 166], 'today moved together: one more signed in (a guest the memory alone saw is in the stored 163 by then)');
        assert.deepStrictEqual([f.today.peak, c.peakN], [5, 5], 'and the most at once');
        assert.match(c.where.title, /^Online now: 5 people on 2 sites$/);
        assert.deepStrictEqual(c.where.stat.facts, [{ label: 'on Live', n: 4 }, { label: 'on Video', n: 1 }], 'where they are, from the same reading');

        // Searching "Online now" or opening the card by its reference says the same 5, not the 3 its row was written with.
        const searched = await fetch(`${base}/api/v1/feed/search?q=${encodeURIComponent('Online now')}`);
        const hit = (await searched.json()).items.find((x) => x.id === `f:report:where:where:${DAY}`);
        assert.ok(hit, 'search finds the where card');
        assert.deepStrictEqual([hit.title, hit.counts.people], ['Online now: 5 people on 2 sites', 5], "search says this minute's here now, as the feed does");
        assert.ok(Number(/max-age=(\d+)/.exec(searched.headers.get('cache-control'))[1]) <= peopleCounts.secondsLeft(NOW), 'and is kept no longer than the minute');
        const byRef = await fetch(`${base}/api/v1/feed/items/ref?service=report&type=where&id=${encodeURIComponent(`where:${DAY}`)}`);
        assert.strictEqual((await byRef.json()).item.title, 'Online now: 5 people on 2 sites', 'the card by its reference says the same');
        assert.ok(Number(/max-age=(\d+)/.exec(byRef.headers.get('cache-control'))[1]) <= peopleCounts.secondsLeft(NOW), 'nor kept past its minute');
        const peakRef = await (await fetch(`${base}/api/v1/feed/items/ref?service=report&type=peak&id=${encodeURIComponent(`peak:${DAY}`)}`)).json();
        assert.strictEqual(peakRef.item.title, 'Most at once today: 5 people online together', 'and the peak card by its reference');

        // Fewer people a minute later: "most at once today" keeps what was seen, also between two samples, and the next sample stores it.
        const crowd = { n: 0 }, some = { snapshot: () => ({ members: new Map(), guests: crowd.n, guestSites: new Map() }) };
        let tick = Date.parse('2026-12-26T10:00:00Z');
        const day26 = counts.createPeopleCounts({ db, seen: some, now: () => tick }), most = [];
        for (const n of [5, 3, 6, 2]) { crowd.n = n; tick += MIN; const r = await day26.read(); most.push(r.today.peak); if (n === 3) assert.strictEqual(r.today.peak_at, '2026-12-26T10:01:00.000Z'); }
        assert.deepStrictEqual(most, [5, 5, 6, 6], 'the most at once never goes down within a day');
        crowd.n = 1; tick = Date.parse('2026-12-27T00:00:30Z');
        assert.ok((await counts.createPeopleCounts({ db: { prepare: (q) => (/feed_peaks/.test(q) ? { get: async () => undefined } : db.prepare(q)) }, seen: some, now: () => tick }).read()).today.peak === 1, 'a new day starts again');

        // Two calls at once: one reading.
        let reads = 0;
        const counting = { prepare(sql) { if (/subject_id = ANY/.test(sql)) reads++; return db.prepare(sql); } };
        const two = counts.createPeopleCounts({ db: counting, seen, now: () => NOW });
        const [x, y] = await Promise.all([two.read(), two.read()]);
        assert.strictEqual(reads, 1, 'two callers in one minute share one reading');
        assert.strictEqual(x, y);

        // A reading that comes back after its minute: the next minute's callers do not get it.
        let release;
        const held = new Promise((r) => { release = r; });
        let slow = true;
        const slowDb = { prepare(sql) {
            const q = db.prepare(sql);
            if (!slow || !/subject_id = ANY/.test(sql)) return q;
            return { all: async (...a) => { await held; return q.all(...a); }, get: (...a) => q.get(...a) };
        } };
        const late = counts.createPeopleCounts({ db: slowDb, seen, now: () => NOW });
        const first = late.read();
        NOW += MIN;
        slow = false;
        const next = await late.read();
        release();
        const old = await first;
        assert.notStrictEqual(old.at, next.at);
        assert.strictEqual((await late.read()).at, next.at, 'the late reading never takes the place of the new minute');
        assert.strictEqual((await late.read(NOW - MIN)).at, next.at, 'nor does a caller that still asks for the old minute');
        assert.strictEqual((await late.read()).at, next.at);

        // Midnight between the menu's two parts: the answer is one day's.
        let clock = Date.parse('2026-12-27T23:59:59Z');
        const crossing = { daily: async () => new Map(), read: async (at) => { const day = new Date(at).toISOString().slice(0, 10); return { day, here_now: { n: 1 }, today: { n: day === '2026-12-28' ? 9 : 165 } }; } };
        const night = createToday({ reportUrl: 'https://report.test', now: () => clock, people: crossing, fetchImpl: async (url) => { const r = await report(url); clock += 2000; return r; } });
        const over = await night.get();
        assert.deepStrictEqual([over.day, over.people_today, over.series[13].day, over.series[13].people], ['2026-12-28', 9, '2026-12-28', 9]);

        // A source that fails is no number, never a zero, and is read again by the next caller.
        let failing = true;
        const broken = { prepare(sql) {
            if (failing && /subject_id = ANY/.test(sql)) return { all: async () => { throw new Error('database away'); } };
            return db.prepare(sql);
        } };
        const warn = console.warn; console.warn = () => {};
        const away = counts.createPeopleCounts({ db: broken, seen, now: () => NOW });
        const awayMenu = createToday({ reportUrl: 'https://report.test', fetchImpl: report, now: () => NOW, people: away });
        const awayFooter = await createFrameService(db, { services: { live: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null,
            { now: () => NOW, people: away });
        const fo = await awayFooter.online('live');
        assert.deepStrictEqual([fo.total, fo.members, fo.guests], [null, null, null], 'the footer says nothing rather than 0 here now');
        assert.strictEqual((await awayMenu.get()).people_here_now, null, 'and so does the menu');
        assert.strictEqual(typeof fo.today.people, 'number', 'what could be read is still shown');
        const awayApp = express(); awayApp.use('/api/frame', awayFooter.router); awayApp.use('/menu', awayMenu.router);
        const awayServer = await new Promise((r) => { const s = awayApp.listen(0, '127.0.0.1', () => r(s)); });
        const ask = async (path) => { const r = await fetch(`http://127.0.0.1:${awayServer.address().port}${path}`); return [r.headers.get('cache-control'), await r.json()]; };
        for (const path of ['/api/frame/online?site=live', '/menu']) assert.strictEqual((await ask(path))[0], 'no-store', `${path} without its number is kept nowhere`);
        failing = false;
        const [kept, footerNow] = await ask('/api/frame/online?site=live');
        assert.ok(footerNow.total > 0 && /^public, max-age=/.test(kept), 'the footer has its number again with the next question');
        await new Promise((r) => awayServer.close(r));
        assert.strictEqual((await away.read()).here_now.n > 0, true, 'a failed reading is not kept for the minute');
        console.warn = warn;

        // An observed high is kept even when the day's queries fail in the reading that saw it: 6, then 9 with today failing, then 2.
        let peaksDown = false;
        const flaky = { prepare: (q) => (peaksDown && /FROM feed_peaks WHERE day/.test(q) ? { get: async () => { throw new Error('database away'); } } : db.prepare(q)) };
        let t24 = Date.parse('2026-12-24T10:00:00Z');
        const crowd24 = { n: 0 }, some24 = { snapshot: () => ({ members: new Map(), guests: crowd24.n, guestSites: new Map() }) };
        const day24 = counts.createPeopleCounts({ db: flaky, seen: some24, now: () => t24 });
        console.warn = () => {};
        crowd24.n = 6; assert.strictEqual((await day24.read()).today.peak, 6);
        crowd24.n = 9; t24 += MIN; peaksDown = true;
        const failed = await day24.read();
        assert.deepStrictEqual([failed.here_now.n, failed.today], [9, null], 'here now 9, today unreadable');
        crowd24.n = 2; t24 += MIN; peaksDown = false;
        const after = (await day24.read()).today;
        console.warn = warn;
        assert.deepStrictEqual([after.peak, after.peak_at], [9, '2026-12-24T10:01:00.000Z'], 'the 9 seen while the day could not be read is the most at once');

        // Someone who turns Invisible while the footer's answer waits on the counts is not named in it.
        await db.prepare('UPDATE users SET online_listed = 1 WHERE subject_id = ?').run(REAL);
        await db.prepare("UPDATE person_presence SET show_status = 1, state = 'auto' WHERE subject_id = ?").run(REAL);
        let letGo = null, signal = null, begun = null;
        const arm = () => { begun = new Promise((r) => { signal = r; }); };
        const waiting = { read: (at) => new Promise((r) => { letGo = () => r(people.read(at)); signal(); }), daily: people.daily };
        const quiet = await createFrameService(db, { services: { live: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null,
            { now: () => NOW, people: { read: (at) => people.read(at), daily: people.daily } });
        assert.deepStrictEqual((await quiet.online('live')).people.map((p) => p.username), ['pc_real'], 'listed, status shown: named');
        const watched = await createFrameService(db, { services: { live: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null,
            { now: () => NOW, people: waiting });
        const goInvisible = async () => {
            await db.prepare("UPDATE person_presence SET state = 'invisible' WHERE subject_id = ?").run(REAL);
            seen.choicesChanged();
        };
        arm();
        const pending = watched.online('live');
        await begun;   // the footer is waiting on the counts
        await goInvisible();
        letGo();
        const answered = await pending;
        assert.deepStrictEqual(answered.people, [], 'turned Invisible during the wait: not named');
        assert.ok(!JSON.stringify(answered).includes('pc_real'), 'nowhere in the answer');
        // The same through GET /api/frame/online, the read every footer makes (and /api/chrome, the same router).
        await db.prepare("UPDATE person_presence SET state = 'auto' WHERE subject_id = ?").run(REAL);
        seen.choicesChanged();
        arm();
        const footApp = express(); footApp.use('/api/frame', watched.router);
        const footServer = await new Promise((r) => { const sv = footApp.listen(0, '127.0.0.1', () => r(sv)); });
        const asked = fetch(`http://127.0.0.1:${footServer.address().port}/api/frame/online?site=live`).then(async (r) => [r.headers.get('cache-control'), await r.json()]);
        await begun;   // the route is waiting on the counts
        await goInvisible();
        letGo();
        const [, viaRoute] = await asked;
        await new Promise((r) => footServer.close(r));
        assert.deepStrictEqual(viaRoute.people, [], 'the route names nobody who turned Invisible during the wait');
        watched.stop && watched.stop(); quiet.stop && quiet.stop();

        // A reading that waited past midnight does not take the day's store back: the new day's guest is still counted.
        seen.reset();
        const eve = Date.parse('2026-12-27T23:59:50Z');
        seen.seenMember(REAL, 'live', eve);
        let unblock;
        const blocked = new Promise((r) => { unblock = r; });
        let hold = true;
        const lateDb = { prepare(sql) {
            const q = db.prepare(sql);
            if (!hold || !/subject_id = ANY/.test(sql)) return q;
            return { all: async (...a) => { await blocked; return q.all(...a); }, get: (...a) => q.get(...a) };
        } };
        let t28 = eve + 5000;
        const midnight = counts.createPeopleCounts({ db: lateDb, seen, now: () => t28 });
        const stale = midnight.read();
        t28 = Date.parse('2026-12-28T00:00:10Z');
        seen.seenGuest('192.0.2.9', 'Mozilla/5.0 Firefox/131', t28, 'live');
        hold = false;
        unblock();
        await stale;
        assert.deepStrictEqual(seen.today(t28), { day: '2026-12-28', members: 0, guests: 1 }, "the late reading left the new day's guest in place");
        t28 = Date.parse('2026-12-28T00:01:05Z');
        const morning = await midnight.read();
        assert.strictEqual(morning.here_now.guests, 1, 'the next minute still sees the guest here now');
        assert.ok(morning.today.guests >= 1, 'and today');
        seen.reset();

        // The footer's faces and its guests' split are of the people its number counted: someone who comes later in the
        // same minute is not named under a count that leaves them out (14:00:40 named 2 members and 1 guest under "1 here now").
        for (const s of [OTHER, LATER]) {
            await db.prepare('UPDATE users SET online_listed = 1 WHERE subject_id = ?').run(s);
            await db.prepare("UPDATE person_presence SET show_status = 1, state = 'auto' WHERE subject_id = ?").run(s);
        }
        let t29 = Date.parse('2026-12-29T09:00:05Z');
        seen.seenMember(OTHER, 'live', t29);
        const pc29 = counts.createPeopleCounts({ db, seen, now: () => t29 });
        const strip = await createFrameService(db, { services: { live: { internalUrl: 'http://127.0.0.1:1' }, report: { internalUrl: 'http://127.0.0.1:1' } } }, null,
            { now: () => t29, people: pc29 });
        const stripApp = express(); stripApp.use('/api/frame', strip.router);
        const stripServer = await new Promise((r) => { const sv = stripApp.listen(0, '127.0.0.1', () => r(sv)); });
        const viaStrip = async () => (await fetch(`http://127.0.0.1:${stripServer.address().port}/api/frame/online?site=live`)).json();
        const shown = (o) => ({ total: o.total, members: o.members, guests: o.guests, named: o.people.map((p) => p.username).sort(), split: o.guest_sites.reduce((a, g) => a + g.n, 0) });
        assert.deepStrictEqual(shown(await strip.online('live')), { total: 1, members: 1, guests: 0, named: ['pc_other'], split: 0 });
        t29 += 30_000;   // past the list's own 30 seconds, still in the minute
        seen.seenMember(LATER, 'live', t29);
        seen.seenGuest('192.0.2.10', 'Mozilla/5.0 Firefox/132', t29, 'live');
        t29 += 5_000;
        assert.deepStrictEqual(shown(await strip.online('live')), { total: 1, members: 1, guests: 0, named: ['pc_other'], split: 0 },
            'the same minute: no face and no guest the number beside them leaves out');
        assert.deepStrictEqual(shown(await viaStrip()), { total: 1, members: 1, guests: 0, named: ['pc_other'], split: 0 }, 'and so says GET /api/frame/online');
        t29 = Date.parse('2026-12-29T09:01:05Z');
        assert.deepStrictEqual(shown(await viaStrip()), { total: 3, members: 2, guests: 1, named: ['pc_later', 'pc_other'], split: 1 }, 'the next minute: all of them, together');
        // The list made from the reading's snapshot still follows people's choices within the minute.
        await db.prepare("UPDATE person_presence SET state = 'invisible' WHERE subject_id = ?").run(LATER);
        seen.choicesChanged();
        assert.deepStrictEqual(shown(await viaStrip()).named, ['pc_other'], 'turned Invisible in the minute: no longer named');
        await new Promise((r) => stripServer.close(r));
        strip.stop && strip.stop();
        seen.reset();
    } finally {
        await new Promise((r) => server.close(r));
        footer.stop && footer.stop();
        feed.stop && feed.stop();
    }
    console.log('people counts: the footer, the menu and the feed say which count, and give one number for each in a minute');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
