'use strict';
// Plan 196: a public profile's live card shows the stream on now as a fresh picture (Live's stream-<id>-live.jpg, its
// newest frame) with the stream's title. Never a picture unless every adult mark Live keeps says no (a missing or odd
// mark is a no), and what is on now is read apart from the five-minute places read, so a first frame, a new title, an
// end or a new stream shows on the next view. The places are the same object the HTML page, the JSON page read
// (GET /api/v1/people/@handle/page) and MCP's network.person_page.read return (pageOf).
//   node test/profile-live-picture.test.js
const assert = require('assert');
const { createPublicProfiles, publicPlacesHtml, PUBLIC_PLACE_TTL_MS, LIVE_STATE_TTL_MS } = require('../server/profile/public');

const A = 'usr_01JZ0000000000000000000AAA';
const user = { id: 1, username: 'ana', display_name: 'Ana', subject_id: A, identity_version: 1, profile_public: 1 };
const CHANNEL = { subject_id: A, is_nsfw: 0, force_nsfw: 0 };
const LABELS = { labels: [], suggested: [] };
/** A live stream row as Live's channel read gives it (streams.* : is_live, is_nsfw, content_labels). */
const stream = (over = {}) => ({ id: 9, is_live: 1, title: 'Building a <desk>', thumbnail_url: '/api/thumbnails/stream-9-1766300000000.jpg', is_nsfw: 0, content_labels: LABELS, ...over });
const PIC = (id = 9) => `https://openvibe.live/api/thumbnails/stream-${id}-live.jpg`;

