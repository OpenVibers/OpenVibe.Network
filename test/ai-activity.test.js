'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const { EventEmitter, once } = require('node:events');
const { mount, MOUNT } = require('../server/ai-activity');

const now = Date.parse('2026-12-19T12:34:00Z');
const hour = '2026-12-19T11:00:00.000Z';
const completed = { site: 'live', kind: 'ai_clip', hour, count: 2, visibility: 'public', public_verified: true, finalized: true };
const low = { site: 'live', kind: 'ai_clip', hour, count: 'a few' };
const sufficient = { site: 'live', kind: 'chat_summary', hour, count: 3 };
const expected = { as_of: '2026-12-19T12:00:00.000Z', window_hours: 24, timezone: 'UTC', buckets: [low, sufficient] };
const empty = { ...expected, buckets: [] };

async function serve(opts, use) {
    const app = express(), writes = [];
    app.use((req, res, next) => {
        if (req.path === MOUNT + '/stream' && req.method === 'GET') {
            const write = res.write.bind(res);
            res.write = (frame, ...args) => {
                const drained = write(frame, ...args);
                writes.push({ bytes: Buffer.byteLength(frame), drained });
                return drained;
            };
        }
        next();
    });
    mount(app, { clock: () => now, intervalMs: 25, ...opts });
    const server = http.createServer({ highWaterMark: 64 * 1024 }, app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { await use('http://127.0.0.1:' + server.address().port + MOUNT, writes); }
    finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

async function frames(url, use) {
    const control = new AbortController();
    const deadline = setTimeout(() => control.abort(), 2500);
    try {
        const response = await fetch(url + '/stream', { signal: control.signal });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/event-stream/);
        assert.match(response.headers.get('cache-control'), /no-store/);
        assert.equal(response.headers.get('x-accel-buffering'), 'no');
        const reader = response.body.getReader(), decoder = new TextDecoder();
        let buffer = '';
        async function next() {
            for (;;) {
                const end = buffer.indexOf('\n\n');
                if (end >= 0) {
                    const frame = buffer.slice(0, end);
                    buffer = buffer.slice(end + 2);
                    if (frame.startsWith(':')) continue;
                    assert.match(frame, /^event: activity\ndata: /);
                    return JSON.parse(frame.slice('event: activity\ndata: '.length));
                }
                const part = await reader.read();
                assert.equal(part.done, false, 'SSE stays open until the synthetic client closes');
                buffer += decoder.decode(part.value, { stream: true });
            }
        }
        return await use(next);
    } finally { clearTimeout(deadline); control.abort(); }
}

// The route unrefs its poll and expiry timers, so a mocked response alone does not keep Node
// alive: without a referenced watchdog the script would exit 0 mid-test. Each wait on the mock
// holds a referenced, bounded timer, and the exit guard fails a run that never reaches the end.
function within(ms, pending, what) {
    let timer;
    const watchdog = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('watchdog: ' + what + ' did not happen within ' + ms + ' ms')), ms);
    });
    return Promise.race([pending, watchdog]).finally(() => clearTimeout(timer));
}
let finished = false;
process.on('exit', () => {
    if (finished) return;
    console.error('AI activity test exited before its final assertion');
    process.exitCode = 1;
});

