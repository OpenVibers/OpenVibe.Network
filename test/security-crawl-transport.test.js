'use strict';

// Exercise HTTP transport through the ordinary crawl interface against inert
// loopback fixtures only. Compare with the previous fetch wire behavior.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { test } = require('node:test');
const { crawl, leaks } = require('./security-crawl');

async function withServer(handle, run) {
    const server = http.createServer(handle);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try { await run(`http://127.0.0.1:${server.address().port}`); }
    finally { await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }); }
}

test('preserves each repeated response header value without following redirects', async () => {
    const requested = [];
    const annotations = { first: 'fixture-version-a', second: 'fixture-version-b', cookie1: 'fixture-cookie-a', cookie2: 'fixture-cookie-b' };
    await withServer((req, res) => {
        requested.push(req.url);
        res.writeHead(302, [
            'Location', '/not-followed',
            'Content-Type', 'text/plain; version=' + annotations.first,
            'cONTENT-tYPE', 'text/plain; version=' + annotations.second,
            'Set-Cookie', 'annotation=' + annotations.cookie1,
            'Set-Cookie', 'annotation=' + annotations.cookie2,
        ]);
        res.end('ordinary fixture');
    }, async (base) => {
        const previous = await fetch(base + '/control', { redirect: 'manual' });
        const expected = leaks({ headers: previous.headers, text: await previous.text() }, annotations);
        assert.deepEqual(expected.map(row => row.label), Object.keys(annotations));
        const result = await crawl(base, ['/report'], { reader: {} }, () => annotations);
        assert.equal(result.answered, 1);
        assert.deepEqual(result.byPath, { 'reader GET /report': 302 });
        assert.deepEqual(result.found, expected.map(row => `reader: GET /report → 302 carries ${row.label} in its ${row.where}`));
        assert.deepEqual(requested, ['/control', '/report']);
    });
});

test('write fixture methods keep fetch content types and exact UTF-8 bodies', async () => {
    const observed = [];
    await withServer((req, res) => {
        const bytes = [];
        req.on('data', chunk => bytes.push(chunk));
        req.on('end', () => {
            observed.push({
                method: req.method,
                type: req.headers['content-type'],
                length: req.headers['content-length'],
                bytes: Buffer.concat(bytes),
            });
            res.writeHead(204).end();
        });
    }, async (base) => {
        for (const [method, body, headers, expectedType] of [
            ['POST', 'fixture café', {}, 'text/plain;charset=UTF-8'],
            ['PUT', 'sample=1', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'application/x-www-form-urlencoded'],
            ['PATCH', { note: 'fixture 日本語' }, {}, 'application/json'],
            ['DELETE', '{}', {}, 'text/plain;charset=UTF-8'],
            ['POST', '', {}, 'text/plain;charset=UTF-8'],
        ]) {
            const bodyText = typeof body === 'string' ? body : JSON.stringify(body);
            const controlHeaders = typeof body === 'string' ? headers : { ...headers, 'content-type': 'application/json' };
            const previous = await fetch(base + '/control', { method, headers: controlHeaders, body: bodyText });
            await previous.text();
            assert.equal(previous.status, 204);
            const result = await crawl(base, ['/report'], { writer: headers }, () => ({}), { method, body });
            assert.deepEqual(result.byPath, { [`writer ${method} /report`]: 204 });
            assert.deepEqual(result.statuses, { '2xx': 1 });
            const [reference, actual] = observed.splice(0);
            assert.equal(reference.type, expectedType);
            assert.deepEqual(actual, reference, method + ' request on the wire');
        }
    });
});

