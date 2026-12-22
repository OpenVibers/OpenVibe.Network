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
    const state = { streams: [], channel: CHANNEL, down: false };
    const reads = [];
    const fetchImpl = async (url) => {
        const u = new URL(url);
        if (u.pathname === `/api/streams/channel/by-subject/${A}`) reads.push(u.search);
        const body = !state.down && u.pathname === `/api/streams/channel/by-subject/${A}` ? { channel: state.channel, streams: state.streams, vods: [] } : null;
        return { ok: !!body, status: body ? 200 : (state.down ? 503 : 404), json: async () => body };
    };
    let clock = 1_000_000;
    const profiles = createPublicProfiles({ db: null, fetchImpl, now: () => clock, liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
    return { state, reads, profiles, tick: (ms) => { clock += ms; } };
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
    assert.deepStrictEqual(w.reads, ['?vodLimit=3&vodOrderBy=newest&clipLimit=1'], 'cold: one read of Live serves the card and the live state');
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
    assert.deepStrictEqual([page.places.live.is_live, page.places.live.stream_title, page.places.live.picture], [false, undefined, undefined], 'Live down: unknown is not live');
    html = publicPlacesHtml(page.places);
    assert.ok(!html.includes('<img') && html.includes('pf-place-i--live') && html.includes('Live channel'), 'Live down: the fallback mark');
    const downReads = w.reads.length;
    await w.profiles.pageOf(user);
    assert.strictEqual(w.reads.length, downReads, 'Live down is not asked again on every view');
    // Another person's channel in the answer is never this person's live state.
    w.state.down = false;
    w.state.channel = { ...CHANNEL, subject_id: 'usr_01JZ0000000000000000000BBB' };
    w.tick(LIVE_STATE_TTL_MS);
    assert.strictEqual((await w.profiles.pageOf(user)).places.live.is_live, false, 'not this person\'s channel');
    assert.strictEqual(w.reads.filter((q) => q !== '?pollOnly=1').length, 1, 'the places were read once in all of this');

    // Offline from the start: the channel card as before, the handle and no picture, even if a stale picture were in the data.
    live = await liveOf([]);
    assert.deepStrictEqual([live.is_live, live.picture, live.stream_title], [false, undefined, undefined]);
    html = publicPlacesHtml({ live: { ...live, picture: PIC() } });
    assert.ok(!html.includes('<img') && html.includes('<strong>@ana</strong><span>Live channel</span>'));
    // A picture that is not Live's alias is never drawn.
    html = publicPlacesHtml({ live: { ...live, is_live: true, picture: 'https://example.com/x.jpg' } });
    assert.ok(!html.includes('<img'));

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
