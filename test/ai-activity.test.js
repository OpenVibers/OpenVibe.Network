'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { mount, MOUNT } = require('../server/ai-activity');

const now = Date.parse('2026-12-19T12:34:00Z');
const hour = '2026-12-19T11:00:00.000Z';
const completed = { site: 'live', kind: 'ai_clip', hour, count: 2, visibility: 'public', public_verified: true, finalized: true };
const low = { site: 'live', kind: 'ai_clip', hour, count: 'a few' };
const sufficient = { site: 'live', kind: 'chat_summary', hour, count: 3 };
const expected = { as_of: '2026-12-19T12:00:00.000Z', window_hours: 24, timezone: 'UTC', buckets: [low, sufficient] };
const empty = { ...expected, buckets: [] };

async function serve(opts, use) {
    const app = express();
    mount(app, { clock: () => now, intervalMs: 25, ...opts });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { await use('http://127.0.0.1:' + server.address().port + MOUNT); }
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

    await serve({ readClosedPublicRollups: async () => { throw new Error('synthetic read failure'); } }, async url => {
        assert.deepEqual(await (await fetch(url)).json(), empty);
        await frames(url, async next => assert.deepEqual(await next(), empty));
    });
    await serve({ readMs: 30, readClosedPublicRollups: () => new Promise(() => {}) }, async url => {
        assert.deepEqual(await (await fetch(url, { signal: AbortSignal.timeout(500) })).json(), empty);
        await frames(url, async next => assert.deepEqual(await next(), empty));
    });
    process.stdout.write('AI activity: REST/SSE projection parity, privacy floor, withdrawals, unavailable/empty and HEAD passed\n');
})().catch(err => { console.error(err); process.exitCode = 1; });
