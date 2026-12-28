'use strict';
// The admin's "Flagged speech" tab (plan §AD.11 item 3): Live's queue of transcript windows the hard floor flagged,
// read through /api/admin/streamer-mod. Each card names the channel and the line, links the recording at its moment,
// never shows words, and marks it nothing wrong, handled, or back to open.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

const html = read('public/admin.html');
assert.ok(html.includes(`onclick="showTab('flagged-speech',this)"`), 'a tab beside Bans');
assert.ok(html.includes('id="sec-flagged-speech"') && html.includes('id="flagged-speech-content"') && html.includes('id="flagged-speech-filter"'));
assert.ok(/'flagged-speech': \(\) => loadFlaggedSpeech\(\)/.test(read('public/js/admin/boot.js')), 'the tab has its loader');

const els = { 'flagged-speech-content': { innerHTML: '' }, 'flagged-speech-filter': { innerHTML: '' } };
const calls = [];
const toasts = [];
let answer = null;
const ctx = {
    document: { getElementById: (id) => els[id] || null },
    window: {},
    console,
    encodeURIComponent,
    esc: (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
    timeAgo: () => '2h ago',
    toast: (m, k) => toasts.push([m, k]),
    api: async (p, opts) => { calls.push([p, opts || null]); if (typeof answer === 'function') return answer(p, opts); return answer; },
};
vm.createContext(ctx);
vm.runInContext(read('public/js/admin/moderation.js'), ctx);

(async () => {
    answer = {
        open: 2,
        flags: [
            { id: 7, kind: 'vod', item_id: '801', start_sec: 3725, rule: 'minors', status: 'open', created_at: '2026-11-15 14:00:00', channel: { id: 72, username: 'sam<x>' }, url: '/vod/801?t=3725' },
            { id: 6, kind: 'media', item_id: null, start_sec: 0, rule: 'mass_harm', status: 'open', created_at: '2026-11-15 13:00:00', channel: null, url: null, path: '/x/7/a.mp4' },
        ],
    };
    await ctx.loadFlaggedSpeech();
    assert.deepStrictEqual(calls[0], ['/api/admin/streamer-mod/transcript-flags?status=open&limit=100', null], 'the open queue through the moderator proxy');
    const out = els['flagged-speech-content'].innerHTML;
    assert.ok(out.includes('href="https://openvibe.live/vod/801?t=3725"'), 'the recording, opened at its moment');
    assert.ok(out.includes('Recording at 1:02:05'), 'the moment in words');
    assert.ok(out.includes('@sam&lt;x&gt;') && !out.includes('sam<x>'), 'names are escaped');
    assert.ok(out.includes('Minor, sexual') && out.includes('Mass harm'), 'the line in plain words');
    assert.ok(out.includes('<code>/x/7/a.mp4</code>'), 'a recording nobody named shows its path');
    assert.ok(out.includes("markFlaggedSpeech(7,'cleared')") && out.includes("markFlaggedSpeech(7,'handled')"), 'both decisions on an open flag');
    assert.ok(els['flagged-speech-filter'].innerHTML.includes('Open (2)'), 'the open count on its filter');

    answer = { flag: { id: 7, status: 'handled' } };
    await ctx.markFlaggedSpeech(7, 'handled');
    // (JSON: the page's objects come from the vm's realm)
    assert.strictEqual(JSON.stringify(calls.find((c) => c[1] && c[1].method === 'POST')), JSON.stringify(['/api/admin/streamer-mod/transcript-flags/7', { method: 'POST', body: { status: 'handled' } }]));
    assert.deepStrictEqual(toasts[0], ['Marked handled', 'success']);

    answer = { open: 0, flags: [{ id: 5, kind: 'clip', item_id: '9', start_sec: 12, rule: 'non_consensual', status: 'cleared', reviewed_by: 'modmia', reviewed_at: '2026-11-15 15:00:00', created_at: '2026-11-15 12:00:00', channel: { id: 72, username: 'sam' }, url: '/clip/9?t=12' }] };
    await ctx.loadFlaggedSpeech('cleared');
    assert.ok(calls.at(-1)[0].includes('status=cleared'));
    const settled = els['flagged-speech-content'].innerHTML;
    assert.ok(settled.includes('Clip at 0:12') && settled.includes('Nothing wrong by @modmia'), 'who settled it');
    assert.ok(settled.includes("markFlaggedSpeech(5,'open')") && !settled.includes("markFlaggedSpeech(5,'handled')"), 'a settled flag can only be reopened');

    answer = async () => { const e = new Error('Moderator access required'); e.status = 403; throw e; };
    await ctx.loadFlaggedSpeech('open');
    assert.ok(els['flagged-speech-content'].innerHTML.includes('Moderators and admins only.'));

    // A refused summary (Live plan new 174): its own reason, no moment, kept off public pages, still decided here.
    answer = { open: 3, flags: [
        { id: 9, kind: 'vod', item_id: '802', reason: 'summary', start_sec: null, rule: 'floor', current: true, status: 'open', created_at: '2026-12-22 10:00:00', channel: { id: 72, username: 'sam' }, url: '/vod/802' },
        { id: 8, kind: 'clip', item_id: '10', reason: 'summary', start_sec: null, rule: 'mass_harm', current: false, status: 'open', created_at: '2026-12-22 09:00:00', channel: null, url: '/clip/10' },
        { id: 4, kind: 'vod', item_id: '801', start_sec: 30, rule: 'minors', status: 'open', created_at: '2026-11-15 11:00:00', channel: null, url: '/vod/801?t=30' },
    ] };
    await ctx.loadFlaggedSpeech('open');
    const sum = els['flagged-speech-content'].innerHTML;
    assert.ok(sum.includes('>Summary refused</span>') && sum.includes('Summary refused · Mass harm'), 'the summary reason in plain words, with its line when known');
    assert.ok(!sum.includes('>floor<'), 'the generic floor rule is not shown as a word');
    assert.ok(sum.includes('href="https://openvibe.live/vod/802"') && sum.includes('Open the recording') && sum.includes('Open the clip'), 'the recording, with no moment');
    assert.ok(!/Recording at 0:00|Clip at 0:00/.test(sum), 'a summary row has no second');
    assert.ok(sum.includes('Its summary is kept off public pages.'), 'says the summary is held back');
    assert.strictEqual((sum.match(/replaced since/g) || []).length, 1, 'only the replaced recording says so');
    assert.ok(sum.includes("markFlaggedSpeech(9,'handled')") && sum.includes("markFlaggedSpeech(8,'cleared')"), 'a summary is decided like a flag');
    assert.ok(sum.includes('Recording at 0:30') && sum.includes('Minor, sexual'), 'a row with no reason is still speech');

    // Live's queue cannot be reached: an honest unavailable state, never an empty queue or a stale count.
    for (const [status, name, words] of [[502, 'Error', "queue could not be reached"], [503, 'Error', 'could not be reached'], [404, 'Error', 'does not have this queue yet'], [undefined, 'TypeError', 'could not be reached'], [undefined, 'SyntaxError', 'could not be reached']]) {
        els['flagged-speech-filter'].innerHTML = 'Open (3)';
        answer = async () => { const e = new Error('Could not reach OpenVibe.Live'); e.name = name; if (status) e.status = status; throw e; };
        await ctx.loadFlaggedSpeech('open');
        const out = els['flagged-speech-content'].innerHTML;
        assert.ok(out.includes('Not available right now.') && out.includes(words), `unavailable on ${status || name}`);
        assert.ok(out.includes('This is not an empty queue.') && !out.includes('Nothing is waiting') && !out.includes('None here'), 'never claims an empty queue');
        assert.ok(out.includes('onclick="loadFlaggedSpeech()"') && out.includes('role="status"'), 'a way to try again');
        assert.strictEqual(els['flagged-speech-filter'].innerHTML, '', 'no stale open count');
    }
    // Live answers, but with no queue in it (an empty JSON body becomes {} at the proxy): never "Nothing is waiting".
    for (const body of [{}, { open: 0 }, { error: 'x' }, null]) {
        els['flagged-speech-filter'].innerHTML = 'Open (3)';
        answer = body;
        await ctx.loadFlaggedSpeech('open');
        const out = els['flagged-speech-content'].innerHTML;
        assert.ok(out.includes('Not available right now.') && !out.includes('Nothing is waiting'), `no queue in ${JSON.stringify(body)} is not an empty queue`);
        assert.strictEqual(els['flagged-speech-filter'].innerHTML, '', `no open count from ${JSON.stringify(body)}`);
    }

    // Two loads at once: only the newest writes the tab, whichever answers last.
    const handledRow = { id: 3, kind: 'vod', item_id: '1', start_sec: 5, rule: 'minors', status: 'handled', created_at: '2026-12-01 00:00:00', channel: null, url: '/vod/1?t=5' };
    let release;
    let held = new Promise((r) => { release = r; });
    answer = async (p) => (p.includes('status=open') ? (await held, { open: 0, flags: [] }) : { open: 1, flags: [handledRow] });
    let first = ctx.loadFlaggedSpeech('open');
    await ctx.loadFlaggedSpeech('handled');
    release();
    await first;
    assert.ok(els['flagged-speech-content'].innerHTML.includes("markFlaggedSpeech(3,'open')") && !els['flagged-speech-content'].innerHTML.includes('None here.'), 'a late answer for Open does not empty the Handled tab');
    assert.ok(els['flagged-speech-filter'].innerHTML.includes('aria-selected="true" class="active" onclick="loadFlaggedSpeech(\'handled\')"'), 'the Handled filter stays selected');

    held = new Promise((r) => { release = r; });
    let n = 0;
    answer = async () => { if (n++ === 0) { await held; const e = new Error('Could not reach OpenVibe.Live'); e.status = 502; throw e; } return { open: 1, flags: [{ ...handledRow, status: 'open' }] }; };
    first = ctx.loadFlaggedSpeech('open');
    await ctx.loadFlaggedSpeech();
    release();
    await first;
    assert.ok(els['flagged-speech-content'].innerHTML.includes("markFlaggedSpeech(3,'handled')") && !els['flagged-speech-content'].innerHTML.includes('Not available'), 'a late failure does not hide the queue a retry loaded');
    assert.ok(els['flagged-speech-filter'].innerHTML.includes('Open (1)'), 'nor its open count');

    answer = async () => { const e = new Error('boom'); e.status = 500; throw e; };
    await ctx.loadFlaggedSpeech('open');
    assert.ok(els['flagged-speech-content'].innerHTML.includes('Live did not answer: boom'), 'another error keeps its words');
    assert.ok(read('public/css/admin.css').includes('.flag-unavailable .btn{min-height:44px}'), 'the retry is a 44 px target');
    console.log('admin-flagged-speech: the queue reads, links each moment, shows refused summaries, marks flags, and says when Live is not available');
})().catch((e) => { console.error(e); process.exit(1); });
