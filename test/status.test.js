'use strict';
// Operator status (server/status/routes.js over server/registry/ecosystem.js): every row is
// up | degraded | down | not-running | unknown with checked_at, built from each service's readiness
// and /release.json — never an optimistic default. Roadmap Track O.
//   node test/status.test.js
const assert = require('assert');
const http = require('http');
const express = require('express');
const contracts = require('openvibe-contracts');
const { createEcosystemRegistry } = require('../server/registry/ecosystem');
const { createStatusRoutes } = require('../server/status/routes');

function fakeService(routes) {
    const srv = http.createServer((req, res) => {
        const h = routes[req.url];
        if (!h) { res.statusCode = 404; return res.end('{"error":"Not found"}'); }
        const [status, body] = typeof h === 'function' ? h() : h;
        res.statusCode = status;
        res.setHeader('content-type', 'application/json');
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
    return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}` })));
}
const check = (status, required, extra = {}) => ({ status, required, latency_ms: 1.2, checked_at: '2026-09-23T00:00:00.000Z', ...extra });
const rel = (release) => [200, { service: 'x', release, released_at: '2026-09-22T20:00:00.000Z', booted_at: '2026-09-23T00:00:00.000Z' }];

(async () => {
    let communityDown = false;
    const network = await fakeService({ '/api/ready': [200, { ready: true, status: 'ready', failed: [], degraded: [], checks: { db: check('ok', true) } }], '/release.json': rel('aaaaaaaaaaaa') });
    const media = await fakeService({ '/api/ready': [200, { ready: true, status: 'degraded', failed: [], degraded: ['remote_b2'], checks: { db: check('ok', true), remote_b2: check('fail', false, { error: 'timeout' }) } }], '/release.json': rel('bbbbbbbbbbbb') });
    const community = await fakeService({ '/api/ready': () => (communityDown ? [503, { ready: false, status: 'not_ready', failed: ['db'], degraded: [], checks: { db: check('fail', true, { error: 'SQLITE_CANTOPEN' }) } }] : [200, { ready: true, status: 'ready', failed: [], degraded: [], checks: { db: check('ok', true) } }]), '/release.json': rel('cccccccccccc') });
    const tools = await fakeService({ '/api/health': [200, { status: 'ok' }] });          // no /api/ready yet, no release.json
    const events = await fakeService({ '/api/ready': [200, { status: 'ready', checks: { db: true } }] });   // an older ad-hoc shape

    let clock = Date.parse('2026-09-23T01:00:00Z');
    const eco = createEcosystemRegistry({
        issuer: 'https://openvibe.network', pollMs: 60000, now: () => clock,
        internalOverrides: { network: network.url, media: media.url, community: community.url, tools: tools.url, events: events.url, live: 'http://127.0.0.1:1', games: 'http://127.0.0.1:1', billing: 'http://127.0.0.1:1' },
    });
    const app = express();
    app.use(createStatusRoutes({ ecosystem: eco, now: () => new Date(clock) }));
    app.use(eco.router());
    const srv = http.createServer(app);
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const json = (p) => fetch(base + p).then(async r => ({ status: r.status, headers: r.headers, body: await r.json() }));

    // Before any poll: everything that runs is 'unknown' with no checked_at — never 'up'.
    let r = await json('/api/v1/status');
    let by = Object.fromEntries(r.body.services.map(s => [s.id, s]));
    assert.strictEqual(by.network.status, 'unknown');
    assert.strictEqual(by.network.checked_at, null);
    assert.strictEqual(r.body.last_poll_at, null);
    assert.ok(r.body.services.every(s => r.body.states.includes(s.status)));
    // The page says so too: nothing checked yet is a neutral "not checked recently", never a green "Everything is up".
    {
        const html = await (await fetch(base + '/status')).text();
        const unknown = r.body.summary.unknown;
        assert.ok(unknown > 0);
        assert.ok(!html.includes('Everything is up'), 'nothing checked is not "Everything is up"');
        assert.ok(!/class="st-banner st-k-up"/.test(html), 'and the banner is not green');
        assert.ok(html.includes(`class="st-banner st-k-unknown"`), 'a neutral banner');
        assert.ok(html.includes(`<b>${unknown} services not checked recently</b>`), 'it says how many were not checked');
    }

    await eco.pollAll();
    r = await json('/api/v1/status');
    by = Object.fromEntries(r.body.services.map(s => [s.id, s]));
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
    assert.strictEqual(by.network.status, 'up');
    assert.strictEqual(by.network.basis, 'ready');
    assert.strictEqual(by.network.release.release, 'aaaaaaaaaaaa');
    assert.strictEqual(by.network.release.booted_at, '2026-09-23T00:00:00.000Z');
    assert.strictEqual(by.media.status, 'degraded', 'an optional failure degrades, it does not read as healthy or down');
    assert.deepStrictEqual(by.media.ready.degraded, ['remote_b2']);
    assert.strictEqual(by.media.ready.checks.remote_b2.error, 'timeout');
    assert.strictEqual(by.community.status, 'up');
    assert.strictEqual(by.tools.status, 'degraded', 'liveness only is never green (WS-Q task 7)');
    assert.strictEqual(by.tools.basis, 'health', 'no readiness endpoint: liveness only, and the row says so');
    assert.strictEqual(by.tools.release, null);
    assert.ok(by.tools.release_error);
    assert.strictEqual(by.events.basis, 'ready-legacy');
    assert.strictEqual(by.events.status, 'degraded', 'an ad-hoc readiness body: no check can be verified, so not green');
    assert.match(by.events.reason, /not in the openvibe-shared\/ready shape/);
    assert.strictEqual(by.live.status, 'down', 'unreachable is down');

    // No fake green (WS-Q task 7): skipped checks never make a row green, whatever Shared version wrote the body.
    const { statusFromReady, readySummary } = require('../server/registry/ecosystem');
    const okRes = { ok: true };
    const skippedCheck = { status: 'skipped', required: false, reason: 'not configured', latency_ms: 0, checked_at: '2026-09-28T00:00:00Z' };
    const withSkip = { ready: true, status: 'ready', failed: [], degraded: [], skipped: ['discord_bot'], checks: { db: check('ok', true), discord_bot: skippedCheck } };
    assert.strictEqual(statusFromReady(okRes, withSkip).status, 'up', 'an optional skip beside a passing check stays up');
    assert.deepStrictEqual(readySummary(withSkip).checks.discord_bot, { status: 'skipped', required: false, latency_ms: 0, checked_at: '2026-09-28T00:00:00Z', reason: 'not configured' });
    assert.deepStrictEqual(readySummary(withSkip).skipped, ['discord_bot']);
    assert.strictEqual(statusFromReady(okRes, { ready: true, status: 'ready', failed: [], degraded: [], checks: { a: skippedCheck } }).status, 'degraded', 'all skipped: not green');
    assert.strictEqual(statusFromReady(okRes, { ready: true, status: 'ready', failed: [], degraded: [], checks: {} }).status, 'degraded', 'no checks: not green');
    assert.strictEqual(statusFromReady({ ok: false }, { status: 'x' }).status, 'down');
    assert.ok(!('realtime' in by), 'openvibe-contracts 0.78.0 removed the realtime manifest');
    assert.strictEqual(by.contracts.status, 'not-running');
    assert.strictEqual(by.contracts.label, `not running (library, released v${require('openvibe-contracts/package.json').version})`);
    for (const s of r.body.services) assert.ok(s.checked_at, `${s.id} says when it was checked`);
    assert.ok('developer_path' in r.body && 'tools_job_proof' in r.body, 'the scheduled proofs are in the API (null until they report)');
    assert.strictEqual(r.body.summary.up + r.body.summary.degraded + r.body.summary.down + r.body.summary['not-running'] + r.body.summary.unknown, contracts.services.manifests.length);

    // A required failure on the service is 'down', with its failed checks.
    communityDown = true;
    await eco.pollAll();
    by = Object.fromEntries((await json('/api/v1/status')).body.services.map(s => [s.id, s]));
    assert.strictEqual(by.community.status, 'down');
    assert.deepStrictEqual(by.community.ready.failed, ['db']);

    // The registry's runtime field says the same thing.
    r = await json('/api/v1/registry/services/community');
    assert.strictEqual(r.body.runtime.status, 'down');

    // Stale: older than three poll intervals is 'unknown', never the last good state.
    clock += 4 * 60000;
    by = Object.fromEntries((await json('/api/v1/status')).body.services.map(s => [s.id, s]));
    assert.strictEqual(by.network.status, 'unknown');
    assert.strictEqual(by.network.stale, true);
    assert.strictEqual(by.network.last_status, 'up');
    {
        // The poller stalled: the page does not keep calling the out-of-date rows up.
        const html = await (await fetch(base + '/status')).text();
        assert.ok(!html.includes('Everything is up') && !html.includes('everything else up'), 'stale rows are not "up" on the banner');
        assert.match(html, /<div class="st-banner st-k-[a-z-]+"><span class="st-dot" aria-hidden="true"><\/span><div><b>[^<]*not checked recently<\/b>/, 'the banner counts the services not checked recently');
    }
    clock -= 4 * 60000;

    // The page: server-rendered, noindex, no JavaScript needed to read it.
    const page = await fetch(base + '/status');
    const html = await page.text();
    assert.strictEqual(page.status, 200);
    assert.match(page.headers.get('x-robots-tag'), /noindex/);
    assert.ok(html.includes('<meta name="robots" content="noindex, nofollow">'));
    assert.ok(html.includes('id="svc-media"') && /id="svc-media"[\s\S]*?Degraded/.test(html));
    assert.ok(/id="svc-community"[\s\S]*?Down[\s\S]*?SQLITE_CANTOPEN/.test(html));
    assert.ok(!html.includes('id="svc-realtime"'), 'the page lists no realtime row, the manifest is gone');
    assert.ok(/id="svc-tools"[\s\S]*?liveness only/.test(html));
    // 2026-11-15 (the owner's phone shot: the table ran off the screen with huge gaps): a card per service, problems
    // first, a banner with the overall state and filter chips; the long explanation folds.
    assert.ok(/class="st-banner st-k-down"/.test(html), 'the banner says something is down');
    assert.ok(html.indexOf('id="svc-community"') < html.indexOf('id="svc-media"'), 'down before degraded');
    assert.ok(/<li class="st-card st-k-down" id="svc-community"/.test(html), 'a card per service');
    assert.ok(/name="st-show" value="down"/.test(html), 'a Down filter');
    assert.ok(!/<table>\s*<thead><tr><th>Service<\/th><th>Where<\/th>/.test(html), 'no services table');
    assert.ok(/<details class="st-how">/.test(html), 'the explanation folds');
    assert.ok(html.includes('<noscript>'), 'navigation without JavaScript');
    assert.ok(html.includes('SLO categories (proposals)'));
    assert.ok(html.includes('id="h-devpath"') && html.includes('id="h-toolsjob"'), 'both scheduled proofs have a section');
    const noScript = html.replace(/<script[\s\S]*?<\/script>/g, '');
    assert.ok(noScript.includes('aaaaaaaaaaaa'), 'the rows are in the HTML itself');

    // SLO categories: the ten from §15.19, every target labelled a proposal.
    r = await json('/api/v1/status/slo');
    assert.strictEqual(r.body.status, 'proposal');
    assert.strictEqual(r.body.categories.length, 10);
    for (const c of r.body.categories) {
        assert.ok(c.id && c.name && c.sli && c.proposed_target && ['integrity', 'availability', 'continuity'].includes(c.priority), c.id);
        assert.ok(Array.isArray(c.measured_by));
        if (!c.measured_by.length) assert.ok(/not instrumented/.test(c.measurement_status), `${c.id} says it is not measured`);
    }

    // The daily developer path (WS-N task 1): read from its result file, names and outcomes only.
    {
        const fsx = require('fs'); const osx = require('os'); const px = require('path');
        const { loadDevPath } = require('../server/status/routes');
        const f = px.join(fsx.mkdtempSync(px.join(osx.tmpdir(), 'ov-devpath-')), 'last.json');
        assert.strictEqual(loadDevPath(f), null, 'no file: nothing reported');
        fsx.writeFileSync(f, JSON.stringify({ ok: false, finished_at: '2026-09-25T22:54:43.000Z', steps: [{ name: 'account', ok: true }, { name: 'media', ok: false }, { name: 'events', ok: false, skipped: true }], secret: 'x' }));
        const d = loadDevPath(f);
        assert.deepStrictEqual(d, { ok: false, finished_at: '2026-09-25T22:54:43.000Z', steps: [{ name: 'account', ok: true, skipped: false }, { name: 'media', ok: false, skipped: false }, { name: 'events', ok: false, skipped: true }] }, 'only names and outcomes pass through');
        fsx.writeFileSync(f, 'not json');
        assert.strictEqual(loadDevPath(f), null);
    }

    for (const s of [network, media, community, tools, events]) s.srv.close();
    srv.close();
    console.log('status: all checks passed');
})().catch(err => { console.error(err); process.exit(1); });
