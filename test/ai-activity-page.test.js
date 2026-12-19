'use strict';

const assert = require('node:assert/strict');
const { mount: mountPage } = require('../server/ai-activity-page');
const { eventFrame, readSnapshot, readStream, snapshotOf } = require('../public/js/ai-activity-page');

const end = '2026-12-19T12:00:00.000Z';
const hour = '2026-12-19T11:00:00.000Z';
const bucket = { site: 'live', kind: 'chat_summary', hour, count: 'a few' };
const body = (buckets) => ({ as_of: end, window_hours: 24, timezone: 'UTC', buckets });
const response = (s, type = 'application/json') => new Response(s, { headers: { 'Content-Type': type } });
const signal = new AbortController().signal;

async function main() {
    // The actual shell exposes no data, does not require any identity, and keeps its
    // styling/JS assets separate. No public API route is added by this UI patch.
    const mounts = [];
    mountPage({ get: (path, route) => mounts.push([path, route]) }, { applyLook: html => html.replace('<!--ov:look-boot-->', '<!--theme test-->') });
    assert.deepEqual(mounts.map(x => x[0]), ['/ai']);
    const shell = { set() { return this; }, type() { return this; }, send(html) { this.html = html; } };
    mounts[0][1]({}, shell);
    assert.match(shell.html, /<h1>AI at work<\/h1>/);
    assert.match(shell.html, /id="aia-status"[^>]+role="status"/);
    assert.match(shell.html, /<!--theme test-->/);
    assert.match(shell.html, /<div id="aia-buckets"><\/div>/);
    assert.doesNotMatch(shell.html, /<li class="aia-bucket"|<script>.*innerHTML/);

    const big = { ...bucket, site: 'ai', kind: 'ai_run', count: 3 };
    assert.deepEqual(snapshotOf(body([bucket, big])), { as_of: end, buckets: [big, bucket] });
    assert.deepEqual(snapshotOf(body([])), { as_of: end, buckets: [] });
    assert.deepEqual(snapshotOf(body([{ ...bucket, hour: '2026-12-18T12:00:00.000Z' }])).buckets.length, 1);
    for (const bad of [
        null, { ...body([]), total: 42 }, { ...body([]), timezone: 'PST' },
        { ...body([]), window_hours: 23 }, { ...body([]), as_of: '2026-12-19T12:01:00.000Z' },
        { ...body([]), as_of: '2026-02-30T12:00:00.000Z' },
        body([bucket, { ...bucket, count: 3 }]), body(Array(1153).fill(bucket)),
        ...[
            { site: '<img src=x>' }, { kind: 'constructor' }, { hour: end },
            { hour: '2026-12-18T11:00:00.000Z' }, { hour: '2026-12-19T11:00:00Z' },
            { hour: '2026-12-19T11:30:00.000Z' }, { count: 0 }, { count: 2 }, { count: '3' },
            { count: 4.1 }, { count: 2 ** 53 }, { actor: 'private' }, { note: 'not allowed' },
        ].map(x => body([{ ...bucket, ...x }])),
    ]) assert.equal(snapshotOf(bad), null, JSON.stringify(bad).slice(0, 220));

    const calls = [];
    const fetchFor = (res) => async (...args) => { calls.push(args); return res; };
    assert.deepEqual(await readSnapshot(fetchFor(response(JSON.stringify(body([])))), signal), { as_of: end, buckets: [] });
    assert.deepEqual(calls.pop(), ['/api/v1/ai/activity', {
        headers: { Accept: 'application/json' }, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
    }]);
    await assert.rejects(readSnapshot(fetchFor(new Response(null, { status: 503 })), signal), /unavailable/i);
    await assert.rejects(readSnapshot(fetchFor(response('no HTML accepted', 'text/html')), signal), /unavailable/i);
    await assert.rejects(readSnapshot(fetchFor(response(JSON.stringify(body([{ ...bucket, count: 1 }])))), signal), /invalid/i);
    await assert.rejects(readSnapshot(fetchFor(response(' '.repeat(262145))), signal), /too large/i);

    assert.equal(eventFrame(': keep-alive'), null);
    assert.equal(eventFrame('event: other\ndata: not rendered'), null);
    assert.throws(() => eventFrame('event: activity\ndata: ' + JSON.stringify({ ...body([]), actor: 'private' })), /invalid/i);
    const encoded = new TextEncoder();
    const chunks = ['event: act', 'ivity\r\ndata: ', JSON.stringify(body([bucket])),
        '\r\n\r', '\n: keep-alive\n\n', 'event: activity\ndata: ', JSON.stringify(body([])), '\n\n'];
    const frames = [];
    await readStream(fetchFor(response(new ReadableStream({
        start(c) { for (const chunk of chunks) c.enqueue(encoded.encode(chunk)); c.close(); },
    }), 'text/event-stream')), signal, next => frames.push(next));
    assert.deepEqual(frames, [{ as_of: end, buckets: [bucket] }, null, { as_of: end, buckets: [] }]);
    assert.deepEqual(calls.pop(), ['/api/v1/ai/activity/stream', {
        headers: { Accept: 'text/event-stream' }, signal, credentials: 'omit', cache: 'no-store', redirect: 'error',
    }]);
    await assert.rejects(readStream(fetchFor(response('x'.repeat(262145), 'text/event-stream')), signal, assert.fail), /too large/i);
    await assert.rejects(readStream(fetchFor(response('event: activity\ndata: ' + JSON.stringify(body([{ ...bucket, email: 'not allowed' }])) + '\n\n', 'text/event-stream')), signal, assert.fail), /invalid/i);

    console.log('AI activity page: shell-only route, strict anonymous projection, bounds, credentials omitted, split SSE and keepalive');
}

main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