test('inspects an SSE opening event and headers, including idle streams and finite refusals', async () => {
    const markers = {
        sample: 'fixture-first-frame-marker',
        header: 'fixture-response-header-marker',
        idle: 'fixture-idle-header-marker',
        refusal: 'fixture-finite-refusal-marker',
    };
    const disconnected = [];
    const naturalEnds = [];
    await withServer((req, res) => {
        if (req.url === '/stream?unsupported=1') {
            return res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: markers.refusal }));
        }
        const idle = req.url === '/idle';
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Fixture': idle ? markers.idle : markers.header });
        res.flushHeaders();
        const fallback = setTimeout(() => { naturalEnds.push(req.url); res.end(); }, 5000);
        disconnected.push(new Promise(resolve => res.once('close', () => { clearTimeout(fallback); resolve(req.url); })));
        if (!idle) {
            res.write(': ready\r\n\r\nevent: activity\r\ndata: ' + markers.sample.slice(0, 12));
            setImmediate(() => res.write(markers.sample.slice(12) + '\r\n\r\n'));
        }
    }, async (base) => {
        const result = await crawl(base, ['/stream', '/idle', '/stream?unsupported=1'], { reader: {} }, () => markers);
        assert.equal(result.answered, 3);
        assert.deepEqual(result.byPath, { 'reader GET /stream': 200, 'reader GET /idle': 200, 'reader GET /stream?unsupported=1': 400 });
        assert.deepEqual(result.found.sort(), [
            'reader: GET /idle → 200 carries idle in its headers',
            'reader: GET /stream → 200 carries header in its headers',
            'reader: GET /stream → 200 carries sample in its body',
            'reader: GET /stream?unsupported=1 → 400 carries refusal in its body',
        ]);
        assert.deepEqual((await Promise.all(disconnected)).sort(), ['/idle', '/stream']);
        assert.deepEqual(naturalEnds, [], 'the client closed both SSE sockets without waiting for the server');
    });
});

test('an activity 200 covers an identity only after a complete public event', async () => {
    const route = '/api/v1/ai/activity/stream';
    const activity = { as_of: '2026-12-19T12:00:00.000Z', window_hours: 24, timezone: 'UTC', buckets: [] };
    const frame = 'event: activity\ndata: ' + JSON.stringify(activity) + '\n\n';
    const cap = 256 * 1024;
    const closed = new Set();
    await withServer((req, res) => {
        const variant = req.headers['x-fixture-variant'];
        if (req.url !== route) return res.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"unsupported"}');
        if (variant === 'plain-200') {
            res.once('close', () => closed.add(variant));
            return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(activity));
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.once('close', () => closed.add(variant));
        res.flushHeaders();
        if (variant === 'complete') {
            res.write(': ready\n\n' + frame.slice(0, -1));
            return setImmediate(() => res.write(frame.slice(-1)));
        }
        if (variant === 'exact-cap') return res.write(': ' + 'x'.repeat(cap - frame.length - 4) + '\n\n' + frame);
        if (variant === 'eof') return res.end(frame.slice(0, -2)); // data with no event terminator
        if (variant === 'cap') return res.write('event: activity\ndata: ' + 'x'.repeat(cap));
        if (variant === 'deadline') return res.write(frame.slice(0, -2));
        if (variant === 'wrong-event') return res.end(frame.replace('event: activity', 'event: other'));
        return res.end('event: activity\ndata: {\n\n'); // terminated but not a public snapshot
    }, async base => {
        const normal = await crawl(base, [route, route + '?unsupported=1'], {
            reader: { 'x-fixture-variant': 'complete' }, boundary: { 'x-fixture-variant': 'exact-cap' },
        }, () => ({}));
        assert.equal(normal.answered, 4, 'the bounded complete frame and finite refusals are covered');
        assert.deepEqual(normal.activityFrames, { ['reader GET ' + route]: true, ['boundary GET ' + route]: true });
        const variants = ['eof', 'deadline', 'cap', 'wrong-event', 'invalid-json', 'plain-200'];
        const people = Object.fromEntries(variants.map(variant => [variant, { 'x-fixture-variant': variant }]));
        await assert.rejects(crawl(base, [route], people, () => ({})), /0\/6 GET requests answered .*6 incomplete activity frames/);
        for (const variant of ['complete', 'exact-cap', ...variants]) {
            for (let i = 0; !closed.has(variant) && i < 20; i++) await new Promise(resolve => setTimeout(resolve, 5));
            assert.ok(closed.has(variant), variant + ' socket released');
        }
    });
});
