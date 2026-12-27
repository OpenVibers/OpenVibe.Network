'use strict';
// openvibe.link/automations (plan 286): the Link tool strip's Automations page. It answers on Link's host only, is the
// same page for everyone (no session read), is marked in the strip, and the home page and the machines hub lead to it.
// The vhost lets it through, the sitemap and llms.txt name it, and its style uses theme tokens only.
//   node test/link-automations.test.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const { createLinkRoutes, llmsTxt } = require('../server/link/routes');
const page = require('../server/link/page');
const automations = require('../server/link/automations');

(async () => {
    const releaseApi = { latest: async () => ({ version: 'v1.0.0', installUrl: 'https://github.com/OpenVibers/OpenVibe.Link/releases/download/v1.0.0/install.sh' }) };
    const app = express();
    app.use(createLinkRoutes({ releaseId: 'rel_test', releaseApi }));
    app.use((req, res) => res.status(404).type('text/plain').send(`network ${req.method} ${req.path}`));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    const call = (method, p, host, headers = {}) => new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host, ...headers } }, (res) => {
            let body = '';
            res.on('data', (c) => { body += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });

    try {
        // ── The page ──
        const r = await call('GET', '/automations', 'openvibe.link');
        assert.strictEqual(r.status, 200, 'openvibe.link/automations is a page, not the catch-all');
        assert.ok(/^text\/html/.test(r.headers['content-type']), 'it is HTML');
        assert.strictEqual(r.headers['cache-control'], 'public, max-age=600', 'the same page for everyone, cached like the home page');
        assert.ok(!r.headers['set-cookie'], 'it sets no cookie');
        assert.ok(r.body.includes('<h1>Automations</h1>'), 'its one heading names it');
        assert.strictEqual((r.body.match(/<h1[\s>]/g) || []).length, 1, 'one h1');
        assert.ok(r.body.includes('<link rel="canonical" href="https://openvibe.link/automations">'), 'its canonical address');
        // Each kind that works today leads to where it is managed.
        for (const href of [`${page.DOCS}/computer.md`, 'https://openvibe.actor/me/agents', 'https://openvibe.bot']) {
            assert.ok(r.body.includes(`href="${href}"`), `it leads to ${href}`);
        }
        // An agent's schedule is set on Actor's Your agents (/me/agents); openvibe.actor/agents is the models and engines
        // page, where no schedule is (Actor's server/http/pages.js agentsPage), so the card must not lead there.
        assert.ok(!r.body.includes('href="https://openvibe.actor/agents"'), 'agents on a schedule lead to Your agents, not Actor\u2019s models page');
        assert.strictEqual((r.body.match(/class="la-card"/g) || []).length, automations.KINDS.length, 'one card per kind');
        assert.ok(r.body.includes('does not list your automations'), 'it says plainly that it lists nobody\u2019s automations');

        // ── The strip: six tools, Automations marked as this page ──
        assert.strictEqual((r.body.match(/class="lk-strip-a/g) || []).length, 7, 'seven tools in the strip (Jobs too, plan 286)');
        const on = r.body.match(/<a class="lk-strip-a is-on" href="([^"]+)"[^>]*aria-current="page"/g) || [];
        assert.strictEqual(on.length, 1, 'exactly one tool is marked');
        assert.ok(on[0].includes('href="/automations"'), 'and it is Automations');
        assert.ok(r.body.indexOf('class="lk-strip"') < r.body.indexOf('<h1>'), 'the strip leads the page');

        // ── HEAD, other methods, other hosts ──
        const head = await call('HEAD', '/automations', 'openvibe.link');
        assert.strictEqual(head.status, 200, 'HEAD answers');
        assert.strictEqual(head.body, '', 'with no body');
        const post = await call('POST', '/automations', 'openvibe.link');
        assert.strictEqual(post.status, 404, 'a POST is not this page');
        const apex = await call('GET', '/automations', 'openvibe.network');
        assert.strictEqual(apex.status, 404, 'Network\u2019s own host does not answer Link\u2019s page');
        assert.ok(apex.body.startsWith('network GET'), 'it falls through to Network');
        const www = await call('GET', '/automations', 'www.openvibe.link');
        assert.strictEqual(www.status, 301, 'www lands on the apex');
        assert.strictEqual(www.headers.location, 'https://openvibe.link/automations');

        // ── The home page and the machines hub lead to it ──
        const home = await call('GET', '/', 'openvibe.link');
        assert.ok(/<a class="lk-strip-a" href="\/automations"/.test(home.body), 'the home page\u2019s strip links Automations, not marked');
        const hub = await call('GET', '/machines', 'openvibe.link', { 'user-agent': 'Googlebot/2.1' });
        assert.strictEqual(hub.status, 200, 'the hub answers a crawler');
        assert.ok(/<a class="lk-strip-a" href="\/automations"/.test(hub.body), 'the machines hub\u2019s strip links Automations too');

        // ── Crawl files ──
        const sitemap = await call('GET', '/sitemap.xml', 'openvibe.link');
        assert.ok(sitemap.body.includes('<loc>https://openvibe.link/automations</loc>'), 'the sitemap lists it');
        assert.ok(llmsTxt().includes('(https://openvibe.link/automations)'), 'llms.txt names it');
    } finally {
        server.close();
    }

    // ── nginx lets the page through to Network instead of the openvibe.network catch-all ──
    const vhost = fs.readFileSync(path.join(__dirname, '..', 'deploy', 'nginx', 'parked-domains.conf'), 'utf8');
    const line = vhost.split('\n').find((l) => l.startsWith('    location ~ ^/(|install|')) || '';
    assert.ok(/\|automations\|/.test(line), 'the openvibe.link vhost passes /automations to Network');

    // ── Theme tokens only, a touch size for the strip ──
    const html = automations.render({ releaseId: 'rel_test' });
    const styles = html.match(/<style>[\s\S]*?<\/style>/g) || [];
    assert.strictEqual(styles.length, 2, 'the page\u2019s style in the head, the strip\u2019s in the body');
    const own = styles[0];
    assert.ok(own.includes('.la{'), 'the first is the page\u2019s own');
    assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(|\b(white|black)\b/i.test(own), 'the page\u2019s own style uses theme tokens, no fixed colours');
    const css = styles.join('\n');
    assert.ok(/\.la-go a\{[^}]*min-height:44px/.test(css), 'its links are 44 px tall');
    assert.ok(/@media \(pointer:coarse\)\{\.lk-strip-a\{min-height:44px\}\}/.test(css), 'the strip is 44 px tall under a finger');
    assert.ok(/\.lk-strip\{display:flex;flex-wrap:wrap/.test(css), 'the strip wraps at every width: no tool is cut, nothing scrolls sideways');

    console.log('link-automations: the page, the strip mark, hosts, methods, home and hub links, crawl files, vhost and style ok');
})().catch((err) => { console.error(err); process.exit(1); });
