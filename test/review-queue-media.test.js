'use strict';
/**
 * OpenVibe.Media's held images in the review inbox (server/admin/review-queue.js, plan new 328): a read-only
 * section for staff.content.moderate, off until NETWORK_REVIEW_MEDIA=1. No Approve or Keep hidden: each image
 * links to OpenVibe.Vision's operator review. A moderator who opens the page for images cannot decide a
 * publication, and an editor who is not a moderator never sees (or fetches) the images.
 */
const assert = require('assert');
const http = require('http');
const express = require('express');
const path = require('path');
const { spawnSync } = require('child_process');
const contracts = require('openvibe-contracts');
const { createReviewQueueRouter, csrfToken } = require('../server/admin/review-queue');

const ADMIN_CAPS = contracts.staff.capabilitiesOf({ role: 'admin' });
const MOD_CAPS = ['staff.content.moderate'];
const EDITOR_CAPS = ['staff.editorial.manage'];

function upstream(answer) {
    const seen = [];
    let reply = answer;
    const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null });
            const [status, body] = typeof reply === 'function' ? reply(req) : [200, reply];
            res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
        });
    });
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({
        srv, seen, url: `http://127.0.0.1:${srv.address().port}`, set: (r) => { reply = r; },
    })));
}

const image = (id, state, createdAt, extra = {}) => ({
    site: 'media', kind: 'media_image', id, app: 'live', title: `PNG image ${id}`, state, createdAt,
    url: `https://evil.example/${id}.png`, editUrl: null,
    reasons: [{ code: `review_${state}`, text: `Reason for ${id}.` }],
    review: { decided_by: 'OpenVibe.Vision', path: `/api/v2/live/objects/${id}/review-decision` }, ...extra,
});

