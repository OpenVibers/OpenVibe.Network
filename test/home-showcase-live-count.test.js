'use strict';
// The home's Live demo shows the real number of streams live now, in the scene and in the slide's words, or no number
// at all: never a made-up "128 watching", and never a count Live has not confirmed in the last two minutes (a failed
// read or a clock moved on). The "OpenVibe in numbers" strip makes the same claim and follows the same rule.
// Live is a stub fetch here; the clock is Date.now moved by hand.
const assert = require('assert');
const activity = require('../server/home/activity');
const home = require('../server/home/render');

activity.setEnabled(false);

const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

let liveAnswer = null;   // null: Live does not answer
const stubFetch = async (url) => {
    if (/\/api\/streams$/.test(String(url)) && liveAnswer) return { ok: true, json: async () => liveAnswer };
    return { ok: false, json: async () => ({}) };
};
const streams = (n) => ({ streams: Array.from({ length: n }, (_, i) => ({ is_live: 1, is_nsfw: 0, username: `s${i}`, title: `Stream ${i}`, viewer_count: 5 })) });

const liveSlide = (html) => {
    const m = /<article class="shw-slide[^"]*" id="shw-live"[^]*?<\/article>/.exec(html);
    assert.ok(m, 'the Live slide is on the home');
    return m[0];
};
const strip = (html) => {
    const m = /<section class="net-num"[^]*?<\/section>/.exec(html);
    assert.ok(m, 'the numbers strip is on the home');
    return m[0];
};

(async () => {
    try {
        // Before Live has ever answered (a process just started): no number.
        assert.strictEqual(activity.liveNow(), null, 'nothing read yet is not known');
        let html = home.render().html;
        assert.ok(!/watching|live now/.test(liveSlide(html)), 'no count before Live answers, and no made-up viewer number');
        assert.ok(!/128/.test(liveSlide(html)), 'the old placeholder number is gone');

        // Live answers: two streams.
        liveAnswer = streams(2);
        await activity.refresh({ fetch: stubFetch });
        assert.strictEqual(activity.liveNow(), 2);
        html = home.render().html;
        const slide = liveSlide(html);
        assert.match(slide, /<span class="shw-stat shw-stat-live"><i><\/i>2 streams live now<\/span>/, 'the real count, in words a crawler reads');
        assert.match(slide, /<i class="sl-eye">2 live now<\/i>/, 'the scene shows the same real count');
        assert.match(strip(html), /<b>2<\/b><span>streams live now/, 'the numbers strip agrees');

        // One stream: singular.
        liveAnswer = streams(1);
        await activity.refresh({ fetch: stubFetch });
        assert.match(liveSlide(home.render().html), />1 stream live now</);

        // Live stops answering and three minutes pass: the cards keep their last list, but no "live now" count.
        liveAnswer = null;
        clock += 3 * 60_000;
        await activity.refresh({ fetch: stubFetch });
        assert.strictEqual(activity.peek().liveCount, 1, 'the last good list is kept for the cards');
        assert.strictEqual(activity.liveNow(), null, 'a count Live has not confirmed lately is not live now');
        html = home.render().html;
        assert.ok(!/live now|watching/.test(liveSlide(html)), 'the slide drops the stale count');
        assert.ok(!/streams? live now/.test(strip(html)), 'the strip drops the stale count');

        // Live answers again, then the clock moves on with no new read: the cached page must not keep the count.
        liveAnswer = streams(3);
        await activity.refresh({ fetch: stubFetch });
        assert.match(liveSlide(home.render().html), />3 streams live now</);
        clock += 2 * 60_000 + 1;
        assert.ok(!/live now/.test(liveSlide(home.render().html)), 'the count expires with time, even from the page cache');

        // Live answers at once, then the view counts after it take three seconds (their own bound): the count is dated
        // by Live's answer, so it is gone two minutes after Live said it, not two minutes after the round ended.
        const slowViews = async (url) => {
            if (/\/api\/v1\/views\/counts/.test(String(url))) { clock += 3000; return { ok: false, json: async () => ({}) }; }
            return stubFetch(url);
        };
        liveAnswer = { streams: streams(2).streams.map((s, i) => ({ ...s, id: i + 1 })) };
        const answered = clock;
        await activity.refresh({ fetch: slowViews });
        assert.strictEqual(activity.peek().liveAt, answered, 'the count is dated when Live answered, not when the round ended');
        liveAnswer = null;
        clock = answered + 2 * 60_000 + 1;
        await activity.refresh({ fetch: stubFetch });
        assert.strictEqual(activity.liveNow(), null, 'two minutes after Live last said it, the count is no longer live now');
        assert.ok(!/live now/.test(liveSlide(home.render().html)), 'the slide drops it on time');

        // Live answers that nobody is live: a known zero shows no number and no viewers.
        liveAnswer = streams(0);
        await activity.refresh({ fetch: stubFetch });
        assert.strictEqual(activity.liveNow(), 0);
        html = home.render().html;
        assert.ok(!/live now|watching/.test(liveSlide(html)), 'nobody live: no number');
        assert.ok(!/streams? live now/.test(strip(html)));

        // A snapshot without a read time (made before this change) is not known.
        assert.strictEqual(activity.liveNow({ liveCount: 4 }), null);
        assert.strictEqual(activity.liveNow({ liveCount: 4, liveAt: clock }, clock), 4);
        assert.strictEqual(activity.liveNow({ liveCount: 4, liveAt: clock - 120_001 }, clock), null);
        console.log('home-showcase-live-count: ok');
    } finally {
        Date.now = realNow;
    }
})().catch((e) => { console.error(e); process.exit(1); });