(async () => {
    await serve({}, async url => {
        const rest = await fetch(url);
        assert.equal(rest.status, 200);
        assert.match(rest.headers.get('cache-control'), /no-store/);
        assert.deepEqual(await rest.json(), empty);
        await frames(url, async next => assert.deepEqual(await next(), empty));
        const head = await fetch(url + '/stream', { method: 'HEAD', signal: AbortSignal.timeout(500) });
        assert.equal(head.status, 200, 'HEAD does not hold a stream slot');
        assert.equal((await fetch(url + '?person=1')).status, 400);
        assert.equal((await fetch(url + '/stream?site=live')).status, 400);
    });

    let rows = [
        completed,
        { ...completed, kind: 'chat_summary', count: 3 },
        { ...completed, kind: 'ai_run', count: 990, visibility: 'private' },
        { ...completed, kind: 'blog_draft', count: 990, visibility: 'unlisted' },
        { ...completed, kind: 'agent_work', count: 990, visibility: 'dm' },
        { ...completed, kind: 'coding_task', count: 990, public_verified: false },
        { ...completed, kind: 'image', count: 990, public_verified: undefined },
        { ...completed, kind: 'image', count: 990, finalized: false },
        { ...completed, kind: 'lending', count: 990, actor: 'sample-private-person', prompt: 'sample-private-content' },
        { ...completed, site: 'private-channel-name', count: 990 },
        { ...completed, kind: 'private-task-name', count: 990 },
        { ...completed, hour: '2026-12-19T12:00:00.000Z', count: 990 },
        { ...completed, hour: '2026-12-18T11:00:00.000Z', count: 990 },
        { ...completed, hour: '2026-12-19T11:01:00.000Z', count: 990 },
        { ...completed, site: 'ai', kind: 'ai_run', count: 1 },
        { ...completed, site: 'ai', kind: 'ai_run', count: 2 }, // Duplicate rows aren't summed or trusted.
        { ...completed, site: 'ai', kind: 'ai_run', count: 3 },
        { ...completed, site: 'ai', kind: 'image', count: Number.MAX_SAFE_INTEGER + 1 },
    ];
    await serve({ readClosedPublicRollups: async window => {
        assert.equal(window.to, Date.parse('2026-12-19T12:00:00Z'));
        assert.equal(window.to - window.from, 24 * 3600000);
        assert.ok(window.signal instanceof AbortSignal);
        return rows;
    } }, async url => {
        const read = async () => (await fetch(url)).json();
        assert.deepEqual(await read(), expected);
        await frames(url, async next => {
            assert.deepEqual(await next(), expected, 'REST and SSE project the identical safe payload');
            rows = [{ ...completed, public_verified: false }];
            assert.deepEqual(await next(), empty, 'an open stream withdraws data that is no longer verified');
            assert.deepEqual(await read(), empty);
        });
    });

    // All allowed site/kind/hour combinations are public. This normal snapshot is larger than
    // the HTTP high-water mark, even though its entire frame is under the supported body limit.
    const sites = ['ai', 'blog', 'bot', 'codes', 'live', 'media'];
    const kinds = ['agent_work', 'ai_run', 'ai_clip', 'chat_summary', 'blog_draft', 'image', 'coding_task', 'lending'];
    let dense = Array.from({ length: 24 }, (_, i) => new Date(Date.parse(hour) - i * 3600000).toISOString())
        .flatMap(at => sites.flatMap(site => kinds.map(kind => ({ ...completed, site, kind, hour: at, count: Number.MAX_SAFE_INTEGER }))));
    await serve({ readClosedPublicRollups: async () => dense }, async (url, writes) => {
        const rest = await (await fetch(url)).json();
        assert.equal(rest.buckets.length, 1152);
        await frames(url, async next => {
            assert.deepEqual(await next(), rest, 'the reader receives the full initial projection');
            assert.ok(writes[0].bytes > 64 * 1024 && writes[0].bytes < 256 * 1024);
            assert.equal(writes[0].drained, false, 'the initial frame really uses the drain path');
            dense = [];
            assert.deepEqual(await next(), empty, 'a subscriber still gets a withdrawal after a backpressured frame');
        });
    });

    // Exercise an actually blocked writer independently of the OS socket buffer.
    // No extra snapshot reads while blocked; deadlines and client closes release the drain listener.
    let stream, calls = 0;
    mount({ get(p, ...handlers) { if (p === MOUNT + '/stream') stream = handlers.at(-1); } }, {
        clock: () => now, intervalMs: 5, lifetimeMs: 150,
        readClosedPublicRollups: async () => { calls++; return []; },
    });
    function blockedResponse() {
        const res = new EventEmitter();
        res.type = res.set = () => res;
        res.flushHeaders = () => {};
        res.write = () => { res.emit('fixture-write'); return false; };
        res.end = () => { res.writableEnded = true; res.emit('finish'); res.emit('close'); };
        res.destroy = () => { res.destroyed = true; res.emit('close'); };
        return res;
    }
    const first = blockedResponse();
    const written = once(first, 'fixture-write');
    stream({ method: 'GET' }, first);
    await within(800, written, 'the first blocked write');
    assert.equal(first.listenerCount('drain'), 1);
    await within(800, new Promise(resolve => setTimeout(resolve, 25)), 'the blocked window');
    assert.equal(calls, 1, 'no repeated reads or writes while the transport is blocked');
    const resumed = once(first, 'fixture-write');
    first.emit('drain');
    await within(800, resumed, 'the write resumed after drain');
    assert.equal(calls, 2, 'drain lets the next poll proceed');
    first.emit('close');
    assert.equal(first.listenerCount('drain'), 0, 'disconnect removes the pending drain listener');

    const second = blockedResponse();
    const expired = once(second, 'close');
    stream({ method: 'GET' }, second);
    await within(800, expired, 'the deadline close');
    assert.equal(second.destroyed, true, 'deadline closes a stuck socket rather than trying to flush it');
    assert.equal(second.listenerCount('drain'), 0, 'deadline removes the pending drain listener');

    // A read that fails, hangs, answers late or answers garbage is an outage, not an empty window:
    // GET says 503 unavailable and the stream ends without an activity frame.
    async function unavailable(url, what) {
        const rest = await fetch(url, { signal: AbortSignal.timeout(1000) });
        assert.equal(rest.status, 503, what + ': GET is unavailable, not an empty list');
        assert.equal(rest.headers.get('retry-after'), '15');
        assert.match(rest.headers.get('cache-control'), /no-store/);
        assert.deepEqual(await rest.json(), { error: 'ai.activity_unavailable' });
    }
    async function streamText(url) {
        const response = await fetch(url + '/stream', { signal: AbortSignal.timeout(1500) });
        assert.equal(response.status, 200);
        return response.text(); // resolves only once the server ends the stream
    }
    const failing = [
        ['a failed read', { readClosedPublicRollups: async () => { throw new Error('synthetic read failure'); } }],
        ['a read past the timeout', { readMs: 30, readClosedPublicRollups: () => new Promise(() => {}) }],
        ['an answer after the timeout', { readMs: 30, readClosedPublicRollups: () => new Promise(resolve => setTimeout(resolve, 120, [completed, { ...completed, kind: 'chat_summary', count: 3 }])) }],
        ['a missing answer', { readClosedPublicRollups: async () => undefined }],
        ['an oversized answer', { readClosedPublicRollups: async () => Array.from({ length: 1153 }, () => completed) }],
    ];
    for (const [what, opts] of failing) await serve(opts, async url => {
        await unavailable(url, what);
        assert.equal(await within(2000, streamText(url), what + ' stream end'), '', what + ': the stream ends with no frame');
    });
    let late = [completed, { ...completed, kind: 'chat_summary', count: 3 }];
    await serve({ readMs: 30, readClosedPublicRollups: () => new Promise(resolve => setTimeout(resolve, 120, late)) }, async url => {
        await unavailable(url, 'a late answer');
        late = null;
        await within(800, new Promise(resolve => setTimeout(resolve, 200)), 'the late answer arriving');
        await unavailable(url, 'a late answer that already arrived'); // never cached or replayed afterwards
    });

    // Unavailable then recovered, on GET and on an open stream that loses its reader mid-way.
    let down = true, reads = 0, published = [completed, { ...completed, kind: 'chat_summary', count: 3 }];
    await serve({ readClosedPublicRollups: async () => { reads++; if (down) throw new Error('synthetic outage'); return published; } }, async url => {
        await unavailable(url, 'before recovery');
        down = false;
        assert.deepEqual(await (await fetch(url)).json(), expected, 'the next read after recovery publishes again');
        published = [];
        assert.deepEqual(await (await fetch(url)).json(), empty, 'a real empty window still answers 200 with no buckets');
        published = [completed, { ...completed, kind: 'chat_summary', count: 3 }];
        const stream = streamText(url);
        await within(800, (async () => { const start = reads; while (reads < start + 2) await new Promise(r => setTimeout(r, 5)); })(), 'two stream reads');
        down = true;
        const text = await within(2000, stream, 'the stream end after the outage');
        const sent = text.split('\n\n').filter(frame => frame.startsWith('event: activity'));
        assert.ok(sent.length >= 1, 'the stream delivered its counts before the outage');
        for (const frame of sent) assert.deepEqual(JSON.parse(frame.slice('event: activity\ndata: '.length)), expected, 'no empty frame is sent for an outage');
    });
    finished = true;
    process.stdout.write('AI activity: REST/SSE projection parity, privacy floor, dense backpressure, withdrawals, disconnect/deadline, HEAD and unavailable/recover passed\n');
})().catch(err => { console.error(err); process.exitCode = 1; });
