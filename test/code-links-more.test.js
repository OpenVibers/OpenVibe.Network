'use strict';
// More places for Linked Services by a code (server/identity/code-links.js): Lemmy, PeerTube, Hugging Face, Nostr
// and rel="me", against fakes of each place: nothing here reaches the network. Covers:
//   · BIP-340 verification against the standard's own test vectors, and a Nostr event's id and signature;
//   · Lemmy, PeerTube and Hugging Face each read their documented answer and keep the permanent id;
//   · Nostr: NIP-05 gives the key (kept), its signed profile event carries the code; a forged or other key's event
//     does not count; the newest wins; the relays named in nostr.json are asked; a redirect is not followed;
//   · rel="me": a Mastodon field or an own site's home page linking the person's own profile links it, a link to
//     someone else's profile or without rel="me" does not, and a pending code is still needed;
//   · the recheck of a Nostr name whose key changed;
//   · the WebSocket client against a relay on loopback TLS: the talk, a non-WebSocket answer, an oversized one.
//   node --import ./test/helpers/pg-preload.mjs test/code-links-more.test.js
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const express = require('express');
const { getDb } = require('../server/db/database');
const codeLinks = require('../server/identity/code-links');
const nostr = require('../server/identity/nostr');
const schnorr = require('../server/identity/schnorr');
const egress = require('../server/connect/egress');
const { startApp } = require('./helpers/connect-app');

