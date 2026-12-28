'use strict';
// OpenVibe Terms publishing-time discovery (plan-link-graph-1218 piece 4): only a verified publisher's published
// public page with its canonical revision reaches AI; AI candidates must be source-grounded, non-people, non-private,
// non-OpenVibe unknown concepts; canonical publications/revisions are bound and deduplicated before AI dispatch;
// sightings, counts and promotion are atomic; an accepted 202 AI run is polled, a timed-out or poll-failed run is
// cancelled, a superseded in-flight revision records nothing, failed attempts are bounded, and cancelled no-retention
// runs recover with fresh publisher input; the weekly review survives restarts via its persisted schedule and excludes
// terms that entered the registry.
const assert = require('assert');
const express = require('express');
const { getDb } = require('../server/db/database');
const T = require('../server/terms');
const { createDiscovery, createAiExtractor, router, locatePage, termExtractionKey, containsPhrase, isPrivateIdentifier, isOpenVibeTerm, normalizeRevision } = require('../server/terms/discovery');

const sites = [
    { id: 'blog', service: 'blog', name: 'Blog', host: 'openvibe.blog', status: 'open', tagline: 'Write' },
    { id: 'wiki', service: 'wiki', name: 'Wiki', host: 'openvibe.wiki', status: 'open', tagline: 'Knowledge' },
    { id: 'video', service: 'media-hub', name: 'Video', host: 'openvibe.video', status: 'open', tagline: 'Video' },
    { id: 'soon', service: 'soon', name: 'Soon', host: 'openvibe.soon', status: 'soon' },
];
const catalog = { peek: () => ({ catalog: { tools: [] } }) };
const PUB = { visibility: 'public', published: true };
// Built from parts so a secret scanner does not read this test identifier as a live API key.
const PROBE_TOKEN = ['sk', 'test', 'abcdefghijklmnop'].join('_');
const PRIVATE_SUBJECT = ['usr', '01JAB2C3D4E5F6G7H8J9K0MNPQ'].join('_');