/** A stand-in Live whose answer the test changes between views; every read it is asked is kept in `reads`. */
function fakeLive() {
    const state = { streams: [], channel: CHANNEL, down: false, missing: false, notJson: false };
    const reads = [];
    const held = [];
    const ctl = { hold: false, release: () => { for (const go of held.splice(0)) go(); } };
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname === `/api/streams/channel/by-subject/${A}`) reads.push(u.search);
        // What Live says is taken when the read starts; a held read answers it only when released.
        const body = !state.down && !state.missing && u.pathname === `/api/streams/channel/by-subject/${A}` ? { channel: state.channel, streams: state.streams, vods: [] } : null;
        const answer = state.notJson ? { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }
            : { ok: !!body, status: body ? 200 : (state.down ? 503 : 404), json: async () => body || { error: 'Channel not found' } };
        if (ctl.hold) await new Promise((go) => held.push(go));
        return answer;
    };
    let clock = 1_000_000;
    const profiles = createPublicProfiles({ db: null, fetchImpl, now: () => clock, liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
    return Object.assign(ctl, { state, reads, profiles, tick: (ms) => { clock += ms; } });
}
async function liveOf(streams, channel = CHANNEL) {
    const live = fakeLive();
    Object.assign(live.state, { streams, channel });
    return (await live.profiles.pageOf(user)).places.live;
}

(async () => {
    assert.strictEqual(LIVE_STATE_TTL_MS, 15_000);
    assert.ok(LIVE_STATE_TTL_MS < PUBLIC_PLACE_TTL_MS);

    // On now with a frame and every mark clear: the picture is the always-newest alias, not the frame's own file name.
    let live = await liveOf([stream()]);
    assert.deepStrictEqual([live.is_live, live.picture, live.stream_title], [true, PIC(), 'Building a <desk>']);
    let html = publicPlacesHtml({ live });
    assert.ok(html.includes(`<span class="pf-place-pic pf-place-pic--live"><span class="pf-place-i pf-place-i--live" aria-hidden="true">`), 'the mark stays under the frame');
    assert.ok(html.includes(`<img src="${PIC()}" alt=""`), 'the card shows the frame');
    assert.ok(html.includes('<strong>Building a &lt;desk&gt;</strong>'), 'the stream title, escaped');
    assert.ok(html.includes('<span class="pf-live">Live now</span> · @ana'), 'still says live now and whose it is');

    // (1) Every mark Live's own adult check reads, and the channel's is_nsfw: adult, missing or odd means no picture.
    const noPicture = [
        ['stream marked adult', [stream({ is_nsfw: 1 })]],
        ['stream mark missing', [stream({ is_nsfw: undefined })]],
        ['stream mark odd', [stream({ is_nsfw: 'no' })]],
        ['stream forced adult', [stream({ force_nsfw: 1 })]],
        ['stream channel_force_nsfw', [stream({ channel_force_nsfw: 1 })]],
        ['stream channel forced adult', [stream({ channel: { force_nsfw: 1 } })]],
        ['stream channel unreadable', [stream({ channel: null })]],
        ['labelled 18+', [stream({ content_labels: { labels: ['18+'], suggested: [] } })]],
        ['labelled nudity', [stream({ content_labels: { labels: ['nudity'] } })]],
        ['18+ suggested', [stream({ content_labels: { labels: [], suggested: ['18+'] } })]],
        ['labels as Live\'s JSON text, 18+', [stream({ content_labels: '{"labels":["18+"],"suggested":[]}' })]],
        ['labels missing', [stream({ content_labels: undefined })]],
        ['labels null', [stream({ content_labels: null })]],
        ['labels malformed', [stream({ content_labels: '{not json' })]],
        ['labels not a list', [stream({ content_labels: { labels: '18+' } })]],
        ['a label this page does not know', [stream({ content_labels: { labels: ['explicit'] } })]],
        ['not live in this read', [stream({ is_live: 0 })]],
        ['live state missing', [stream({ is_live: undefined })]],
    ];
    for (const [why, streams] of noPicture) {
        live = await liveOf(streams);
        assert.strictEqual(live.picture, undefined, `no picture: ${why}`);
        html = publicPlacesHtml({ live });
        assert.ok(!html.includes('<img') && html.includes('pf-place-i--live'), `the mark only: ${why}`);
    }
    for (const [why, channel] of [
        ['channel forced adult', { ...CHANNEL, force_nsfw: 1 }],
        ['channel force mark missing', { subject_id: A, is_nsfw: 0 }],
        ['channel marked adult', { ...CHANNEL, is_nsfw: 1 }],
        ['channel adult mark missing', { subject_id: A, force_nsfw: 0 }],
        ['channel marks null', { subject_id: A, is_nsfw: null, force_nsfw: null }],
    ]) {
        live = await liveOf([stream()], channel);
        assert.strictEqual(live.picture, undefined, `no picture: ${why}`);
        assert.strictEqual(live.stream_title, 'Building a <desk>', 'the title still shows; only the picture is withheld');
    }
    // Live's bigint columns read as text are the same marks.
    live = await liveOf([stream({ is_live: '1', is_nsfw: '0', content_labels: JSON.stringify({ labels: ['language'], suggested: ['spoilers'] }) })], { subject_id: A, is_nsfw: '0', force_nsfw: '0' });
    assert.strictEqual(live.picture, PIC(), 'marks given as text still clear');

    // No frame yet, or an id that is not a number: no picture (the alias would answer 404).
    for (const s of [stream({ thumbnail_url: null }), stream({ id: '9/../x' })]) assert.strictEqual((await liveOf([s])).picture, undefined);

    // (2) Warm: the five-minute places read keeps the channel card; what is on now is read apart, at most 15 s old.
    const w = fakeLive();
    w.state.streams = [stream({ thumbnail_url: null })];
    let page = await w.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.picture], [true, undefined], 'cold: live, no frame yet');
    assert.deepStrictEqual(w.reads, ['?vodLimit=12&vodOrderBy=newest&clipLimit=1'], 'cold: one read of Live serves the card and the live state');
    // The first frame arrives: the next view after 15 s shows it, while the places stay cached.
    w.state.streams = [stream()];
    w.tick(5_000);
    assert.strictEqual((await w.profiles.pageOf(user)).places.live.picture, undefined, 'within 15 s: no read of Live at all');
    assert.strictEqual(w.reads.length, 1);
    w.tick(LIVE_STATE_TTL_MS);
    page = await w.profiles.pageOf(user);
    assert.strictEqual(page.places.live.picture, PIC(), 'warm: the first frame shows on the next view');
    assert.deepStrictEqual(w.reads.slice(1), ['?pollOnly=1'], 'the warm read is Live\'s cheap live-state read, not the video listing');
    html = publicPlacesHtml(page.places);
    assert.ok(html.includes(`<img src="${PIC()}"`) && html.includes('<strong>Building a &lt;desk&gt;</strong>'), 'warm HTML');

    // The title is edited.
    w.state.streams = [stream({ title: 'Sanding the top' })];
    w.tick(LIVE_STATE_TTL_MS);
    page = await w.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.stream_title, page.places.live.picture], ['Sanding the top', PIC()], 'a new title shows');
    // The stream is marked adult while live: the picture goes on the next view.
    w.state.streams = [stream({ title: 'Sanding the top', is_nsfw: 1 })];
    w.tick(LIVE_STATE_TTL_MS);
    assert.strictEqual((await w.profiles.pageOf(user)).places.live.picture, undefined, 'marked adult mid-stream: no picture');
    // The stream ends: the channel card, no old title or picture.
    w.state.streams = [];
    w.tick(LIVE_STATE_TTL_MS);
    page = await w.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title, page.places.live.picture], [false, undefined, undefined], 'ended');
    html = publicPlacesHtml(page.places);
    assert.ok(!html.includes('<img') && html.includes('<strong>@ana</strong><span>Live channel</span>'), 'ended: the channel card');
    // A new stream replaces it: its own id, title and frame.
    w.state.streams = [stream({ id: 10, title: 'Part two', thumbnail_url: '/api/thumbnails/stream-10-1.jpg' })];
    w.tick(LIVE_STATE_TTL_MS);
    page = await w.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title, page.places.live.picture], [true, 'Part two', PIC(10)], 'replaced');
    // Live cannot answer: the channel card with its mark, never the older title or picture.
    w.state.down = true;
    w.tick(LIVE_STATE_TTL_MS);
    page = await w.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title, page.places.live.picture], [undefined, undefined, undefined], 'Live down: unknown, neither live nor offline');
    html = publicPlacesHtml(page.places);
    assert.ok(!html.includes('<img') && html.includes('pf-place-i--live') && html.includes('Live channel'), 'Live down: the fallback mark');
    const downReads = w.reads.length;
    await w.profiles.pageOf(user);
    assert.strictEqual(w.reads.length, downReads, 'Live down is not asked again on every view');
    // Another person's channel in the answer is never this person's live state.
    w.state.down = false;
    w.state.channel = { ...CHANNEL, subject_id: 'usr_01JZ0000000000000000000BBB' };
    w.tick(LIVE_STATE_TTL_MS);
    assert.strictEqual((await w.profiles.pageOf(user)).places.live.is_live, undefined, 'not this person\'s channel: unknown');
    assert.strictEqual(w.reads.filter((q) => q !== '?pollOnly=1').length, 1, 'the places were read once in all of this');

    // profile-live-picture::recovery-reversed-reads-end-and-unknown
    // (a) Live down at a cold view: no card yet, and the card is back with its live state on the first view 15 s after
    // Live answers again, from the live-state read; not after the places' five minutes.
    const r = fakeLive();
    r.state.down = true;
    r.state.streams = [stream()];
    page = await r.profiles.pageOf(user);
    assert.strictEqual(page.places.live, undefined, 'cold outage: no card while Live cannot say whose channel it is');
    r.state.down = false;
    r.tick(LIVE_STATE_TTL_MS);
    page = await r.profiles.pageOf(user);
    assert.ok(page.places.live, 'cold outage: the card is back on the next view after 15 s, not after five minutes');
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title, page.places.live.picture, page.places.live.url],
        [true, 'Building a <desk>', PIC(), `https://openvibe.live/u/${A}`], 'cold outage: recovered with what is on now');
    assert.deepStrictEqual(r.reads, ['?vodLimit=12&vodOrderBy=newest&clipLimit=1', '?pollOnly=1'], 'recovered by the live-state read alone');
    html = publicPlacesHtml(page.places);
    assert.ok(html.includes(`<img src="${PIC()}"`) && html.includes('<span class="pf-live">Live now</span> · @ana'), 'recovered HTML');
    // Recovered to "offline" too: a confirmed channel that is not live is the channel card.
    r.state.streams = [];
    r.tick(LIVE_STATE_TTL_MS);
    page = await r.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title], [false, undefined], 'recovered offline');
    // An answer naming someone else's channel never brings the card back.
    const r2 = fakeLive();
    r2.state.down = true;
    await r2.profiles.pageOf(user);
    Object.assign(r2.state, { down: false, channel: { ...CHANNEL, subject_id: 'usr_01JZ0000000000000000000BBB' }, streams: [stream()] });
    r2.tick(LIVE_STATE_TTL_MS);
    assert.strictEqual((await r2.profiles.pageOf(user)).places.live, undefined, 'cold outage: another person\'s channel is no card');

    // (b) Reads that land out of order: an older full read never replaces what a newer live-state read said.
    const o = fakeLive();
    o.state.streams = [stream({ title: 'Old title' })];
    await o.profiles.pageOf(user);                                      // places warm for identity_version 1
    o.tick(LIVE_STATE_TTL_MS);
    o.hold = true;                                                      // the next read answers late, with what Live said then
    const older = o.profiles.pageOf({ ...user, identity_version: 2 });  // a new places key: a full read, started first
    await new Promise((res) => setImmediate(res));
    o.hold = false;
    o.state.streams = [stream({ title: 'New title' })];
    page = await o.profiles.pageOf(user);                               // the live-state read, started later, answers first
    assert.strictEqual(page.places.live.stream_title, 'New title');
    o.release();                                                        // now the older full read lands
    assert.strictEqual((await older).places.live.stream_title, 'New title', 'the older full read does not bring back the old title');
    page = await o.profiles.pageOf(user);
    assert.strictEqual(page.places.live.stream_title, 'New title', 'nor does it replace the newer title for the next view');
    // The same with an end: an older read that saw the stream live does not say "Live now" after a newer read saw it end.
    o.tick(LIVE_STATE_TTL_MS);
    o.state.streams = [stream({ title: 'Old title' })];
    o.hold = true;
    const olderLive = o.profiles.pageOf({ ...user, identity_version: 3 });
    await new Promise((res) => setImmediate(res));
    o.hold = false;
    o.state.streams = [];
    page = await o.profiles.pageOf(user);
    assert.strictEqual(page.places.live.is_live, false, 'ended in the newer read');
    o.release();
    for (const p of [(await olderLive).places, (await o.profiles.pageOf(user)).places]) {
        assert.deepStrictEqual([p.live.is_live, p.live.stream_title, p.live.picture], [false, undefined, undefined], 'an older live answer does not undo the end');
        assert.ok(!publicPlacesHtml(p).includes('Live now'));
    }
    // And with unknown: a newer read that failed is not undone by an older answer that still had the stream live.
    o.tick(LIVE_STATE_TTL_MS);
    o.state.streams = [stream({ title: 'Old title' })];
    o.hold = true;
    const olderUnknown = o.profiles.pageOf({ ...user, identity_version: 4 });
    await new Promise((res) => setImmediate(res));
    o.hold = false;
    o.state.down = true;
    assert.strictEqual((await o.profiles.pageOf(user)).places.live.is_live, undefined, 'Live down in the newer read: unknown');
    o.release();
    await olderUnknown;
    page = await o.profiles.pageOf(user);
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title], [undefined, undefined], 'an older live answer does not undo unknown');

    // (c) Only a stream Live says is live is "Live now": a listed stream that is not live, or ended, is the channel card.
    for (const [why, streams] of [
        ['is_live 0', [stream({ is_live: 0 })]],
        ['is_live missing', [stream({ is_live: undefined })]],
        ['is_live odd', [stream({ is_live: 'yes' })]],
        ['ended', [stream({ ended_at: '2026-12-22T10:00:00Z' })]],
        ['not an object', [null, 9]],
    ]) {
        live = await liveOf(streams);
        assert.deepStrictEqual([live.is_live, live.stream_title, live.picture], [false, undefined, undefined], `not live: ${why}`);
        html = publicPlacesHtml({ live });
        assert.ok(!html.includes('Live now') && html.includes('<strong>@ana</strong><span>Live channel</span>'), `the channel card: ${why}`);
    }
    // The stream that is live is the one shown, not one listed before it.
    live = await liveOf([stream({ is_live: 0, title: 'Yesterday' }), stream({ id: 10, title: 'Now', thumbnail_url: '/api/thumbnails/stream-10-1.jpg' })]);
    assert.deepStrictEqual([live.is_live, live.stream_title, live.picture], [true, 'Now', PIC(10)]);
    // An answer with no stream list is unknown, not offline and not live.
    live = await liveOf(undefined);
    assert.deepStrictEqual([live.is_live, live.stream_title, live.picture], [undefined, undefined, undefined], 'no stream list');

    // Offline from the start: the channel card as before, the handle and no picture, even if a stale picture were in the data.
    live = await liveOf([]);
    assert.deepStrictEqual([live.is_live, live.picture, live.stream_title], [false, undefined, undefined]);
    html = publicPlacesHtml({ live: { ...live, picture: PIC() } });
    assert.ok(!html.includes('<img') && html.includes('<strong>@ana</strong><span>Live channel</span>'));
    // A picture that is not Live's alias is never drawn.
    html = publicPlacesHtml({ live: { ...live, is_live: true, picture: 'https://example.com/x.jpg' } });
    assert.ok(!html.includes('<img'));

    // profile-live-picture::unknown-is-not-offline-and-404-is-no-channel
    // (d) Live unable to say while the person is live (5xx, a page that is not JSON, no stream list, someone else's
    // channel) is unknown in the JSON and MCP reads: no is_live, never a false "not live". The HTML is the plain card.
    for (const [why, fail] of [
        ['Live answers 503', (l) => { l.state.down = true; }],
        ['Live answers 200 with a page that is not JSON', (l) => { l.state.notJson = true; }],
        ['no stream list', (l) => { l.state.streams = undefined; }],
        ['someone else\'s channel', (l) => { l.state.channel = { ...CHANNEL, subject_id: 'usr_01JZ0000000000000000000BBB' }; }],
    ]) {
        const u = fakeLive();
        u.state.streams = [stream()];
        assert.strictEqual((await u.profiles.pageOf(user)).places.live.is_live, true, `live before: ${why}`);
        fail(u);
        u.tick(LIVE_STATE_TTL_MS);
        live = (await u.profiles.pageOf(user)).places.live;
        assert.ok(live && !('is_live' in live), `unknown is not "not live": ${why}`);
        assert.deepStrictEqual([live.stream_title, live.picture, live.url], [undefined, undefined, `https://openvibe.live/u/${A}`], `the plain card: ${why}`);
        html = publicPlacesHtml({ live });
        assert.ok(!html.includes('Live now') && !html.includes('<img') && html.includes('<strong>@ana</strong><span>Live channel</span>'), `the plain card HTML: ${why}`);
    }
    // A person with no Live channel: Live's 404 is "no channel", kept with the places for five minutes like before, not
    // an unknown that asks Live again every 15 s.
    const none = fakeLive();
    none.state.missing = true;
    for (let i = 0; i < 4; i++) {
        assert.strictEqual((await none.profiles.pageOf(user)).places.live, undefined, 'no channel: no card');
        none.tick(LIVE_STATE_TTL_MS + 1);
    }
    assert.deepStrictEqual(none.reads, ['?vodLimit=12&vodOrderBy=newest&clipLimit=1'], 'no channel: one read of Live in five minutes');
    none.tick(PUBLIC_PLACE_TTL_MS);
    await none.profiles.pageOf(user);
    assert.strictEqual(none.reads.length, 2, 'asked again when the places are read again');
    // Live down is still unknown (not "no channel"): the card comes back from the live-state read (a, above).

    // The person turned their live channel off for the page: no card, no picture.
    const off = fakeLive();
    off.state.streams = [stream()];
    assert.strictEqual((await off.profiles.pageOf({ ...user, public_page_places: '{"live":false}' })).places.live, undefined);
    // A hidden profile reads nothing from Live at all.
    const hidden = fakeLive();
    hidden.state.streams = [stream()];
    assert.strictEqual((await hidden.profiles.pageOf({ ...user, profile_public: 0 })).places.live, undefined);
    assert.deepStrictEqual(hidden.reads, []);

    console.log('ok profile-live-picture');
})().catch((err) => { console.error(err); process.exit(1); });
