'use strict';
// The admin Streams tab: live streams as cards (plan §K.12, 11-29), and "End broadcast" for the owner only (the
// owner 11-13: only the owner ends someone's broadcast; Live refuses it to other staff since Live #1109). Another
// admin is told why there is no button. Drawn for real in a DOM, as the owner and as another admin.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'admin', 'moderation.js'), 'utf8');
const from = src.indexOf('/** A stream\'s picture on Live');
const to = src.indexOf('\n}\n', src.indexOf('async function loadStreams() {')) + 3;
assert.ok(from > 0 && to > from, 'streamThumb and loadStreams are in moderation.js');

const STREAMS = [
    { id: 7, title: '<b>Night drive</b>', username: 'someone', display_name: 'Someone', viewer_count: 12, protocol: 'webrtc', started_at: new Date().toISOString(), thumbnail_url: '/api/thumbnails/stream-7-1.jpg' },
    { id: 8, title: '', username: 'other', viewer_count: 0, protocol: 'rtmp', thumbnail_url: 'https://evil.example/x.jpg' },
    { id: 9, title: 'Recorded', username: 'third', viewer_count: 3, thumbnail_url: 'https://openvibe.media/t/vod-1.jpg' },
];

async function draw(owner) {
    const { document } = parseHTML('<!doctype html><html><body><div id="streams-content"></div></body></html>');
    const ended = [];
    const ctx = {
        document, console,
        currentUser: { is_owner: owner },
        api: async (url) => { assert.strictEqual(url, '/api/admin/streamer/streams'); return { streams: STREAMS }; },
        endStream: (id) => ended.push(id),
        timeAgo: () => '5m ago',
        esc: (s) => String(s),
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(from, to) + '\nthis.loadStreams = loadStreams; this.streamThumb = streamThumb;', ctx);
    await ctx.loadStreams();
    return { c: document.getElementById('streams-content'), ended, ctx };
}

(async () => {
    const { c, ended, ctx } = await draw(true);
    const cards = c.querySelectorAll('.stream-card');
    assert.strictEqual(cards.length, 3, 'a card per live stream');
    assert.strictEqual(c.querySelector('.stream-count').textContent, '3 live now');
    const first = cards[0];
    assert.strictEqual(first.querySelector('.stream-card-title').textContent, '<b>Night drive</b>', 'a title is text, never markup');
    assert.strictEqual(first.querySelector('.stream-card-title b'), null);
    assert.strictEqual(first.querySelector('img').getAttribute('src'), 'https://openvibe.live/api/thumbnails/stream-7-1.jpg', 'a Live path loads from Live');
    assert.strictEqual(first.querySelector('.stream-card-live').textContent, 'Live · 12 watching');
    assert.strictEqual(first.querySelector('.stream-card-who').getAttribute('data-ov-user'), 'someone');
    assert.strictEqual(first.querySelector('.stream-card-pic').getAttribute('href'), 'https://openvibe.live/someone');
    assert.strictEqual(cards[1].querySelector('img'), null, 'a picture from anywhere else is not loaded');
    assert.ok(cards[1].querySelector('.stream-card-pic').classList.contains('is-empty'), 'the letter card instead');
    assert.strictEqual(cards[1].querySelector('.stream-card-title').textContent, 'Untitled');
    assert.strictEqual(cards[2].querySelector('img').getAttribute('src'), 'https://openvibe.media/t/vod-1.jpg', 'a Media picture as it is');
    assert.strictEqual(ctx.streamThumb({ thumbnail_url: '//evil.example/x' }), '', 'a protocol-relative link is refused');

    const end = [...first.querySelectorAll('button')].find((b) => /End broadcast/.test(b.textContent));
    assert.ok(end, 'the owner gets End broadcast');
    end.dispatchEvent(new ctx.document.defaultView.Event('click'));
    assert.deepStrictEqual(ended, [7], 'it ends that stream');
    assert.match(first.querySelector('.admin-help').textContent, /disconnects viewers; the streamer must restart to resume/);

    const other = await draw(false);
    assert.strictEqual(other.c.querySelectorAll('button').length, 0, 'another admin gets no End broadcast');
    assert.strictEqual(other.c.querySelector('.admin-help').textContent, 'Only the owner ends a broadcast.', 'and is told why');
    assert.ok(other.c.querySelector('.stream-card-acts a.btn'), 'but can still Watch');
    console.log('admin streams: cards with the picture, End broadcast the owner\'s');
})().catch((e) => { console.error(e); process.exit(1); });