(async () => {
    const db = getDb();
    for (const table of ['term_discovery_heads', 'term_discovery_pages', 'term_discovery_publications', 'term_discoveries', 'term_discovery_reviews', 'term_requests']) await db.prepare(`DELETE FROM ${table}`).run();
    const terms = T.createTerms({ db, sites, catalog, log: { warn() {} } });
    await terms.refresh();

    let clock = Date.parse('2026-12-20T12:00:00Z');
    let nextConcepts = [];
    const calls = [];
    let pendingRelease = null, pendingEntered = null;
    const extract = async (input) => {
        calls.push(input);
        if (pendingRelease) { const r = pendingRelease; pendingRelease = null; const e = pendingEntered; pendingEntered = null; if (e) e(); await r; }
        return nextConcepts;
    };
    const discovery = createDiscovery({ db, terms, sites, now: () => clock, extract });

    // Verified publisher + public publication + canonical revision gates: rejected before any AI dispatch.
    nextConcepts = ['Should Not Run'];
    for (const [bad, why] of [
        [{ service: 'blog', url: 'https://openvibe.blog/p', text: 'x', published: 'yes', visibility: 'public', revision: '1' }, 'non-boolean published'],
        [{ service: 'wiki', url: 'https://openvibe.blog/p', text: 'x', published: false, revision: '1' }, 'a foreign publisher cannot withdraw a page'],
        [{ service: 'blog', url: 'https://openvibe.blog/p', text: 'x', published: false, revision: 'bad revision' }, 'malformed withdrawal revision'],
        [{ service: 'blog', url: 'https://openvibe.blog/p', text: 'x', visibility: 'public', revision: '1' }, 'missing published'],
        [{ service: 'blog', url: 'https://openvibe.blog/p', text: 'x', published: true, revision: '1' }, 'missing visibility'],
        [{ service: 'wiki', url: 'https://openvibe.blog/p', text: 'x', ...PUB, revision: '1' }, 'publisher does not own the site'],
        [{ url: 'https://openvibe.blog/p', text: 'x', ...PUB, revision: '1' }, 'no publisher service'],
        [{ service: 'blog', url: 'http://openvibe.blog/p', text: 'x', ...PUB, revision: '1' }, 'http URL'],
        [{ service: 'blog', url: 'https://elsewhere.example/x', text: 'x', ...PUB, revision: '1' }, 'off-network URL'],
        [{ service: 'blog', url: 'https://openvibe.soon/x', text: 'x', ...PUB, revision: '1' }, 'not-yet-open site'],
        [{ service: 'blog', url: 'https://someone@openvibe.blog/x', text: 'x', ...PUB, revision: '1' }, 'credentials in URL'],
    ]) {
        await assert.rejects(() => discovery.discover(bad), (e) => [400, 403].includes(e.status) && /^terms\./.test(e.code), why);
    }
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', ...PUB }), (e) => e.status === 400 && e.code === 'terms.revision_required', 'missing revision');
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', ...PUB, revision: 'bad revision' }), (e) => e.status === 400 && e.code === 'terms.revision_required', 'malformed revision');
    await assert.rejects(() => discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', ...PUB, revision: '1',
        publication: { ...PUB, revision: '1', canonical_url: 'https://openvibe.blog/other' },
    }), (e) => e.status === 400 && e.code === 'terms.invalid_publication', 'canonical_url must bind to the published page');
    // A page any copy calls unpublished, not public or deleted is withdrawn, never sent to AI.
    for (const [gone, why] of [
        [{ published: true, visibility: 'private' }, 'private visibility'],
        [{ published: false, visibility: 'public' }, 'unpublished'],
        [{ deleted: true }, 'deleted'],
        [{ published: true, visibility: 'public', publication: { published: false, visibility: 'public', revision: '1' } }, 'contradictory publication flags'],
    ]) {
        const w = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', revision: '1', ...gone });
        assert.deepStrictEqual([w.withdrawn, w.revision, w.concepts], [true, '1', []], why);
    }
    await assert.rejects(() => discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', ...PUB, revision: '1',
        publication: { ...PUB, revision: '2' },
    }), (e) => e.status === 400 && e.code === 'terms.invalid_publication', 'publication revision must agree with the top-level revision');
    assert.strictEqual(calls.length, 0, 'no AI call before publisher/public/revision validation');
    assert.deepStrictEqual(await db.prepare('SELECT COUNT(*) AS n FROM term_discovery_publications').get(), { n: 0 });
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/p', text: 'WebTransport', ...PUB, revision: '1' }),
        (e) => e.status === 409 && e.code === 'terms.stale_revision', 'a late publish of a withdrawn revision is stale');
    assert.strictEqual(calls.length, 0);

    // The safety checks read the same normalised form as source grounding: full-width emails, IPs, domains and
    // OpenVibe names are refused like their ASCII spelling, even when the source carries them on two public pages.
    const WIDE = ['Alice\uff20example\uff0ecom', 'Call 192\uff0e168\uff0e0\uff0e1 Now', 'Visit Example\uff0ecom Today', 'Call 10\u30020\u30020\u30021 Now',
        'Mail bob\u200b@\u200bexample.org', '\uff2f\uff50\uff45\uff4e\uff36\uff49\uff42\uff45 Widgets'];
    for (const w of WIDE.slice(0, 5)) assert.ok(isPrivateIdentifier(w), `private after normalisation: ${w}`);
    assert.ok(isOpenVibeTerm(WIDE[5]), 'a full-width OpenVibe name is an OpenVibe term');
    assert.ok(!isPrivateIdentifier('Tailscale Funnel') && !isPrivateIdentifier('HTTP/3'), 'ordinary concepts stay eligible');
    for (const [i, path] of [[1, 'wide-one'], [2, 'wide-two']]) {
        nextConcepts = [...WIDE, '\uff37\uff49\uff44\uff45 Protocol'];
        const wide = await discovery.discover({ service: 'blog', url: `https://openvibe.blog/post/${path}`, revision: `wide${i}`, title: 'Contact',
            text: `${WIDE.join(', ')} and \uff37\uff49\uff44\uff45 Protocol.`, ...PUB });
        assert.deepStrictEqual(wide.concepts, ['Wide Protocol'], 'only the eligible concept, stored in its normalised form');
    }
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), ['Wide Protocol'], 'no full-width private identifier reaches the public request list');
    assert.deepStrictEqual((await db.prepare('SELECT name_key FROM term_discoveries ORDER BY name_key').all()).map((r) => r.name_key), ['wide protocol']);
    for (const path of ['wide-one', 'wide-two']) await discovery.discover({ service: 'blog', url: `https://openvibe.blog/post/${path}`, deleted: true });
    assert.deepStrictEqual(await terms.open(), [], 'deleting both pages clears the automatic request');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'wide protocol'").get(), undefined);
    calls.length = 0;
    for (const table of ['term_discovery_heads', 'term_discovery_publications']) await db.prepare(`DELETE FROM ${table}`).run();

    // Dots and hosts: a middle dot, a katakana middle dot, a two-dot leader or a host under an unlisted top-level domain
    // reads as the IP or domain it spells, so discovery never promotes it to the public request list either.
    const DOTTED = ['Call 10\u00b70\u00b70\u00b71 Now', 'Call 10\u30fb0\u30fb0\u30fb1 Now', 'Call 10\u20250\u20250\u20251 Now', 'Visit Example\u00b7shop Today', 'Visit Example.online Today'];
    for (const d of DOTTED) assert.ok(isPrivateIdentifier(d), `private as a dot: ${d}`);
    for (const [i, path] of [[1, 'dot-one'], [2, 'dot-two']]) {
        nextConcepts = [...DOTTED, 'Dotted Protocol'];
        const dotted = await discovery.discover({ service: 'blog', url: `https://openvibe.blog/post/${path}`, revision: `dot${i}`, title: 'Contact',
            text: `${DOTTED.join(', ')} and Dotted Protocol.`, ...PUB });
        assert.deepStrictEqual(dotted.concepts, ['Dotted Protocol'], 'only the eligible concept');
    }
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), ['Dotted Protocol'], 'no dotted private identifier reaches the public request list');
    for (const path of ['dot-one', 'dot-two']) await discovery.discover({ service: 'blog', url: `https://openvibe.blog/post/${path}`, deleted: true });
    assert.deepStrictEqual(await terms.open(), [], 'deleting both pages clears the automatic request');
    calls.length = 0;
    for (const table of ['term_discovery_heads', 'term_discovery_publications']) await db.prepare(`DELETE FROM ${table}`).run();

    // One public page: known terms, OpenVibe terms, people/author names, handles, private identifiers, URLs/markup,
    // ungrounded answers and the author name are dropped; the valid source-grounded concept is recorded once.
    nextConcepts = ['OpenVibe Connect', '@someone', 'lowercase', 'http://x.y/z', 'a b c d e f g', '<script>', 'Tailscale Funnel', 'tailscale  funnel',
        'Imaginary Protocol', 'Alice Example', '192.168.1.42', 'alice@example.com', PROBE_TOKEN, PRIVATE_SUBJECT,
        'OpenVibe Widgets', 'Kubernetes Integration', 'Alice'];
    let out = await discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/post/one?utm_source=x#part', revision: 'rev-1', title: 'NAT hole punching',
        text: `Tailscale Funnel and OpenVibe Connect. Alice Example wrote this on 192.168.1.42 (alice@example.com) with ${PROBE_TOKEN} and ${PRIVATE_SUBJECT}.`,
        ...PUB, author: { name: 'Alice Example', username: 'alice' },
    });
    assert.deepStrictEqual(out.concepts, ['Tailscale Funnel']);
    assert.strictEqual(out.revision, 'rev-1');
    assert.deepStrictEqual(out.promoted, []);
    assert.strictEqual(calls[0].site, 'blog');
    assert.strictEqual(calls[0].url, 'https://openvibe.blog/post/one', 'canonical URL in AI input and records');
    assert.strictEqual(calls[0].revision, 'rev-1', 'revision in AI input');
    assert.strictEqual((await db.prepare("SELECT count, status FROM term_discoveries WHERE name_key = 'tailscale funnel'").get()).count, 1);
    assert.deepStrictEqual((await terms.open()).map((r) => r.name), [], 'one sighting is not requested yet');
    assert.strictEqual((await db.prepare('SELECT status, revision FROM term_discovery_publications').get()).revision, 'rev-1');
    assert.strictEqual((await db.prepare('SELECT revision, content_hash FROM term_discovery_heads').get()).revision, 'rev-1');

    // The same canonical publication + revision with URL variants is answered from cache without a second AI dispatch.
    const beforeDuplicate = calls.length;
    nextConcepts = ['Should Not Run Again'];
    out = await discovery.discover({
        service: 'blog', url: 'https://www.openvibe.blog/post/one/?utm_source=y&utm_medium=z#frag', revision: 'rev-1', title: 'NAT hole punching',
        text: `Tailscale Funnel and OpenVibe Connect. Alice Example wrote this on 192.168.1.42 (alice@example.com) with ${PROBE_TOKEN} and ${PRIVATE_SUBJECT}.`,
        ...PUB,
    });
    assert.strictEqual(out.duplicate, true);
    assert.deepStrictEqual(out.concepts, ['Tailscale Funnel']);
    assert.strictEqual(calls.length, beforeDuplicate, 'duplicate publication deduplicated before AI');
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'tailscale funnel'").get()).count, 1);

    // The same canonical publication + revision with different content is refused, never answered from the old cache.
    await assert.rejects(() => discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/post/one', revision: 'rev-1', title: 'Edited copy', text: 'different content', ...PUB,
    }), (e) => e.status === 409 && e.code === 'terms.revision_conflict');
    assert.strictEqual(calls.length, beforeDuplicate, 'revision conflict dispatches no AI');

    // Site service mapping works for a product site whose service differs from its id.
    nextConcepts = ['WebCodecs'];
    out = await discovery.discover({ service: 'media-hub', url: 'https://openvibe.video/watch?v=1', revision: 'v1', title: 'Clip', text: 'WebCodecs is used here.', ...PUB });
    assert.deepStrictEqual(out.concepts, ['WebCodecs']);

    // A second distinct published page promotes it into the existing term request store; a third does not duplicate.
    nextConcepts = ['Tailscale Funnel', 'Cloudflare Tunnel'];
    out = await discovery.discover({ service: 'wiki', url: 'https://openvibe.wiki/glossary/tunnel#section', revision: 's1', title: 'Tunnels', text: 'Tailscale Funnel and Cloudflare Tunnel', ...PUB });
    assert.deepStrictEqual(out.promoted, ['Tailscale Funnel']);
    let row = await db.prepare("SELECT count, status FROM term_discoveries WHERE name_key = 'tailscale funnel'").get();
    assert.deepStrictEqual([row.count, row.status], [2, 'requested']);
    assert.deepStrictEqual((await terms.open()).map((r) => [r.name, r.count]), [['Tailscale Funnel', 1]]);
    nextConcepts = ['Tailscale Funnel'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/three', revision: 't1', title: 'Three', text: 'Tailscale Funnel', ...PUB });
    assert.deepStrictEqual(out.promoted, []);
    assert.strictEqual((await db.prepare("SELECT count FROM term_requests WHERE name_key = 'tailscale funnel'").get()).count, 1, 'promotion happens once');

    // Concurrent identical publications: one claim, one AI dispatch; the duplicate returns accepted/in-progress.
    nextConcepts = ['HTTP/3'];
    let release; const gate = new Promise((r) => { release = r; });
    let signalEntered; const entered = new Promise((r) => { signalEntered = r; });
    pendingRelease = gate; pendingEntered = signalEntered;
    const p1 = discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/concurrent', revision: 'c1', title: 'Concurrent', text: 'HTTP/3 is fast', ...PUB });
    await entered;
    const p2 = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/concurrent', revision: 'c1', title: 'Concurrent', text: 'HTTP/3 is fast', ...PUB });
    assert.strictEqual(p2.accepted, true);
    assert.strictEqual(calls.filter((x) => x.url === 'https://openvibe.blog/post/concurrent').length, 1, 'one AI dispatch under concurrency');
    release();
    const r1 = await p1;
    assert.deepStrictEqual(r1.concepts, ['HTTP/3']);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'http/3'").get()).count, 1);

    // An interrupted run whose lease expired is reclaimed and finishes exactly once.
    const interrupted = locatePage('https://openvibe.blog/post/interrupted', sites);
    const interruptedHash = require('crypto').createHash('sha256').update('Wasm\nWebAssembly Component Model').digest('hex');
    await db.prepare(`INSERT INTO term_discovery_heads (publication_key, revision, content_hash, url) VALUES (?, 'i1', ?, ?)`)
        .run(interrupted.key, interruptedHash, interrupted.url);
    await db.prepare(`INSERT INTO term_discovery_publications (publication_key, revision, service, site, url, content_hash, status, lease_until, attempts, updated_at)
        VALUES (?, 'i1', 'blog', 'blog', ?, ?, 'running', 1, 1, ov_now())`).run(interrupted.key, interrupted.url, interruptedHash);
    nextConcepts = ['WebAssembly Component Model'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/interrupted', revision: 'i1', title: 'Wasm', text: 'WebAssembly Component Model', ...PUB });
    assert.deepStrictEqual(out.concepts, ['WebAssembly Component Model']);
    const pubRow = await db.prepare("SELECT status, attempts FROM term_discovery_publications WHERE publication_key = ? AND revision = 'i1'").get(interrupted.key);
    assert.deepStrictEqual([pubRow.status, pubRow.attempts], ['done', 2]);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'webassembly component model'").get()).count, 1);

    // Invalid content is refused; extractor failure marks the publication failed and a later retry finishes it once.
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/x', revision: 'x1', title: '', text: '', ...PUB }), (e) => e.status === 400 && e.code === 'terms.invalid_content');
    const broken = createDiscovery({ db, terms, sites, extract: async () => { throw new Error('AI down'); }, log: { warn() {} } });
    await assert.rejects(() => broken.discover({ service: 'blog', url: 'https://openvibe.blog/post/retry', revision: 'r1', title: 'Retry', text: 'WebTransport', ...PUB }), (e) => e.status === 503 && e.code === 'terms.discovery_unavailable');
    assert.strictEqual((await db.prepare("SELECT status FROM term_discovery_publications WHERE url = 'https://openvibe.blog/post/retry'").get()).status, 'failed');
    nextConcepts = ['WebTransport'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/retry', revision: 'r1', title: 'Retry', text: 'WebTransport', ...PUB });
    assert.deepStrictEqual(out.concepts, ['WebTransport']);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'webtransport'").get()).count, 1);

    // An unseen older revision after a newer one is stale too, and a revision superseded while its extraction is
    // in flight is neither recorded nor promoted.
    nextConcepts = ['HTTP/2'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/order', revision: 'rev-9', title: 'Order', text: 'HTTP/2', ...PUB });
    assert.deepStrictEqual(out.concepts, ['HTTP/2']);
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/order', revision: 'rev-2', title: 'Order', text: 'HTTP/2', ...PUB }),
        (e) => e.status === 409 && e.code === 'terms.stale_revision', 'unseen older revision is stale');
    let releaseRace, raceEnteredResolve;
    const raceGate = new Promise((r) => { releaseRace = r; });
    const raceEntered = new Promise((r) => { raceEnteredResolve = r; });
    const raceDiscovery = createDiscovery({ db, terms, sites, now: () => clock, extract: async (input) => {
        if (input.revision === 'r1') { raceEnteredResolve(); await raceGate; return ['Stale Race Protocol']; }
        return ['Fresh Race Protocol'];
    } });
    const racing = raceDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/race', revision: 'r1', title: 'Race', text: 'Stale Race Protocol', ...PUB });
    await raceEntered;
    const fresh = await raceDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/race', revision: 'r2', title: 'Race', text: 'Fresh Race Protocol', ...PUB });
    assert.deepStrictEqual(fresh.concepts, ['Fresh Race Protocol']);
    releaseRace();
    await assert.rejects(() => racing, (e) => e.status === 409 && e.code === 'terms.stale_revision', 'stale in-flight revision is refused at promotion');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'stale race protocol'").get(), undefined, 'stale in-flight revision records no sighting');
    assert.ok(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'fresh race protocol'").get());

    // Failed extractions are bounded per revision.
    let boundCalls = 0;
    const boundDiscovery = createDiscovery({ db, terms, sites, extract: async () => { boundCalls++; throw new Error('AI down'); }, log: { warn() {} } });
    const boundInput = { service: 'blog', url: 'https://openvibe.blog/post/bounded', revision: 'b1', title: 'Bound', text: 'WebTransport', ...PUB };
    for (let i = 1; i <= 4; i++) {
        await assert.rejects(() => boundDiscovery.discover(boundInput), (e) => e.status === 503 && e.code === 'terms.discovery_unavailable');
    }
    await assert.rejects(() => boundDiscovery.discover(boundInput), (e) => e.status === 409 && e.code === 'terms.discovery_exhausted', 'attempt limit is enforced');
    assert.strictEqual(boundCalls, 4, 'one bounded extraction attempt per retry');

    // Weekly review ranks pending unknowns; the persisted schedule survives restarts; resolved registry terms drop out.
    const report = await discovery.weeklyReview();
    assert.strictEqual(report.day, '2026-12-20');
    assert.strictEqual(report.pending, 7);
    assert.deepStrictEqual(report.unknowns.map((u) => u.name).sort(), ['Cloudflare Tunnel', 'Fresh Race Protocol', 'HTTP/2', 'HTTP/3', 'WebAssembly Component Model', 'WebCodecs', 'WebTransport'].sort());
    const stored = await db.prepare("SELECT pending, top_json FROM term_discovery_reviews WHERE day = '2026-12-20'").get();
    assert.strictEqual(stored.pending, 7);
    const notDue = await discovery.reviewIfDue();
    assert.deepStrictEqual([notDue.due, notDue.skipped, notDue.day], [false, true, '2026-12-20']);
    clock += 7 * 24 * 60 * 60 * 1000;
    const due = await discovery.reviewIfDue();
    assert.deepStrictEqual([due.due, due.day], [true, '2026-12-27']);
    assert.strictEqual((await db.prepare("SELECT COUNT(*) AS n FROM term_discovery_reviews").get()).n, 2);
    await terms.request('Cloudflare Tunnel', 'https://openvibe.blog/post/two');
    await terms.done('Cloudflare Tunnel', 'https://openvibe.wiki/glossary/cloudflare-tunnel', 'A tunnel to a local service');
    await terms.refresh();
    const afterResolved = await discovery.review();
    assert.strictEqual(afterResolved.pending, 6);
    assert.ok(!afterResolved.unknowns.some((u) => u.name === 'Cloudflare Tunnel'), 'resolved registry term excluded from review');
    assert.strictEqual((await db.prepare("SELECT status FROM term_discoveries WHERE name_key = 'cloudflare tunnel'").get()).status, 'resolved');

    // A newer public revision of the same canonical page is accepted as its own ledger row/key; the old revision
    // replayed afterwards is stale, and numeric revisions cannot go backwards.
    nextConcepts = ['Tailscale Funnel', 'HTMX'];
    out = await discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/post/one', revision: 'rev-2', title: 'NAT hole punching',
        text: 'WebGPU and Tailscale Funnel and HTMX.',
        ...PUB,
    });
    assert.deepStrictEqual(out.concepts, ['Tailscale Funnel', 'HTMX']);
    assert.strictEqual(calls[calls.length - 1].revision, 'rev-2');
    assert.strictEqual((await db.prepare("SELECT status FROM term_discovery_publications WHERE publication_key = ? AND revision = 'rev-2'").get(locatePage('https://openvibe.blog/post/one', sites).key)).status, 'done');
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'tailscale funnel'").get()).count, 3, 'same canonical page does not count twice across revisions');
    const beforeStale = calls.length;
    await assert.rejects(() => discovery.discover({
        service: 'blog', url: 'https://openvibe.blog/post/one', revision: 'rev-1', title: 'NAT hole punching',
        text: `Tailscale Funnel and OpenVibe Connect. Alice Example wrote this on 192.168.1.42 (alice@example.com) with ${PROBE_TOKEN} and ${PRIVATE_SUBJECT}.`,
        ...PUB,
    }), (e) => e.status === 409 && e.code === 'terms.stale_revision', 'old revision replay after newer is stale');
    nextConcepts = [];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/revisions', revision: '2', title: 'Revisions', text: 'No concepts here', ...PUB });
    assert.deepStrictEqual(out.concepts, []);
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/revisions', revision: '1', title: 'Revisions', text: 'No concepts here', ...PUB }),
        (e) => e.status === 409 && e.code === 'terms.stale_revision', 'numeric revision cannot move backwards');
    assert.strictEqual(calls.length, beforeStale + 1, 'stale revisions dispatch no AI');

    // Routes: verified service token + own service for discovery, staff session for the weekly list; duplicates are 200
    // cached results and invalid revisions/conflicts map to their own HTTP errors.
    const app = express();
    app.use(express.json());
    const serviceGuard = (req, res, next) => {
        const token = req.headers.authorization;
        if (!['Bearer svc', 'Bearer svc-wiki'].includes(token)) return res.status(401).json({ error: 'service token' });
        req.principal = { sub: token === 'Bearer svc-wiki' ? 'svc:wiki' : 'svc:blog' };
        next();
    };
    const requireAuth = (req, res, next) => {
        const role = req.headers.authorization === 'Bearer admin' ? 'admin' : req.headers.authorization === 'Bearer user' ? 'user' : null;
        if (!role) return res.status(401).end();
        req.user = { role };
        next();
    };
    app.use('/api/v1/terms', router({ discovery, requireAuth, serviceGuard }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}/api/v1/terms`;
    const post = (path, body, auth) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
    try {
        assert.strictEqual((await post('/discover', { service: 'blog', url: 'https://openvibe.blog/x', revision: '1', text: 'x', ...PUB })).status, 401);
        assert.strictEqual((await post('/discover', { service: 'blog', url: 'https://openvibe.blog/x', revision: '1', text: 'x', ...PUB }, 'Bearer svc-wiki')).status, 403, 'token service must match publisher');
        let w = await post('/discover', { service: 'blog', url: 'https://openvibe.blog/x', revision: '1', visibility: 'private', published: true }, 'Bearer svc');
        assert.strictEqual(w.status, 200, 'a hidden page is withdrawn over HTTP');
        assert.strictEqual((await w.json()).withdrawn, true);
        w = await post('/discover', { service: 'blog', url: 'https://openvibe.blog/x', deleted: true }, 'Bearer svc-wiki');
        assert.strictEqual(w.status, 403, 'only the page\'s own publisher can withdraw it');
        assert.strictEqual((await post('/discover', { service: 'blog', url: 'https://openvibe.blog/x', text: 'x', ...PUB }, 'Bearer svc')).status, 400, 'missing revision over HTTP');
        nextConcepts = ['WebGPU'];
        const body = { service: 'blog', url: 'https://openvibe.blog/post/http', revision: 'h1', title: 'Web', text: 'WebGPU renders', ...PUB };
        let r = await post('/discover', body, 'Bearer svc');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual((await r.json()).concepts, ['WebGPU']);
        const before = calls.length;
        r = await post('/discover', body, 'Bearer svc');
        assert.strictEqual(r.status, 200);
        assert.strictEqual((await r.json()).duplicate, true);
        assert.strictEqual(calls.length, before, 'duplicate HTTP retry dispatches no AI');
        r = await post('/discover', { ...body, title: 'Changed', text: 'Other text' }, 'Bearer svc');
        assert.strictEqual(r.status, 409, 'revision conflict maps to 409');
        assert.strictEqual((await r.json()).code, 'terms.revision_conflict');
        assert.strictEqual((await post('/discover', { service: 'blog', url: 'ftp://openvibe.blog/x', revision: '1', text: 'x', ...PUB }, 'Bearer svc')).status, 400);
        assert.strictEqual((await fetch(`${base}/unknowns`)).status, 401);
        assert.strictEqual((await fetch(`${base}/unknowns`, { headers: { authorization: 'Bearer user' } })).status, 403);
        r = await fetch(`${base}/unknowns`, { headers: { authorization: 'Bearer admin' } });
        assert.strictEqual(r.status, 200);
        const list = await r.json();
        assert.ok(list.pending >= 5);
        assert.ok(list.unknowns.some((u) => u.name === 'WebGPU'));
    } finally { await new Promise((resolve) => server.close(resolve)); }

    // The default AI extractor creates one idempotent, privacy-restricted revision run and finishes an accepted 202
    // run by polling its Location.
    const fetchCalls = [];
    let polls = 0;
    const extract202 = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 'net-token', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            fetchCalls.push({ url: String(url), opts });
            if (opts.method === 'POST') {
                return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? '/api/v1/runs/run_1' : null) }, json: async () => ({ run: { id: 'run_1', status: 'running' } }) };
            }
            if (String(url) === 'http://ai.example/api/v1/runs/run_1') {
                polls++;
                if (polls === 1) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_1', status: 'running' } }) };
                return { ok: true, status: 201, headers: { get: () => null }, json: async () => ({ run: { id: 'run_1', status: 'succeeded', output: { concepts: ['HTTP/3', 'WebTransport'] } } }) };
            }
            throw new Error('unexpected fetch ' + url);
        },
    });
    assert.deepStrictEqual(await extract202({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), ['HTTP/3', 'WebTransport']);
    assert.strictEqual(fetchCalls[0].opts.method, 'POST');
    assert.match(fetchCalls[0].url, /^http:\/\/ai\.example\/api\/v1\/runs\?wait=/);
    assert.strictEqual(fetchCalls[0].opts.headers.Authorization, 'Bearer net-token');
    const sent = JSON.parse(fetchCalls[0].opts.body);
    assert.strictEqual(sent.workflow, 'network.term_discovery');
    assert.strictEqual(sent.input.revision, 'rev-1');
    assert.strictEqual(sent.data_policy, 'private', 'minimize eligible providers to private/no-retention offers');
    assert.strictEqual(sent.idempotency_key, termExtractionKey({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), 'one deterministic run key per revision');
    assert.notStrictEqual(termExtractionKey({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-2', title: 'T', text: 'Body' }), sent.idempotency_key, 'a revision gets its own run key');
    assert.match(termExtractionKey({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /^term-discovery:[a-f0-9]{48}$/);
    assert.strictEqual(termExtractionKey({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body', attempt: 2 }), sent.idempotency_key, 'retries share the revision content idempotency key');
    assert.deepStrictEqual(fetchCalls.slice(1).map((c) => [c.opts.method, c.url]), [['GET', 'http://ai.example/api/v1/runs/run_1'], ['GET', 'http://ai.example/api/v1/runs/run_1']]);
    assert.ok(fetchCalls.slice(1).every((c) => c.opts.headers.Authorization === 'Bearer net-token'));
    const failed = createAiExtractor({ aiUrl: 'http://ai.example', token: () => 't', fetchImpl: async () => ({ ok: true, status: 201, headers: { get: () => null }, json: async () => ({ run: { status: 'failed', output: {} } }) }) });
    await assert.rejects(() => failed({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /run failed/);

    // A timed-out queued/running run is cancelled instead of left consuming the budget, and an idempotent replay of
    // an old cancelled run retries that run rather than starting an untracked second live run.
    const timeoutCalls = [];
    const extractTimeout = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 'net-token', timeoutMs: 8, pollMs: 1,
        sleep: () => new Promise((resolve) => setTimeout(resolve, 4)),
        fetchImpl: async (url, opts) => {
            timeoutCalls.push({ url: String(url), opts });
            if (opts.method === 'POST') return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? '/api/v1/runs/run_queued' : null) }, json: async () => ({ run: { id: 'run_queued', status: 'queued' } }) };
            if (String(url) === 'http://ai.example/api/v1/runs/run_queued') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_queued', status: 'running' } }) };
            if (String(url) === 'http://ai.example/api/v1/runs/run_queued/cancel') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_queued', status: 'cancelled' } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    await assert.rejects(() => extractTimeout({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /did not finish in time/);
    const cancelCall = timeoutCalls.find((c) => c.url === 'http://ai.example/api/v1/runs/run_queued/cancel');
    assert.ok(cancelCall && cancelCall.opts.method === 'POST', 'timed-out run is cancelled');
    assert.strictEqual(cancelCall.opts.headers.Authorization, 'Bearer net-token');

    const retryCalls = [];
    const extractReplay = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 'net-token', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            retryCalls.push({ url: String(url), opts });
            if (opts.method === 'POST' && /\/retry\?/.test(String(url))) return { ok: true, status: 201, headers: { get: () => null }, json: async () => ({ run: { id: 'run_new', status: 'succeeded', output: { concepts: ['HTMX'] } } }) };
            if (opts.method === 'POST') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_old', status: 'cancelled', output: null } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    assert.deepStrictEqual(await extractReplay({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), ['HTMX']);
    assert.match(retryCalls[1].url, /^http:\/\/ai\.example\/api\/v1\/runs\/run_old\/retry\?wait=/);
    assert.strictEqual(JSON.parse(retryCalls[0].opts.body).idempotency_key, termExtractionKey({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }));
    assert.deepStrictEqual(JSON.parse(retryCalls[1].opts.body), { input: { site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' } }, 'recovery carries fresh publisher input');
    assert.strictEqual(retryCalls[1].opts.headers.Authorization, 'Bearer net-token');

    // A poll error still cancels the known run before surfacing the failure.
    const pollErrCalls = [];
    const extractPollError = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 'net-token', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            pollErrCalls.push({ url: String(url), opts });
            if (opts.method === 'POST' && /^http:\/\/ai\.example\/api\/v1\/runs\?wait=/.test(String(url))) {
                return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? '/api/v1/runs/run_err' : null) }, json: async () => ({ run: { id: 'run_err', status: 'queued' } }) };
            }
            if (String(url) === 'http://ai.example/api/v1/runs/run_err') throw new Error('poll socket dropped');
            if (String(url) === 'http://ai.example/api/v1/runs/run_err/cancel') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_err', status: 'cancelled' } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    await assert.rejects(() => extractPollError({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /poll socket dropped/);
    const errCancel = pollErrCalls.find((c) => c.url === 'http://ai.example/api/v1/runs/run_err/cancel');
    assert.ok(errCancel && errCancel.opts.method === 'POST', 'a known run is cancelled when polling errors');
    assert.strictEqual(errCancel.opts.headers.Authorization, 'Bearer net-token');

    // An accepted response with an ambiguous/empty body is reconciled through its Location on the same service.
    const ambiguousCalls = [];
    const extractAmbiguous = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            ambiguousCalls.push({ url: String(url), opts });
            if (opts.method === 'POST') return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? '/api/v1/runs/run_amb' : null) }, json: async () => null };
            if (String(url) === 'http://ai.example/api/v1/runs/run_amb') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_amb', status: 'succeeded', output: { concepts: ['HTTP/3'] } } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    assert.deepStrictEqual(await extractAmbiguous({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), ['HTTP/3']);
    assert.strictEqual(ambiguousCalls.filter((c) => c.opts.method === 'POST').length, 1, 'ambiguous accepted response polls its Location instead of resubmitting');

    // Polling an ambiguous accepted response still cancels the run identified by its Location.
    const ambiguousErrCalls = [];
    const extractAmbiguousErr = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            ambiguousErrCalls.push({ url: String(url), opts });
            if (opts.method === 'POST') return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? '/api/v1/runs/run_amb_err' : null) }, json: async () => ({}) };
            if (String(url) === 'http://ai.example/api/v1/runs/run_amb_err') throw new Error('poll failed');
            if (String(url) === 'http://ai.example/api/v1/runs/run_amb_err/cancel') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_amb_err', status: 'cancelled' } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    await assert.rejects(() => extractAmbiguousErr({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /poll failed/);
    assert.ok(ambiguousErrCalls.some((c) => c.url === 'http://ai.example/api/v1/runs/run_amb_err/cancel' && c.opts.method === 'POST'), 'ambiguous accepted run is cancelled on poll failure');

    // One cumulative submission budget per unchanged revision across repeated extract calls.
    let boundedSubmits = 0;
    let boundedSeq = 0;
    const extractBounded = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {}, timeoutMs: 5000,
        fetchImpl: async (url, opts) => {
            const u = String(url);
            if (opts.method === 'POST') {
                boundedSubmits++;
                boundedSeq++;
                return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? `/api/v1/runs/run_b${boundedSeq}` : null) }, json: async () => ({ run: { id: `run_b${boundedSeq}`, status: 'queued' } }) };
            }
            if (u.startsWith('http://ai.example/api/v1/runs/run_b')) return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: u.split('/').pop(), status: 'cancelled' } }) };
            throw new Error('unexpected fetch ' + u);
        },
    });
    let budgetRejections = 0;
    for (let i = 0; i < 5; i++) {
        try { await extractBounded({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }); }
        catch (err) { if (err && err.code === 'terms.discovery_exhausted') budgetRejections++; }
    }
    assert.strictEqual(boundedSubmits, 4, 'unchanged revision input submits at most four AI runs cumulatively');
    assert.ok(budgetRejections >= 1, 'the cumulative budget refuses further submissions');

    // Unicode-aware grounding uses NFKC normalization and Unicode letter boundaries.
    assert.strictEqual(containsPhrase('cafe\u0301 protocol', 'café'), true, 'decomposed and composed forms match');
    assert.strictEqual(containsPhrase('ÜberMensch', 'Über'), false, 'Unicode letters are word characters');
    assert.strictEqual(containsPhrase('Первый Протокол', 'Протокол'), true);
    assert.strictEqual(containsPhrase('МетаПротокол', 'Протокол'), false);

    // A run Location outside the configured AI service is never dialled; the known run's cancel stays on that service.
    const foreignCalls = [];
    const extractForeign = createAiExtractor({
        aiUrl: 'http://ai.example', token: () => 'net-token', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            foreignCalls.push({ url: String(url), opts });
            if (opts.method === 'POST' && /api\/v1\/runs\?wait=/.test(String(url))) {
                return { ok: true, status: 202, headers: { get: (h) => (h.toLowerCase() === 'location' ? 'https://evil.example/api/v1/runs/run_x' : null) }, json: async () => ({ run: { id: 'run_x', status: 'queued' } }) };
            }
            if (String(url) === 'http://ai.example/api/v1/runs/run_x/cancel') return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ run: { id: 'run_x', status: 'cancelled' } }) };
            throw new Error('unexpected fetch ' + url);
        },
    });
    await assert.rejects(() => extractForeign({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'rev-1', title: 'T', text: 'Body' }), /outside the configured AI service/);
    assert.ok(!foreignCalls.some((c) => /^https:\/\/evil\.example/.test(c.url)), 'foreign run locations are never dialled');
    assert.ok(foreignCalls.some((c) => c.url === 'http://ai.example/api/v1/runs/run_x/cancel' && c.opts.method === 'POST'), 'known run is cancelled on the configured AI service');

    // Ambiguous or oversized URLs are refused instead of colliding on a truncated publication key.
    for (const badUrl of [
        `https://openvibe.blog/${'a'.repeat(2050)}`,
        'https://openvibe.blog/post//double',
        'https://openvibe.blog/post%2fencoded',
        'https://openvibe.blog/post\\slash',
    ]) {
        await assert.rejects(() => discovery.discover({ service: 'blog', url: badUrl, revision: 'u1', title: 'Bad', text: 'WebTransport', ...PUB }),
            (e) => e.status === 400 && e.code === 'terms.invalid_url', badUrl.slice(0, 80));
    }

    // A new public revision withdraws the page's obsolete sightings before recording the new revision's concepts.
    nextConcepts = ['Withdrawable Protocol'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/withdraw', revision: 'w1', title: 'Withdraw', text: 'Withdrawable Protocol works', ...PUB });
    assert.deepStrictEqual(out.concepts, ['Withdrawable Protocol']);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'withdrawable protocol'").get()).count, 1);
    nextConcepts = ['Replacement Protocol'];
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/withdraw', revision: 'w2', title: 'Withdraw', text: 'Replacement Protocol works', ...PUB });
    assert.deepStrictEqual(out.concepts, ['Replacement Protocol']);
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'withdrawable protocol'").get(), undefined, 'old revision sighting is withdrawn');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discovery_pages WHERE publication_key = ? AND name_key = 'withdrawable protocol'").get(locatePage('https://openvibe.blog/post/withdraw', sites).key), undefined);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'replacement protocol'").get()).count, 1);

    // Unpublish/delete: an automatic request no longer seen on two public pages leaves the public list; a late call
    // for the withdrawn revision is stale; a newer public revision publishes the page again; someone else's ask stays.
    const gonePage = (path, rev, extra) => discovery.discover({ service: 'blog', url: `https://openvibe.blog/post/${path}`, revision: rev, title: 'Gone', text: 'Ephemeral Protocol and Asked Protocol', ...PUB, ...extra });
    nextConcepts = ['Ephemeral Protocol', 'Asked Protocol'];
    await terms.request('Asked Protocol', 'https://openvibe.blog/post/gone-a');
    await gonePage('gone-a', 'g1');
    out = await gonePage('gone-b', 'g1');
    assert.deepStrictEqual(out.promoted.sort(), ['Asked Protocol', 'Ephemeral Protocol']);
    const openNames = async () => (await terms.open()).filter((r) => /Protocol$/.test(r.name) && /Ephemeral|Asked/.test(r.name)).map((r) => [r.name, Number(r.count)]).sort();
    assert.deepStrictEqual(await openNames(), [['Asked Protocol', 2], ['Ephemeral Protocol', 1]]);
    const beforeGone = calls.length;
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-b', revision: 'g2', published: false });
    assert.deepStrictEqual([out.withdrawn, out.retracted.sort()], [true, ['Asked Protocol', 'Ephemeral Protocol']]);
    assert.deepStrictEqual(await openNames(), [['Asked Protocol', 1]], 'the automatic request is taken back; a person\'s own ask stays');
    let gone = await db.prepare("SELECT count, status FROM term_discoveries WHERE name_key = 'ephemeral protocol'").get();
    assert.deepStrictEqual([gone.count, gone.status], [1, 'pending']);
    await assert.rejects(() => gonePage('gone-b', 'g1'), (e) => e.status === 409 && e.code === 'terms.stale_revision', 'late publish after unpublish');
    await assert.rejects(() => gonePage('gone-b', 'g2'), (e) => e.status === 409 && e.code === 'terms.stale_revision', 'the withdrawn revision cannot publish');
    await assert.rejects(() => discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-b', revision: 'g1', deleted: true }),
        (e) => e.status === 409 && e.code === 'terms.stale_revision', 'an older withdrawal than the head is stale');
    assert.strictEqual(calls.length, beforeGone, 'withdrawn revisions dispatch no AI');
    out = await gonePage('gone-b', 'g3');
    assert.deepStrictEqual(out.promoted.sort(), ['Asked Protocol', 'Ephemeral Protocol'], 'a newer public revision publishes again');
    assert.deepStrictEqual(await openNames(), [['Asked Protocol', 2], ['Ephemeral Protocol', 1]]);
    // A new revision that drops the concept takes the automatic ask back too.
    nextConcepts = [];
    await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-b', revision: 'g4', title: 'Gone', text: 'Nothing left', ...PUB });
    assert.deepStrictEqual(await openNames(), [['Asked Protocol', 1]]);
    // Deleted without a revision: the last sighting goes and so does the pending concept.
    out = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-a', deleted: true });
    assert.deepStrictEqual([out.withdrawn, out.revision], [true, 'g1']);
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'ephemeral protocol'").get(), undefined);
    assert.strictEqual(await db.prepare('SELECT 1 AS x FROM term_discovery_pages WHERE publication_key = ?').get(locatePage('https://openvibe.blog/post/gone-a', sites).key), undefined);
    // A page withdrawn while its extraction is in flight records nothing.
    let releaseGone, goneEnteredResolve;
    const goneGate = new Promise((r) => { releaseGone = r; });
    const goneEntered = new Promise((r) => { goneEnteredResolve = r; });
    const goneDiscovery = createDiscovery({ db, terms, sites, now: () => clock, log: { warn() {} }, extract: async () => { goneEnteredResolve(); await goneGate; return ['Inflight Protocol']; } });
    const inflight = goneDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-c', revision: 'c1', title: 'Gone', text: 'Inflight Protocol', ...PUB });
    await goneEntered;
    await goneDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/gone-c', revision: 'c1', visibility: 'unlisted' });
    releaseGone();
    await assert.rejects(() => inflight, (e) => e.status === 409 && e.code === 'terms.stale_revision', 'withdrawn mid-extraction');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'inflight protocol'").get(), undefined, 'withdrawn page records no sighting');

    // An expired attempt finishing after its replacement can neither promote nor overwrite the replacement receipt.
    let fenceNow = Date.parse('2026-12-20T13:00:00Z');
    let fenceCalls = 0;
    let releaseFence, enteredFenceResolve;
    const fenceGate = new Promise((r) => { releaseFence = r; });
    const fenceEntered = new Promise((r) => { enteredFenceResolve = r; });
    const fenceDiscovery = createDiscovery({ db, terms, sites, now: () => fenceNow, log: { warn() {} }, extract: async (input) => {
        if (input.url === 'https://openvibe.blog/post/fenced') {
            fenceCalls++;
            if (fenceCalls === 1) { enteredFenceResolve(); await fenceGate; return ['Expired Attempt Concept']; }
            return ['Replacement Attempt Concept'];
        }
        return [];
    } });
    const fencedInput = { service: 'blog', url: 'https://openvibe.blog/post/fenced', revision: 'f1', title: 'Fenced', text: 'Expired Attempt Concept and Replacement Attempt Concept', ...PUB };
    const oldAttempt = fenceDiscovery.discover(fencedInput);
    await fenceEntered;
    fenceNow += 6 * 60 * 1000;
    const replacement = await fenceDiscovery.discover(fencedInput);
    assert.deepStrictEqual(replacement.concepts, ['Replacement Attempt Concept']);
    releaseFence();
    await assert.rejects(() => oldAttempt, (e) => e.status === 409 && e.code === 'terms.stale_attempt');
    const fencedPub = await db.prepare("SELECT status, attempts, result_json FROM term_discovery_publications WHERE publication_key = ? AND revision = 'f1'")
        .get(locatePage('https://openvibe.blog/post/fenced', sites).key);
    assert.strictEqual(fencedPub.status, 'done');
    assert.strictEqual(Number(fencedPub.attempts), 2);
    assert.deepStrictEqual(JSON.parse(fencedPub.result_json).concepts, ['Replacement Attempt Concept']);
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'expired attempt concept'").get(), undefined, 'expired attempt records no sighting');
    assert.ok(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'replacement attempt concept'").get());

    // Identity checks fail closed: a broken people lookup records no candidate and marks the attempt failed.
    const failDb = {
        tx: (...args) => db.tx(...args),
        prepare: (sql) => /FROM users/i.test(sql)
            ? { get: async () => { throw new Error('identity store unavailable'); }, all: async () => { throw new Error('identity store unavailable'); }, run: async () => { throw new Error('identity store unavailable'); } }
            : db.prepare(sql),
    };
    const failDiscovery = createDiscovery({ db: failDb, terms, sites, now: () => clock, log: { warn() {} }, extract: async () => ['Eligible Concept'] });
    await assert.rejects(() => failDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/identity-fail', revision: 'id1', title: 'Identity', text: 'Eligible Concept', ...PUB }),
        (e) => e.status === 503 && e.code === 'terms.discovery_unavailable');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'eligible concept'").get(), undefined, 'failed identity lookup records nothing');
    assert.strictEqual((await db.prepare("SELECT status FROM term_discovery_publications WHERE publication_key = ? AND revision = 'id1'").get(locatePage('https://openvibe.blog/post/identity-fail', sites).key)).status, 'failed');

    // Promotion and its done receipt commit atomically; a failed receipt write rolls back the sighting and retries once.
    let receiptFails = 1;
    const receiptDb = {
        tx: (...args) => db.tx(...args),
        prepare: (sql) => {
            const real = db.prepare(sql);
            if (receiptFails > 0 && /UPDATE term_discovery_publications SET status = 'done'/.test(sql)) {
                return {
                    get: async (...args) => { if (receiptFails > 0) { receiptFails--; throw new Error('receipt write interrupted'); } return real.get(...args); },
                    all: (...args) => real.all(...args),
                    run: (...args) => real.run(...args),
                };
            }
            return real;
        },
    };
    const receiptDiscovery = createDiscovery({ db: receiptDb, terms, sites, now: () => clock, log: { warn() {} }, extract: async () => ['Atomic Receipt Protocol'] });
    const receiptInput = { service: 'blog', url: 'https://openvibe.blog/post/atomic', revision: 'a1', title: 'Atomic', text: 'Atomic Receipt Protocol', ...PUB };
    await assert.rejects(() => receiptDiscovery.discover(receiptInput), (e) => e.status === 503 && e.code === 'terms.discovery_unavailable');
    assert.strictEqual(await db.prepare("SELECT 1 AS x FROM term_discoveries WHERE name_key = 'atomic receipt protocol'").get(), undefined, 'promotion rolls back with its failed receipt');
    out = await receiptDiscovery.discover(receiptInput);
    assert.deepStrictEqual(out.concepts, ['Atomic Receipt Protocol']);
    assert.strictEqual((await db.prepare("SELECT count FROM term_discoveries WHERE name_key = 'atomic receipt protocol'").get()).count, 1, 'retry records the sighting once');

    // Review P2: two spellings compareRevisions calls equal are one revision. A respelled retry ('07' after '7') is
    // answered from the ledger: no AI dispatch, the page keeps its sightings and the automatic request stays public.
    assert.deepStrictEqual(['07', 'v01.002', '0', '000', 7, 'rev-1'].map(normalizeRevision), ['7', 'v1.2', '0', '0', '7', 'rev-1']);
    nextConcepts = ['Respelled Protocol'];
    const respellA = { service: 'blog', url: 'https://openvibe.blog/post/respell-a', title: 'Respell', text: 'Respelled Protocol here.', ...PUB };
    await discovery.discover({ ...respellA, revision: '7' });
    const respellB = await discovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/respell-b', revision: '3', title: 'Respell', text: 'Respelled Protocol there.', ...PUB });
    assert.deepStrictEqual(respellB.promoted, ['Respelled Protocol']);
    const beforeRespell = calls.length;
    nextConcepts = [];
    for (const spelling of ['07', '007', 7]) {
        const respelled = await discovery.discover({ ...respellA, revision: spelling });
        assert.strictEqual(respelled.duplicate, true, `revision ${JSON.stringify(spelling)} is the accepted revision 7`);
        assert.deepStrictEqual([respelled.revision, respelled.concepts], ['7', ['Respelled Protocol']]);
    }
    assert.strictEqual(calls.length, beforeRespell, 'a respelled revision dispatches no AI');
    assert.strictEqual((await db.prepare("SELECT count, status FROM term_discoveries WHERE name_key = 'respelled protocol'").get()).count, 2, 'both sightings kept');
    assert.ok((await terms.open(500)).some((r) => r.name === 'Respelled Protocol'), 'the automatic request is not taken back');
    assert.strictEqual((await db.prepare('SELECT revision FROM term_discovery_heads WHERE publication_key = ?').get(locatePage(respellA.url, sites).key)).revision, '7');

    // Review P3: the direct request reads the same safety form as discovery. Full-width (and ASCII) emails and IPs
    // never reach the public GET /requests list, by the store or over HTTP; a legacy private-looking row is not shown.
    for (const bad of ['Alice\uff20example\uff0ecom', '192\uff0e168\uff0e0\uff0e1', '192.168.0.1', 'Mail bob\u200b@\u200bexample.org', 'Ping 10\u30020\u30020\u30021', 'Visit Example\uff0ecom Today']) {
        assert.strictEqual((await terms.request(bad, 'https://openvibe.blog/x')).ok, false, `refused: ${bad}`);
    }
    assert.strictEqual((await terms.request('\uff37ide Request Protocol')).requested, 'Wide Request Protocol', 'stored in its normalised form');
    await db.prepare('INSERT INTO term_requests (name_key, name) VALUES (?, ?)').run('10.1.2.3', '10.1.2.3');
    const reqApp = express();
    reqApp.use('/api/v1/terms', T.router({ terms, requireAuth }));
    const reqServer = reqApp.listen(0, '127.0.0.1');
    await new Promise((resolve) => reqServer.once('listening', resolve));
    const reqBase = `http://127.0.0.1:${reqServer.address().port}/api/v1/terms`;
    try {
        const asked = await fetch(`${reqBase}/request`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer user' }, body: JSON.stringify({ name: 'Alice\uff20example\uff0ecom' }) });
        assert.strictEqual(asked.status, 400, 'a full-width email is refused over HTTP');
        const listed = (await (await fetch(`${reqBase}/requests?limit=500`)).json()).requests.map((r) => r.name);
        assert.ok(listed.includes('Wide Request Protocol'));
        assert.ok(!listed.some((n) => isPrivateIdentifier(n) || /\uff20|\uff0e|@/.test(n)), `no private identifier listed: ${listed.join(', ')}`);
    } finally { await new Promise((resolve) => reqServer.close(resolve)); }
    await db.prepare("DELETE FROM term_requests WHERE name_key IN ('10.1.2.3', 'wide request protocol')").run();

    // Review P4: the default extractor is fenced by the discovery ledger at every AI step.
    const aiCalls = [];
    let aiHook = null, preExtract = null;
    const json = (status, payload, location) => ({ ok: status < 400, status, headers: { get: (h) => (location && h.toLowerCase() === 'location' ? location : null) }, json: async () => payload });
    const aiExtract = createAiExtractor({ aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => { aiCalls.push({ url: String(url), method: opts.method, body: opts.body }); return aiHook(String(url), opts); } });
    const aiDiscovery = createDiscovery({ db, terms, sites, now: () => clock, log: { warn() {} },
        extract: async (input, ctx) => { if (preExtract) { const p = preExtract; preExtract = null; await p(); } return aiExtract(input, ctx); } });
    const fencePage = (path) => ({ service: 'blog', url: `https://openvibe.blog/post/${path}`, revision: 'f1', title: 'Fence', text: 'Fenced Protocol', ...PUB });
    const bumpAttempt = (path) => db.prepare("UPDATE term_discovery_publications SET attempts = attempts + 1 WHERE publication_key = ? AND revision = 'f1'").run(locatePage(`https://openvibe.blog/post/${path}`, sites).key);
    const getsOf = (id) => aiCalls.filter((c) => c.method === 'GET' && c.url.includes(`/runs/${id}`));
    const cancelsOf = (id) => aiCalls.filter((c) => c.method === 'POST' && c.url.endsWith(`/runs/${id}/cancel`));
    // A page withdrawn between the dispatch check and the AI submit spends nothing: the submit is reserved under the head lock.
    preExtract = () => aiDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/fence-dispatch', deleted: true });
    aiHook = (url) => (url.includes('/cancel') ? json(200, {}) : json(201, { run: { id: 'run_d', status: 'succeeded', output: { concepts: ['Fenced Protocol'] } } }));
    await assert.rejects(() => aiDiscovery.discover(fencePage('fence-dispatch')), (e) => e.status === 409 && e.code === 'terms.stale_revision');
    assert.strictEqual(aiCalls.length, 0, 'no AI run is submitted for a withdrawn page');
    // A page withdrawn while its run is queued: no further poll, and the run is cancelled.
    aiHook = async (url, opts) => {
        if (opts.method === 'POST' && url.includes('/api/v1/runs?')) {
            await aiDiscovery.discover({ service: 'blog', url: 'https://openvibe.blog/post/fence-poll', deleted: true });
            return json(202, { run: { id: 'run_sup', status: 'queued' } }, '/api/v1/runs/run_sup');
        }
        if (url.endsWith('/cancel')) return json(200, { run: { id: 'run_sup', status: 'cancelled' } });
        return json(200, { run: { id: 'run_sup', status: 'succeeded', output: { concepts: ['Fenced Protocol'] } } });
    };
    await assert.rejects(() => aiDiscovery.discover(fencePage('fence-poll')), (e) => e.status === 409 && e.code === 'terms.stale_revision');
    assert.deepStrictEqual([getsOf('run_sup').length, cancelsOf('run_sup').length], [0, 1], 'a superseded attempt stops polling and cancels its run');
    // An attempt a newer one took over stops polling and leaves the shared keyed run for that attempt.
    aiHook = async (url, opts) => {
        if (opts.method === 'POST' && url.includes('/api/v1/runs?')) { await bumpAttempt('fence-owner'); return json(202, { run: { id: 'run_own', status: 'queued' } }, '/api/v1/runs/run_own'); }
        if (url.endsWith('/cancel')) return json(200, {});
        return json(200, { run: { id: 'run_own', status: 'succeeded', output: { concepts: ['Fenced Protocol'] } } });
    };
    await assert.rejects(() => aiDiscovery.discover(fencePage('fence-owner')), (e) => e.status === 409 && e.code === 'terms.stale_attempt');
    assert.deepStrictEqual([getsOf('run_own').length, cancelsOf('run_own').length], [0, 0], 'a fenced attempt neither polls nor cancels the shared run');
    // A poll failure after the takeover does not cancel the shared run either: cancel re-checks the attempt.
    aiHook = async (url, opts) => {
        if (opts.method === 'POST' && url.includes('/api/v1/runs?')) return json(202, { run: { id: 'run_own2', status: 'queued' } }, '/api/v1/runs/run_own2');
        if (url.endsWith('/cancel')) return json(200, {});
        await bumpAttempt('fence-cancel');
        throw new Error('poll socket dropped');
    };
    await assert.rejects(() => aiDiscovery.discover(fencePage('fence-cancel')), (e) => e.status === 503);
    assert.deepStrictEqual([getsOf('run_own2').length, cancelsOf('run_own2').length], [1, 0], 'cancel skips a run the newer attempt now waits on');

    // No recovery run is submitted after the deadline.
    let fakeNow = 1_000_000;
    const lateCalls = [];
    const extractLate = createAiExtractor({ aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {}, clock: () => fakeNow,
        fetchImpl: async (url, opts) => {
            lateCalls.push({ url: String(url), method: opts.method });
            if (String(url).includes('/retry')) return json(201, { run: { id: 'run_r', status: 'succeeded', output: { concepts: ['HTMX'] } } });
            fakeNow += 60_000;
            return json(200, { run: { id: 'run_late', status: 'failed' } });
        } });
    await assert.rejects(() => extractLate({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'late-1', title: 'T', text: 'Body' }), /did not finish in time/);
    assert.ok(!lateCalls.some((c) => c.url.includes('/retry')), 'no retry after the deadline');

    // An ambiguous keyed submit is replayed without spending budget (AI answers the same run), so an exhausted budget
    // never orphans an accepted run.
    let reserved = 0;
    const ambCalls = [];
    const extractAmb = createAiExtractor({ aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {},
        fetchImpl: async (url, opts) => {
            ambCalls.push({ url: String(url), method: opts.method, body: opts.body });
            if (opts.method === 'POST' && ambCalls.length === 1) throw new Error('socket hang up');
            if (opts.method === 'POST') return json(202, { run: { id: 'run_amb2', status: 'queued' } }, '/api/v1/runs/run_amb2');
            return json(200, { run: { id: 'run_amb2', status: 'succeeded', output: { concepts: ['HTMX'] } } });
        } });
    const oneUnit = { reserve: async () => { if (reserved >= 1) throw Object.assign(new Error('exhausted'), { status: 409, code: 'terms.discovery_exhausted' }); reserved++; } };
    assert.deepStrictEqual(await extractAmb({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'amb-1', title: 'T', text: 'Body' }, oneUnit), ['HTMX']);
    assert.strictEqual(reserved, 1, 'one reservation for one keyed run');
    const ambPosts = ambCalls.filter((c) => c.method === 'POST');
    assert.strictEqual(ambPosts.length, 2);
    assert.strictEqual(JSON.parse(ambPosts[0].body).idempotency_key, JSON.parse(ambPosts[1].body).idempotency_key, 'the replay is the same keyed request');
    // Past the deadline the replay only reconciles (no wait) and the accepted run is cancelled, never left behind.
    fakeNow = 2_000_000;
    const lateAmbCalls = [];
    const extractLateAmb = createAiExtractor({ aiUrl: 'http://ai.example', token: () => 't', pollMs: 1, sleep: async () => {}, clock: () => fakeNow,
        fetchImpl: async (url, opts) => {
            lateAmbCalls.push({ url: String(url), method: opts.method });
            if (String(url).endsWith('/cancel')) return json(200, { run: { id: 'run_late2', status: 'cancelled' } });
            if (opts.method === 'POST' && lateAmbCalls.length === 1) { fakeNow += 60_000; throw new Error('socket hang up'); }
            if (opts.method === 'POST') return json(202, { run: { id: 'run_late2', status: 'queued' } }, '/api/v1/runs/run_late2');
            return json(200, { run: { id: 'run_late2', status: 'succeeded', output: { concepts: ['HTMX'] } } });
        } });
    await assert.rejects(() => extractLateAmb({ site: 'blog', url: 'https://openvibe.blog/x', revision: 'amb-2', title: 'T', text: 'Body' }, { reserve: async () => {} }), /did not finish in time/);
    assert.match(lateAmbCalls[1].url, /\/api\/v1\/runs\?wait=0$/, 'the late replay only reconciles');
    assert.ok(lateAmbCalls.some((c) => c.method === 'POST' && c.url.endsWith('/runs/run_late2/cancel')), 'the reconciled run is cancelled');

    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'server', 'index.js'), 'utf8');
    assert.match(src, /require\('\.\/terms\/discovery'\)\.createDiscovery/);
    assert.match(src, /termDiscovery\.reviewIfDue\(\)/);
    console.log('terms discovery: verified publisher/public/revision gate, source-grounded non-person/non-private/non-OpenVibe concepts, canonical revision binding, atomic promotion, 202 polling with timeout cancel, revision-bound idempotent run keys, restart-safe weekly review, resolved-term exclusion, service/staff routes');
})().catch((e) => { console.error(e.stack || e); process.exitCode = 1; });