// https://github.com/bitcoin/bips/blob/master/bip-0340/test-vectors.csv (read 2027-01-01): public key, message,
// signature, expected; the row number of the file at the end.
const VECTORS = [
        ['F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9', '0000000000000000000000000000000000000000000000000000000000000000', 'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0', true], // 0
        ['DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', '6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A', true], // 1
        ['25D1DFF95105F5253C4022F628A996AD3A0D95FBF21D468A1B33F8C160D8F517', 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF', '7EB0509757E246F19449885651611CB965ECC1A187DD51B64FDA1EDC9637D5EC97582B9CB13DB3933705B32BA982AF5AF25FD78881EBB32771FC5922EFC66EA3', true], // 3
        ['D69C3509BB99E412E68B0FE8544E72837DFA30746D8BE2AA65975F29D22DC7B9', '4DF3C3F68FCC83B27E9D42C90431A72499F17875C81A599B566C9889B9696703', '00000000000000000000003B78CE563F89A0ED9414F5AA28AD0D96D6795F9C6376AFB1548AF603B3EB45C9F8207DEE1060CB71C04E80F593060B07D28308D7F4', true], // 4
        ['EEFDEA4CDB677750A420FEE807EACF21EB9898AE79B9768766E4FAA04A2D4A34', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', '6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B', false], // 5
        ['DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', 'FFF97BD5755EEEA420453A14355235D382F6472F8568A18B2F057A14602975563CC27944640AC607CD107AE10923D9EF7A73C643E166BE5EBEAFA34B1AC553E2', false], // 6
        ['DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', '0000000000000000000000000000000000000000000000000000000000000000123DDA8328AF9C23A94C1FEECFD123BA4FB73476F0D594DCB65C6425BD186051', false], // 9
        ['DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F69E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B', false], // 12
        ['DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', '6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E177769FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141', false], // 13
        ['FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC30', '243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89', '6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B', false], // 14
        ['778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117', '', '71535DB165ECD9FBBC046E5FFAEA61186BB6AD436732FCCC25291A55895464CF6069CE26BF03466228F19A3A62DB8A649F2D560FAC652827D1AF0574E427AB63', true], // 15
        ['778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117', '0102030405060708090A0B0C0D0E0F1011', '5130F39A4059B43BC7CAC09A19ECE52B5D8699D1A71E3C52DA9AFDB6B50AC370C4A482B77BF960F8681540E25B6771ECE1E5A37FD80E5A51897C5566A97EA5A5', true], // 17
];

// A test-only BIP-340 signer on the module's own curve: a key, and a signed Nostr profile event.
const { G, N, mul, bytes32, big } = schnorr._curve;
function keyOf(seed) {
    let sk = big(crypto.createHash('sha256').update(seed).digest()) % N;
    const pt = mul(G, sk);
    if (pt[1] & 1n) sk = N - sk;
    return { sk, pub: bytes32(pt[0]).toString('hex') };
}
function sign(k, msg) {
    let r = big(crypto.randomBytes(32)) % N || 1n;
    const R = mul(G, r);
    if (R[1] & 1n) r = N - r;
    const e = big(schnorr.taggedHash('BIP0340/challenge', bytes32(R[0]), Buffer.from(k.pub, 'hex'), msg)) % N;
    return Buffer.concat([bytes32(R[0]), bytes32((r + e * k.sk) % N)]).toString('hex');
}
function profileEvent(k, meta, created_at = 1767000000, signer = k) {
    const ev = { pubkey: k.pub, created_at, kind: 0, tags: [], content: JSON.stringify(meta) };
    ev.id = crypto.createHash('sha256').update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest('hex');
    ev.sig = sign(signer, Buffer.from(ev.id, 'hex'));
    return ev;
}

(async () => {
    // ── BIP-340: the standard's vectors, then a Nostr event ──
    for (const [pk, msg, sig, want] of VECTORS) assert.equal(schnorr.verify(pk, msg, sig), want, `${pk.slice(0, 8)} ${sig.slice(0, 8)}`);
    assert.equal(schnorr.verify('zz', '', '00'), false, 'garbage is false, never a throw');
    const alicesKey = keyOf('alice'), bobsKey = keyOf('bob');
    const ev = profileEvent(alicesKey, { about: 'hi' });
    assert.equal(nostr.signedBy(ev, alicesKey.pub), true);
    assert.equal(nostr.signedBy({ ...ev, content: JSON.stringify({ about: 'changed' }) }, alicesKey.pub), false, 'a changed event is not its id');
    assert.equal(nostr.signedBy(profileEvent(alicesKey, { about: 'x' }, 1767000000, bobsKey), alicesKey.pub), false, "signed by another key");
    assert.equal(nostr.signedBy(ev, bobsKey.pub), false, "someone else's event");

    const db = getDb();
    const mk = async (name) => (await db.prepare('INSERT INTO users (username, email, password_hash, is_anon) VALUES (?, ?, ?, 0) RETURNING id')
        .get(name, `${name}@example.test`, 'fixture')).id;
    const alice = await mk('more_alice'), bob = await mk('more_bob');
    const subject = await require('../server/identity/subjects').ensureUserSubject(db, await db.prepare('SELECT * FROM users WHERE id = ?').get(alice));

    // ── The fakes: every place by host, path and query; the relays by the relay asked ──
    let now = Date.parse('2027-01-01T12:00:00Z');
    const answers = new Map(), calls = [], relayCalls = [];
    const keyFor = (host, p, query = {}) => `${host}${p}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`;
    const fakeGet = async (host, p, query = {}, opts = {}) => {
        calls.push({ host, path: p, query, opts });
        const a = answers.get(keyFor(host, p, query));
        if (a instanceof Error) throw a;
        if (a === undefined) return null;
        return typeof a === 'function' ? a() : (opts.text ? String(a) : JSON.parse(JSON.stringify(a)));
    };
    const relayEvents = new Map();   // relay host → events it sends
    const fakeAsk = async (relay, pubkey) => {
        relayCalls.push(relay.host);
        const evs = relayEvents.get(relay.host);
        if (evs instanceof Error) throw evs;
        return (evs || []).filter((e) => e.pubkey === pubkey);
    };
    const relay = (relays, pubkey) => nostr.profileOf(relays, pubkey, { relay: fakeAsk });

    const app = express();
    app.locals.db = db;
    app.locals.config = { baseUrl: 'https://openvibe.network' };
    const requireAuth = async (req, res, next) => { req.user = await db.prepare('SELECT id, is_anon FROM users WHERE id = ?').get(Number(req.headers['x-user'])); return next(); };
    app.use('/api/v1/me/code-links', codeLinks.router({ requireAuth, get: fakeGet, relay, now: () => now }));
    const server = http.createServer(app).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const me = async (user, method, p, body) => {
        const res = await fetch(`${base}/api/v1/me/code-links${p}`, { method, headers: { 'content-type': 'application/json', 'x-user': String(user) }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    const codeFor = async (user, place, profile) => {
        const r = await me(user, 'POST', `/${place}/code`, { profile });
        assert.equal(r.status, 200, `${place} ${profile}: ${JSON.stringify(r.body)}`);
        return r.body.code;
    };
    const rowOf = (user, place) => db.prepare('SELECT service_user_id, service_username, profile_url FROM linked_accounts WHERE user_id = ? AND service = ?').get(user, `code:${place}`);
    const link = async (user, place, profile, put) => {
        put(await codeFor(user, place, profile));
        const out = await me(user, 'POST', `/${place}/check`, { profile });
        assert.equal(out.status, 200, `${place}: ${JSON.stringify(out.body)}`);
        return rowOf(user, place);
    };
    const check = async (user, place, profile) => (await me(user, 'POST', `/${place}/check`, { profile })).body.reason;

    try {
        // ── The list has the new places ──
        assert.deepEqual((await me(alice, 'GET', '')).body.places.slice(-4).map((p) => p.id), ['lemmy', 'peertube', 'huggingface', 'nostr']);

        // ── Lemmy: /api/v3/user, the server's own id with the server ──
        assert.deepEqual(await link(alice, 'lemmy', '@alice@lemmy.example', (c) => answers.set('lemmy.example/api/v3/user?username=alice',
            { person_view: { person: { id: 31, name: 'alice', bio: `about me ${c}`, local: true, deleted: false, banned: false } } })),
        { service_user_id: 'lemmy.example:31', service_username: 'alice', profile_url: 'https://lemmy.example/u/alice' });
        await codeFor(bob, 'lemmy', 'https://lemmy.example/u/gone');
        answers.set('lemmy.example/api/v3/user?username=gone', { person_view: { person: { id: 32, name: 'gone', bio: '', deleted: true } } });
        assert.equal(await check(bob, 'lemmy', 'https://lemmy.example/u/gone'), 'not_found', 'a deleted Lemmy account is not there');
        assert.equal((await me(bob, 'POST', '/lemmy/code', { profile: 'alice' })).body.reason, 'bad_profile', 'Lemmy needs the server');

        // ── PeerTube: /api/v1/accounts/{name}, only an account resident on the server asked ──
        assert.deepEqual(await link(alice, 'peertube', 'alice@tube.example', (c) => answers.set('tube.example/api/v1/accounts/alice', { id: 5, name: 'alice', host: 'tube.example', description: c })),
            { service_user_id: 'tube.example:5', service_username: 'alice', profile_url: 'https://tube.example/a/alice' });
        const c2 = await codeFor(bob, 'peertube', 'https://tube.example/a/bob');
        answers.set('tube.example/api/v1/accounts/bob', { id: 6, name: 'bob', host: 'elsewhere.example', description: c2 });
        assert.equal(await check(bob, 'peertube', 'https://tube.example/a/bob'), 'not_found', 'an account of another server, as this one knows it, is not its profile');

        // ── Hugging Face: /api/users/{username}/overview, the _id kept ──
        assert.deepEqual(await link(alice, 'huggingface', 'https://huggingface.co/Alice-ML', (c) => answers.set('huggingface.co/api/users/Alice-ML/overview',
            { _id: '5dd96eb166059660ed1ee413', user: 'Alice-ML', type: 'user', details: `models ${c}` })),
        { service_user_id: '5dd96eb166059660ed1ee413', service_username: 'Alice-ML', profile_url: 'https://huggingface.co/Alice-ML' });
        assert.equal((await me(bob, 'POST', '/huggingface/code', { profile: 'https://github.com/bob' })).body.reason, 'bad_profile');

        now += 61_000;   // past the per-person limit of six checks a minute
        // ── Nostr: NIP-05 gives the key; the key's own signed profile event carries the code ──
        const nip05 = (name, key, relays) => answers.set(`alice.example/.well-known/nostr.json?name=${name}`, { names: { [name]: key }, ...(relays ? { relays: { [key]: relays } } : {}) });
        {
            const code = await codeFor(alice, 'nostr', 'Alice@Alice.Example');
            nip05('alice', alicesKey.pub, ['wss://relay.alice.example', 'ws://plain.example', 'wss://10.0.0.1', 'https://x.example']);
            // A relay sends an event in Alice's name with the code that she did not sign: it does not count.
            relayEvents.set('relay.alice.example', [{ ...profileEvent(alicesKey, { about: 'old' }), content: JSON.stringify({ about: code }) }]);
            assert.equal(await check(alice, 'nostr', 'alice@alice.example'), 'code_missing', 'a forged event does not count');
            assert.deepEqual(relayCalls, ['relay.alice.example'], 'only the wss relay nostr.json names is asked');
            const nip = calls.find((c) => c.path === '/.well-known/nostr.json');
            assert.equal(nip.opts.redirects, 0, 'NIP-05: redirects are not followed');
            // Her own signed events: the newest (with the code) wins over an older one.
            relayEvents.set('relay.alice.example', [profileEvent(alicesKey, { about: 'old' }, 1767000000), profileEvent(alicesKey, { about: `me ${code}` }, 1767000500)]);
            const r = await me(alice, 'POST', '/nostr/check', { profile: 'alice@alice.example' });
            assert.equal(r.status, 200, JSON.stringify(r.body));
            assert.deepEqual(await rowOf(alice, 'nostr'), { service_user_id: alicesKey.pub, service_username: 'alice@alice.example', profile_url: 'https://alice.example/.well-known/nostr.json?name=alice' }, 'the public key is kept');
        }
        {
            // No relays named: the default ones are asked; "_@domain" is shown as the domain.
            relayCalls.length = 0;
            const code = await codeFor(bob, 'nostr', 'alice.example');
            answers.set('alice.example/.well-known/nostr.json?name=_', { names: { _: bobsKey.pub } });
            relayEvents.set('nos.lol', [profileEvent(bobsKey, { about: '', website: `https://bob.example/${code}` })]);
            relayEvents.set('relay.damus.io', new Error('ECONNRESET'));
            const r = await me(bob, 'POST', '/nostr/check', { profile: 'alice.example' });
            assert.equal(r.status, 200, JSON.stringify(r.body));
            assert.deepEqual(relayCalls.sort(), ['nos.lol', 'relay.damus.io', 'relay.primal.net']);
            assert.equal((await rowOf(bob, 'nostr')).service_username, 'alice.example');
            await me(bob, 'DELETE', '/nostr');
        }
        {
            // Not a key, or every relay down.
            await codeFor(bob, 'nostr', 'bob@alice.example');
            answers.set('alice.example/.well-known/nostr.json?name=bob', { names: { bob: 'npub1notahexkey' } });
            assert.equal(await check(bob, 'nostr', 'bob@alice.example'), 'not_found');
            nip05('bob', bobsKey.pub, ['wss://down.example']);
            relayEvents.set('down.example', new Error('ETIMEDOUT'));
            assert.equal(await check(bob, 'nostr', 'bob@alice.example'), 'unreachable');
            for (const bad of ['npub1abc', 'bob@@x.example', 'bob@localhost']) assert.equal((await me(bob, 'POST', '/nostr/code', { profile: bad })).body.reason, 'bad_profile', bad);
        }

        now += 61_000;
        // ── rel="me": a Mastodon field linking her own profile links it, no code in it ──
        const field = (href, rel = 'nofollow noopener me') => ({ name: 'OpenVibe', value: `<a href="${href}" target="_blank" rel="${rel}" translate="no"><span>openvibe.network</span></a>` });
        const masto = (fields) => answers.set('social.example/api/v1/accounts/lookup?acct=alice', { id: '109', username: 'alice', note: '<p>hi</p>', fields });
        assert.equal(await check(alice, 'mastodon', '@alice@social.example'), 'no_code', 'rel="me" still needs the pending code: one person, one place, one profile, 30 minutes');
        await codeFor(alice, 'mastodon', '@alice@social.example');
        masto([field('https://openvibe.network/@more_bob')]);
        assert.equal(await check(alice, 'mastodon', '@alice@social.example'), 'code_missing', "a link to someone else's profile is not hers");
        masto([field('https://openvibe.network/@more_alice', 'nofollow noopener')]);
        assert.equal(await check(alice, 'mastodon', '@alice@social.example'), 'code_missing', 'a link without rel="me"');
        masto([field('https://evil.example/@more_alice')]);
        assert.equal(await check(alice, 'mastodon', '@alice@social.example'), 'code_missing', 'another site');
        masto([field('https://openvibe.network/@More_Alice/')]);
        assert.equal((await me(alice, 'POST', '/mastodon/check', { profile: '@alice@social.example' })).status, 200, 'her profile, as Mastodon writes a field');
        assert.equal(await check(alice, 'mastodon', '@alice@social.example'), 'no_code', 'and it works once');

        now += 61_000;
        // ── rel="me" on her own site's home page, by the id a rename does not change ──
        await codeFor(alice, 'website', 'alice.example.net');
        answers.set('alice.example.net/', `<html><head><link href="https://openvibe.network/@more_bob" rel="me"></head><body><a rel='me' class=x href='https://openvibe.network/u/${subject}'>me</a></body></html>`);
        const r = await me(alice, 'POST', '/website/check', { profile: 'alice.example.net' });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(codeLinks.relMe('<a href="/x">x</a><link rel="me authn" href="https://a.example/?a=1&amp;b=2"><A REL=ME HREF=https://b.example/>'), ['https://a.example/?a=1&b=2', 'https://b.example/']);

        // ── The recheck: a Nostr name that now maps to another key has changed hands ──
        now += codeLinks.RECHECK_MS + 1000;
        nip05('alice', bobsKey.pub);
        relayCalls.length = 0;
        const out = await codeLinks.recheck(db, { get: fakeGet, relay, now });
        assert.equal(relayCalls.length, 0, 'the recheck asks nostr.json only, not the relays');
        const lapsed = Object.fromEntries((await me(alice, 'GET', '')).body.links.map((l) => [l.place, l.lapsed]));
        assert.equal(lapsed.nostr, 'changed');
        assert.equal(lapsed.lemmy, null);
        assert.ok(out.lapsed >= 1);
    } finally {
        server.close();
    }

    // ── The WebSocket client against a relay on loopback TLS, through the egress guard ──
    {
        const fixture = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f));
        let mode = 'ok';
        const tls = https.createServer({ key: fixture('connect-key.pem'), cert: fixture('connect-cert.pem') }, (req, res) => res.end('not a relay'));
        tls.on('upgrade', (req, socket) => {
            const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC11B65').digest('base64');
            socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${mode === 'bad-accept' ? 'x' : accept}\r\n\r\n`);
            const send = (text) => {
                const d = Buffer.from(text);
                const head = d.length < 126 ? Buffer.from([0x81, d.length]) : d.length < 65536 ? Buffer.from([0x81, 126, d.length >> 8, d.length & 255]) : Buffer.concat([Buffer.from([0x81, 127, 0, 0, 0, 0]), Buffer.from([d.length >>> 24, (d.length >> 16) & 255, (d.length >> 8) & 255, d.length & 255])]);
                socket.write(Buffer.concat([head, d]));
            };
            socket.once('data', (buf) => {
                assert.ok(buf[1] & 0x80, 'a client frame is masked');
                const len = buf[1] & 0x7f, at = len === 126 ? 4 : 2, mask = buf.subarray(at, at + 4);
                const n = len === 126 ? buf.readUInt16BE(2) : len;
                const body = Buffer.from(buf.subarray(at + 4, at + 4 + n)).map((b, i) => b ^ mask[i & 3]);
                const [verb, sub, filter] = JSON.parse(body.toString());
                assert.equal(verb, 'REQ');
                assert.deepEqual(filter, { kinds: [0], authors: [alicesKey.pub], limit: 1 });
                if (mode === 'huge') return send(JSON.stringify(['EVENT', sub, { content: 'x'.repeat(300 * 1024) }]));
                send(JSON.stringify(['NOTICE', 'hello']));
                send(JSON.stringify(['EVENT', 'other-sub', profileEvent(bobsKey, {})]));
                send(JSON.stringify(['EVENT', sub, profileEvent(alicesKey, { about: 'over the wire '.repeat(20) })]));
                send(JSON.stringify(['EOSE', sub]));
            });
            socket.on('error', () => {});
        });
        await new Promise((res) => tls.listen(0, '127.0.0.1', res));
        const connect = { lookup: (h, o, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]), isAllowed: () => true, tls: { rejectUnauthorized: false } };
        const relayHere = { host: `relay.test.example:${tls.address().port}`, path: '/' };
        try {
            const events = await nostr.ask(relayHere, alicesKey.pub, { connect, timeoutMs: 4000 });
            assert.equal(events.length, 1, 'only the events of its own subscription');
            assert.equal(nostr.signedBy(events[0], alicesKey.pub), true);
            assert.equal((await nostr.profileOf([relayHere], alicesKey.pub, { relay: (rl, k) => nostr.ask(rl, k, { connect, timeoutMs: 4000 }) })).about.startsWith('over the wire'), true);
            mode = 'huge';
            await assert.rejects(nostr.ask(relayHere, alicesKey.pub, { connect, timeoutMs: 4000 }), /256 KB|too large/);
            mode = 'bad-accept';
            await assert.rejects(nostr.ask(relayHere, alicesKey.pub, { connect, timeoutMs: 4000 }), /not a WebSocket/);
            await assert.rejects(nostr.ask({ host: '127.0.0.1', path: '/' }, alicesKey.pub), /not a public address/);
            assert.equal(nostr.relayOf('wss://relay.example.com/sub?x=1', /^[a-z0-9.-]+\.[a-z]{2,}$/).path, '/sub?x=1');
        } finally {
            tls.close();
        }
        // A plain https answer is not an upgrade.
        const plain = await startApp((req, res) => { res.writeHead(302, { location: '/elsewhere' }); res.end(); });
        try {
            await assert.rejects(egress.upgrade({ apiHost: plain.host }, { path: '/', headers: { connection: 'Upgrade', upgrade: 'websocket' }, ...plain.options }), /not a WebSocket/);
            await assert.rejects(egress.request({ apiHost: plain.host }, { path: '/.well-known/nostr.json', maxRedirects: 0, ...plain.options }), /redirected too many times/);
        } finally {
            await plain.stop();
        }
    }
    console.log('code-links-more: ok');
    process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