(async () => {
    const mediaItems = [
        image('med_b', 'hidden', '2026-12-02T00:00:00Z'),
        image('med_a', 'pending', '2026-12-01T00:00:00Z'),
        image('med_q', 'quarantined', '2026-11-01T00:00:00Z'),   // never listed by Media; dropped here too
    ];
    const media = await upstream({ site: 'media', items: mediaItems, counts: { pending: 1, hidden: 1 }, more: false });
    const wiki = await upstream((req) => [200, req.url === '/api/v1/review-queue'
        ? { items: [{ site: 'wiki', kind: 'wiki_page', id: 'pg_a', title: 'Title pg_a', revision: 2, url: '/x/pg_a', createdAt: '2026-10-01T00:00:00Z' }] }
        : { ok: true }]);
    const empty = await upstream({ items: [] });
    const key = 'test-signing-key';
    const envOff = { OV_MEDIA_INTERNAL_URL: media.url, OV_WIKI_INTERNAL_URL: wiki.url, OV_BLOG_INTERNAL_URL: empty.url, OV_NEWS_INTERNAL_URL: empty.url, OV_TRADE_INTERNAL_URL: empty.url };
    const envOn = { ...envOff, NETWORK_REVIEW_MEDIA: '1' };

    const requireAuth = (req, res, next) => {
        const raw = req.headers['x-test-user'];
        if (!raw) return res.status(401).json({ error: 'Authentication required' });
        const u = JSON.parse(raw);
        req.user = { id: u.id, role: u.role };
        req.token = `token-${u.id}`;
        req.tokenClaims = { staff_caps: u.caps || [] };
        next();
    };
    const serve = async (env) => {
        const app = express();
        app.use('/admin/review', createReviewQueueRouter({ requireAuth, config: { baseUrl: 'https://openvibe.network' }, privateKey: key, env }));
        const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
        return { server, base: `http://127.0.0.1:${server.address().port}` };
    };
    const off = await serve(envOff);
    const on = await serve(envOn);
    const who = (id, role, caps) => ({ 'x-test-user': JSON.stringify({ id, role, caps }) });
    const admin = who(1, 'admin', ADMIN_CAPS);
    const mod = who(2, 'global_mod', MOD_CAPS);
    const editor = who(3, 'user', EDITOR_CAPS);
    const get = async (base, path, headers) => {
        const r = await fetch(`${base}${path}`, { headers, redirect: 'manual' });
        return { status: r.status, text: await r.text() };
    };
    const reset = () => { media.seen.length = 0; wiki.seen.length = 0; };

    try {
        // Off by default: nothing changes. A moderator is still refused, an admin sees no Media section,
        // and Media is never asked.
        reset();
        assert.strictEqual((await get(off.base, '/admin/review', mod)).status, 403);
        assert.strictEqual((await get(off.base, '/admin/review/count', mod)).status, 403);
        const adminOff = await get(off.base, '/admin/review', admin);
        assert.strictEqual(adminOff.status, 200);
        assert.ok(!adminOff.text.includes('id="rq-media"'), 'no Media section while the switch is off');
        assert.strictEqual(media.seen.length, 0, 'Media is not asked while the switch is off');

        // On: a moderator sees only Media's images, read-only, each pointing at Vision's operator review.
        reset();
        const p = await get(on.base, '/admin/review', mod);
        assert.strictEqual(p.status, 200);
        assert.ok(p.text.includes('id="rq-media"'), 'the Media section is shown');
        assert.ok(!p.text.includes('id="rq-wiki"') && !p.text.includes('Title pg_a'), 'no publication section for a moderator');
        assert.strictEqual(wiki.seen.length, 0, 'the publications are not asked with a moderator\'s token');
        assert.deepStrictEqual(media.seen.map((s) => [s.url, s.auth]), [['/api/v1/review-queue', 'Bearer token-2']], 'Media is asked with the person\'s own token');
        assert.ok(!p.text.includes('/admin/review/action'), 'no Approve or Keep hidden form for an image');
        assert.ok(!/Approve for search|Keep hidden/.test(p.text), 'no publication buttons');
        assert.ok(p.text.includes('href="https://openvibe.vision/review"'), 'a pending image points at Vision\'s review');
        assert.ok(p.text.includes('href="https://openvibe.vision/review?category=sex_acts"'), 'a hidden image points at Vision\'s hidden list');
        assert.ok(p.text.includes('Decide in OpenVibe.Vision'));
        assert.ok(!p.text.includes('evil.example'), 'a URL Media sent is never rendered');
        assert.ok(!p.text.includes('med_q'), 'a quarantined image is never shown');
        assert.ok(p.text.indexOf('PNG image med_a') < p.text.indexOf('PNG image med_b'), 'oldest first');
        assert.ok(p.text.includes('Reason for med_a.'), 'Media\'s reason in words');

        const c = await (await fetch(`${on.base}/admin/review/count`, { headers: mod })).json();
        assert.deepStrictEqual([c.total, c.counts, c.unreachable], [2, { media: 2 }, []]);

        // Media holds more than it lists: the count is Media's own total, and the page says it shows a part.
        media.set({ site: 'media', items: mediaItems.slice(0, 2), counts: { pending: 3, hidden: 600 }, more: true });
        const big = await (await fetch(`${on.base}/admin/review/count`, { headers: mod })).json();
        assert.strictEqual(big.total, 603);
        assert.ok((await get(on.base, '/admin/review', mod)).text.includes('This shows the oldest 2 of the 603 waiting.'));

        // A moderator cannot decide a publication with the page's own form token, nor send an image decision.
        reset();
        const tokenFor2 = csrfToken({ id: 2 }, key);   // a valid form token of the moderator's own
        // main's rule for publications (only editorial staff decide them) answers the first; an image has no decision here.
        for (const [form, said] of [
            [{ csrf: tokenFor2, site: 'wiki', kind: 'wiki_page', id: 'pg_a', revision: '2', decision: 'approved' }, 'Only editorial staff review the publications'],
            [{ csrf: tokenFor2, site: 'media', kind: 'media_image', id: 'med_a', revision: '', decision: 'approved' }, 'Images are decided in OpenVibe.Vision'],
        ]) {
            const r = await fetch(`${on.base}/admin/review/action`, { method: 'POST', headers: { ...mod, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(), redirect: 'manual' });
            assert.strictEqual(r.status, 303);
            assert.ok(decodeURIComponent(r.headers.get('location') || '').includes(said), form.site);
        }
        // An admin (editorial staff too) cannot send an image decision either: no upstream write.
        const adminImage = await fetch(`${on.base}/admin/review/action`, { method: 'POST', headers: { ...admin, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ csrf: csrfToken({ id: 1 }, key), site: 'media', kind: 'media_image', id: 'med_a', revision: '', decision: 'approved' }).toString(), redirect: 'manual' });
        assert.ok(decodeURIComponent(adminImage.headers.get('location') || '').includes('Images are decided in OpenVibe.Vision'), 'an admin\'s image decision is refused');
        assert.strictEqual(wiki.seen.filter((s) => s.method === 'POST').length + media.seen.filter((s) => s.method === 'POST').length, 0, 'no upstream write');

        // An editor who is not a moderator: publications only; Media is never asked with their token.
        reset();
        const e = await get(on.base, '/admin/review', editor);
        assert.strictEqual(e.status, 200);
        assert.ok(e.text.includes('Title pg_a') && !e.text.includes('id="rq-media"'));
        assert.strictEqual(media.seen.length, 0);

        // An admin holds both: the publication keeps its forms, the image keeps none.
        media.set({ site: 'media', items: mediaItems, counts: { pending: 1, hidden: 1 } });
        const a = await get(on.base, '/admin/review', admin);
        assert.ok(a.text.includes('Title pg_a') && a.text.includes('id="rq-media"'));
        const mediaPart = a.text.slice(a.text.indexOf('id="rq-media"'));
        assert.ok(!mediaPart.slice(0, mediaPart.indexOf('</section>')).includes('/admin/review/action'), 'no form in the Media section');
        const adminCount = await (await fetch(`${on.base}/admin/review/count`, { headers: admin })).json();
        assert.strictEqual(adminCount.total, 3);

        // A failed or listless answer is a visible error, never "nothing is waiting".
        for (const reply of [() => [500, { error: 'down' }], () => [200, {}]]) {
            media.set(reply);
            const f = await get(on.base, '/admin/review', mod);
            assert.ok(f.text.includes('OpenVibe.Media did not answer'), 'the error is shown');
            assert.ok(!f.text.includes('No image waits'), 'not shown as empty');
            const fc = await (await fetch(`${on.base}/admin/review/count`, { headers: mod })).json();
            assert.deepStrictEqual(fc.unreachable, ['media']);
        }
        // Media says some wait but sends none the page can show (an upload finished between its list and its count):
        // the section says so, never "nothing is waiting" beside a count of 3.
        media.set({ site: 'media', items: [], counts: { pending: 3, hidden: 0 }, more: false });
        const unshown = await get(on.base, '/admin/review', mod);
        assert.ok(unshown.text.includes('id="rq-media"'), 'the Media section is there');
        assert.ok(!unshown.text.includes('Nothing is waiting') && !unshown.text.includes('No image waits'), 'not shown as empty while Media counts 3');
        assert.ok(unshown.text.includes('OpenVibe.Media says 3 wait, but sent none this page can show.'), 'the count is said in words');
        assert.ok(!unshown.text.includes('oldest 0'), 'no "the oldest 0 of 3"');
        assert.strictEqual((await (await fetch(`${on.base}/admin/review/count`, { headers: mod })).json()).total, 3);

        // Where Media is: Network's resolved address (its URL registry, an admin's override included, in
        // config.services.media), read at each request like every other Network call to Media; not only the env.
        media.set({ site: 'media', items: mediaItems, counts: { pending: 1, hidden: 1 } });
        const moved = await upstream({ site: 'media', items: [image('med_moved', 'pending', '2026-12-03T00:00:00Z')], counts: { pending: 1 } });
        const liveConfig = { baseUrl: 'https://openvibe.network', services: { media: { internalUrl: media.url } } };
        const regApp = express();
        regApp.use('/admin/review', createReviewQueueRouter({ requireAuth, config: liveConfig, privateKey: key, env: { NETWORK_REVIEW_MEDIA: '1' } }));
        const reg = await new Promise((resolve) => { const s = regApp.listen(0, '127.0.0.1', () => resolve(s)); });
        const regBase = `http://127.0.0.1:${reg.address().port}`;
        try {
            reset();
            const r1 = await get(regBase, '/admin/review', mod);
            assert.ok(r1.text.includes('PNG image med_a') && !r1.text.includes('did not answer'), 'the registry\'s Media is asked when the env names none');
            assert.strictEqual(media.seen.length, 1);
            liveConfig.services.media.internalUrl = `${moved.url}/`;   // an admin's registry change, applied while running
            const r2 = await get(regBase, '/admin/review', mod);
            assert.ok(r2.text.includes('PNG image med_moved') && !r2.text.includes('PNG image med_a'), 'the new address counts at once');
            assert.deepStrictEqual(moved.seen.map((s) => [s.url, s.auth]), [['/api/v1/review-queue', 'Bearer token-2']]);
            assert.strictEqual(media.seen.length, 1, 'the old address is not asked again');
        } finally {
            reg.close();
            moved.srv.close();
        }
        // The contracts check CI runs (openvibe-contracts-check --service network) passes for this file: the Media
        // source's staff role is not read as a Network service capability that the contracts do not define.
        const root = path.join(__dirname, '..');
        const check = spawnSync(process.execPath, [require.resolve('openvibe-contracts/bin/check-service.js'), '--service', 'network', '--src', 'server/admin'], { cwd: root, encoding: 'utf8' });
        assert.ok(!`${check.stdout}${check.stderr}`.includes('server/admin/review-queue.js:'), `contracts check: ${check.stderr}`);
        assert.ok(!/\bstaff\.content\.moderate\b/.test(check.stdout.split('capabilities enforced')[1] || ''), 'not counted as an enforced service capability');
        console.log('review-queue-media: ok');
    } finally {
        for (const s of [off.server, on.server, media.srv, wiki.srv, empty.srv]) s.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
