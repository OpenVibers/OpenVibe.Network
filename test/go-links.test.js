'use strict';
// /go/<name>: our links to OpenVibe's places elsewhere, each with its own preview picture (2026-12-06: a link list showed the
// same cropped avatar for Twitch, Kick and GitHub).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { createGoLinks, LINKS } = require('../server/go/links');

(async () => {
    const app = express(); app.use(createGoLinks().router); app.use((_req, res) => res.status(404).send('site 404'));
    const server = http.createServer(app); await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        const images = new Set();
        for (const [name, link] of Object.entries(LINKS)) {
            assert.strictEqual(new URL(link.to).protocol, 'https:', `${name} goes to an https address`);
            const res = await fetch(`${base}/go/${name}`); const html = await res.text();
            assert.strictEqual(res.status, 200);
            assert.ok(html.includes(`content="0;url=${link.to}"`) && html.includes(`<a href="${link.to}">`), `${name} moves on, and has a plain link`);
            const image = (html.match(/property="og:image" content="https:\/\/openvibe\.network([^"]+)"/) || [])[1];
            assert.ok(image && fs.existsSync(path.join(__dirname, '..', 'public', image)), `${name}'s preview picture is in the release`);
            images.add(image);
        }
        assert.strictEqual(images.size, Object.keys(LINKS).length, 'no two links share a picture');
        assert.strictEqual((await fetch(`${base}/go/TWITCH`)).status, 200, 'a name in capitals works');
        for (const bad of ['nope', 'constructor', '__proto__', 'https:%2F%2Fevil.example', 'twitch%2F..%2Fx']) {
            const res = await fetch(`${base}/go/${bad}?url=https://evil.example&to=https://evil.example`);
            assert.strictEqual(res.status, 404, `${bad} is the site's 404`);
            assert.ok(!(await res.text()).includes('evil.example'), 'nothing in the request chooses the address');
        }
    } finally { server.close(); }
    console.log(`go-links: ${Object.keys(LINKS).length} links, each with its own picture, and only to their own addresses`);
})().catch((e) => { console.error(e); process.exit(1); });
