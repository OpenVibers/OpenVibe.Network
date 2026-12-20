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
