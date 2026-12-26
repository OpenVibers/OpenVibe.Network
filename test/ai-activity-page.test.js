'use strict';

const assert = require('node:assert/strict');
const express = require('express');
const { once } = require('node:events');
const { mount: mountPage } = require('../server/ai-activity-page');
const { mount: mountApi } = require('../server/ai-activity');
const { eventFrame, mount: mountClient, readSnapshot, readStream, snapshotOf } = require('../public/js/ai-activity-page');

const end = '2026-12-19T12:00:00.000Z';
const hour = '2026-12-19T11:00:00.000Z';
const bucket = { site: 'live', kind: 'chat_summary', hour, count: 'a few' };
const body = (buckets) => ({ as_of: end, window_hours: 24, timezone: 'UTC', buckets });
const response = (s, type = 'application/json') => new Response(s, { headers: { 'Content-Type': type } });
const signal = new AbortController().signal;
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// The real page client against a real route, in a minimal DOM: every status it shows, in order.
async function watchPage(app, ms) {
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const node = (tag) => ({
        tag, dataset: {}, textContent: '', hidden: false, children: [], setAttribute() {},
        append(...c) { this.children.push(...c); },
        replaceChildren(...c) { this.children = c.flatMap(x => (x.tag === '#fragment' ? x.children : [x])); },
    });
    const board = node('div'), status = node('p'), states = [], events = {};
    Object.defineProperty(status.dataset, 'state', { set(v) { states.push(v); }, get() { return states.at(-1); } });
    const ids = { 'aia-buckets': board, 'aia-status': status, 'aia-window': node('p') };
    const doc = { hidden: false, getElementById: id => ids[id], createElement: node, createDocumentFragment: () => node('#fragment'), addEventListener() {} };
    const base = 'http://127.0.0.1:' + server.address().port;
    mountClient(doc, { fetch: (p, o) => fetch(base + p, o), addEventListener: (type, fn) => { events[type] = fn; } });
    try {
        await wait(ms);
        return { states: [...states], cards: board.children.length };
    } finally {
        events.pagehide();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
}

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

    // The server ends every stream after its lifetime (5 minutes in production). That planned
    // close must not empty the page or announce an outage; a stream cut by an error still does.
    const rollup = { site: 'live', kind: 'chat_summary', hour, count: 3, visibility: 'public', public_verified: true, finalized: true };
    const api = express();
    mountApi(api, { clock: () => Date.parse('2026-12-19T12:34:00Z'), intervalMs: 25, lifetimeMs: 150, readClosedPublicRollups: async () => [rollup] });
    const planned = await watchPage(api, 500);
    assert.deepEqual(planned, { states: ['ready'], cards: 1 }, 'a planned stream close keeps the counts on screen');
    const cut = express();
    cut.get('/api/v1/ai/activity', (req, res) => res.json(body([bucket])));
    cut.get('/api/v1/ai/activity/stream', (req, res) => {
        res.type('text/event-stream').write('event: activity\ndata: ' + JSON.stringify(body([bucket])) + '\n\n');
        setTimeout(() => res.destroy(), 50);
    });
    assert.deepEqual(await watchPage(cut, 300), { states: ['ready', 'unavailable'], cards: 0 }, 'a broken stream still shows unavailable');

    // A rollup read that fails is an outage on the page, never "No public counts were published".
    const down = express();
    mountApi(down, { clock: () => Date.parse('2026-12-19T12:34:00Z'), intervalMs: 25, readClosedPublicRollups: async () => { throw new Error('synthetic read failure'); } });
    assert.deepEqual(await watchPage(down, 300), { states: ['unavailable'], cards: 0 }, 'a failed read shows unavailable, not an empty window');
    // Counts on screen, then the reader fails: the board clears and says unavailable at the next check.
    let reads = 0;
    const lost = express();
    mountApi(lost, { clock: () => Date.parse('2026-12-19T12:34:00Z'), intervalMs: 25, readClosedPublicRollups: async () => {
        if (++reads > 3) throw new Error('synthetic read failure');
        return [rollup];
    } });
    assert.deepEqual(await watchPage(lost, 2600), { states: ['ready', 'unavailable'], cards: 0 }, 'a reader lost mid-stream clears the counts');

    // The page caps each stream itself at 5 minutes + 5 s, in case the server's own close never
    // arrives. That cap is planned too: when it fires after a valid frame, the counts stay. Only
    // the page's cap is shortened (305 s to 150 ms); the stream below sends a frame, then
    // keepalives, and never closes by itself.
    const capped = express();
    let streams = 0, closedByPage = 0;
    capped.get('/api/v1/ai/activity', (req, res) => res.json(body([bucket])));
    capped.get('/api/v1/ai/activity/stream', (req, res) => {
        streams++;
        res.type('text/event-stream').write('event: activity\ndata: ' + JSON.stringify(body([bucket])) + '\n\n');
        const keepalive = setInterval(() => res.write(': keep-alive\n\n'), 25);
        res.once('close', () => { clearInterval(keepalive); closedByPage++; });
    });
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 5 * 60000 + 5000 ? 150 : ms, ...rest);
    let pageCap;
    try { pageCap = await watchPage(capped, 500); } finally { globalThis.setTimeout = realSetTimeout; }
    assert.deepEqual({ streams, closedByPage }, { streams: 1, closedByPage: 1 }, 'the page closed its stream at its own cap');
    assert.deepEqual(pageCap, { states: ['ready'], cards: 1 }, "the page's own stream cap keeps the counts on screen");

    console.log('AI activity page: a planned stream close and the page cap keep the board, a failed read shows unavailable, shell-only route, strict anonymous projection, bounds, credentials omitted, split SSE and keepalive');
}

main().catch(e => { console.error(e.stack || e); process.exitCode = 1; });
