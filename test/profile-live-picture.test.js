'use strict';
// Plan 196: a public profile's live card shows the stream on now as a fresh picture (Live's stream-<id>-live.jpg, its
// newest frame) with the stream's title, and never a picture of a stream marked adult or one Live has no frame for.
//   node test/profile-live-picture.test.js
const assert = require('assert');
const { createPublicProfiles, publicPlacesHtml } = require('../server/profile/public');

const A = 'usr_01JZ0000000000000000000AAA';
const user = { id: 1, username: 'ana', display_name: 'Ana', subject_id: A, identity_version: 1, profile_public: 1 };

/** A stand-in Live that answers the channel read with these streams (and this channel mark); nothing else exists. */
function profilesWith(streams, channel = {}) {
    const fetchImpl = async (url) => {
        const path = new URL(url).pathname;
        const body = path === `/api/streams/channel/by-subject/${A}` ? { channel: { subject_id: A, ...channel }, streams, vods: [] } : null;
        return { ok: !!body, status: body ? 200 : 404, json: async () => body };
    };
    return createPublicProfiles({ db: null, fetchImpl, liveUrl: 'http://live.test', communityUrl: 'http://x.test', spaceUrl: 'http://x.test', log: { warn() {} } });
}
const liveOf = async (streams, channel) => (await profilesWith(streams, channel).pageOf(user)).places.live;
const PIC = 'https://openvibe.live/api/thumbnails/stream-9-live.jpg';

(async () => {
    // On now with a frame: the picture is the always-newest alias, not the frame's own file name that is deleted on the next.
    let live = await liveOf([{ id: 9, title: 'Building a <desk>', thumbnail_url: '/api/thumbnails/stream-9-1766300000000.jpg', is_nsfw: 0 }]);
    assert.deepStrictEqual([live.is_live, live.picture, live.stream_title], [true, PIC, 'Building a <desk>']);
    let html = publicPlacesHtml({ live });
    assert.ok(html.includes(`<span class="pf-place-pic"><img src="${PIC}" alt=""`), 'the card shows the frame');
    assert.ok(html.includes('<strong>Building a &lt;desk&gt;</strong>'), 'the stream title, escaped');
    assert.ok(html.includes('<span class="pf-live">Live now</span> · @ana'), 'still says live now and whose it is');

    // A stream marked adult, by itself or by its channel, or with no mark at all: no picture, the title still shows.
    for (const [streams, channel] of [
        [[{ id: 9, title: 'Late show', thumbnail_url: '/api/thumbnails/stream-9-1.jpg', is_nsfw: 1 }], {}],
        [[{ id: 9, title: 'Late show', thumbnail_url: '/api/thumbnails/stream-9-1.jpg', is_nsfw: 0 }], { force_nsfw: 1 }],
        [[{ id: 9, title: 'Late show', thumbnail_url: '/api/thumbnails/stream-9-1.jpg' }], {}],
    ]) {
        live = await liveOf(streams, channel);
        assert.strictEqual(live.picture, undefined, 'no picture of a stream that may be adult');
        html = publicPlacesHtml({ live });
        assert.ok(!html.includes('<img') && html.includes('pf-place-i--live') && html.includes('<strong>Late show</strong>'));
    }

    // No frame yet, or an id that is not a number: no picture (the alias would answer 404, a broken image).
    for (const s of [{ id: 9, is_nsfw: 0 }, { id: '9/../x', thumbnail_url: '/api/thumbnails/a.jpg', is_nsfw: 0 }]) {
        assert.strictEqual((await liveOf([s])).picture, undefined);
    }

    // Offline: the channel card as before, the handle and no picture, even if a stale picture were in the data.
    live = await liveOf([]);
    assert.deepStrictEqual([live.is_live, live.picture, live.stream_title], [false, undefined, undefined]);
    html = publicPlacesHtml({ live: { ...live, picture: PIC } });
    assert.ok(!html.includes('<img') && html.includes('<strong>@ana</strong><span>Live channel</span>'));
    // A picture that is not Live's alias is never drawn.
    html = publicPlacesHtml({ live: { ...live, is_live: true, picture: 'https://example.com/x.jpg' } });
    assert.ok(!html.includes('<img'));

    // The person turned their live channel off for the page: no card, no picture.
    const off = await profilesWith([{ id: 9, thumbnail_url: '/api/thumbnails/stream-9-1.jpg', is_nsfw: 0 }]).pageOf({ ...user, public_page_places: '{"live":false}' });
    assert.strictEqual(off.places.live, undefined);
    // A hidden profile reads nothing from Live at all.
    const hidden = await profilesWith([{ id: 9, thumbnail_url: '/api/thumbnails/stream-9-1.jpg', is_nsfw: 0 }]).pageOf({ ...user, profile_public: 0 });
    assert.strictEqual(hidden.places.live, undefined);

    console.log('ok profile-live-picture');
})().catch((err) => { console.error(err); process.exit(1); });
