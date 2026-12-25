'use strict';
// Plan new 373: the brand accounts on Discord, Telegram and GitHub are read back from their public pages, field by
// field, with each service's own picture slots and name rule. Only GETs, no sign-in, nothing changed; a missing
// photo, a default bio, a punctuation-free name where the form takes dots, or a page that cannot be read is never done.
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const http = require('http');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const outside = require('../server/profile/brand-outside');

const BIO = 'OpenVibe.Network: one account for every OpenVibe site, live streams, chat and tools.';

// A fake web: every request is recorded, and only these public addresses answer.
function web(pages) {
    const calls = [];
    const get = async (url, kind) => {
        calls.push({ url, kind });
        if (!(url in pages)) return { status: 404, body: kind === 'json' ? { message: 'Not Found' } : '' };
        const p = pages[url];
        if (p instanceof Error) throw p;
        if (Buffer.isBuffer(p)) return { status: kind === 'picture' ? 206 : 200, body: p };
        return typeof p === 'object' && 'status' in p ? p : { status: 200, body: p };
    };
    return { get, calls };
}
const tgPage = ({ title, description, image }) => `<html><head>
<meta property="og:title" content="${title}">
<meta property="og:image" content="${image}">
<meta property="og:description" content="${description}">
</head><body><div class="tgme_page_title"><span dir="auto">${title}</span></div></body></html>`;
const byField = (a) => Object.fromEntries(a.fields.map((f) => [f.field, f]));
// The first bytes of a PNG of that size: its signature and IHDR, all the size reader needs.
function png(width, height) {
    const b = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
    b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(width, 16); b.writeUInt32BE(height, 20);
    return b;
}

(async () => {
    // ── The list ──
    assert.deepStrictEqual(outside.parseList(''), []);
    assert.deepStrictEqual(outside.parseList(' discord:OpenVibe=OpenVibe.Network , telegram:OpenVibeHelpBot=OpenVibe.Help,'
        + 'github:OpenVibers=OpenVibe.Network, github:openvibers=Again, myspace:x=Y, telegram:a.b=Bad, github:x'), [
        { service: 'discord', id: 'OpenVibe', name: 'OpenVibe.Network' },
        { service: 'telegram', id: 'OpenVibeHelpBot', name: 'OpenVibe.Help' },
        { service: 'github', id: 'OpenVibers', name: 'OpenVibe.Network' },
    ], 'known services only, valid ids, one each');
    assert.strictEqual(outside.parseList(Array.from({ length: 30 }, (_, i) => `github:a${i}=N`).join(',')).length, 20);

    // Every entry that is not read is named, so a list is never called complete with one of its accounts dropped.
    const parsed = outside.readList('github:OpenVibers=OpenVibe.Network, telegram:Open.Vibe=OpenVibe.Help, myspace:x=Y, nonsense,'
        + ' github:openvibers=OpenVibe.Network, github:OPENVIBERS=Another, ,');
    assert.deepStrictEqual(parsed.list, [{ service: 'github', id: 'OpenVibers', name: 'OpenVibe.Network' }]);
    assert.deepStrictEqual(parsed.skipped.map((x) => x.entry), ['telegram:Open.Vibe=OpenVibe.Help', 'myspace:x=Y', 'nonsense', 'github:OPENVIBERS=Another'],
        'a bad id, an unknown service, a malformed entry and a conflicting duplicate are each named; an identical duplicate and empty parts are not');
    const many = outside.readList(Array.from({ length: 22 }, (_, i) => `github:a${i}=N`).join(','));
    assert.deepStrictEqual(many.skipped.map((x) => x.entry), ['github:a20=N', 'github:a21=N'], 'entries over the limit are named, not dropped');
    assert.match(many.skipped[0].why, /more than 20/);
    // Discord invite codes are case-sensitive: two codes that differ only in capitals are two invites, both read.
    assert.deepStrictEqual(outside.parseList('discord:AbCdEf=OpenVibe.Network,discord:abcdef=OpenVibe.Network').map((x) => x.id), ['AbCdEf', 'abcdef']);
    assert.strictEqual(outside.parseList('telegram:OpenVibeBot=A,telegram:openvibebot=A').length, 1, 'Telegram usernames are not');

    // ── Every service records its picture slots and its name rule ──
    for (const [id, s] of Object.entries(outside.SERVICES)) {
        assert.strictEqual(typeof s.name_rule.punctuation, 'boolean', `${id}: name rule recorded`);
        assert.ok(s.name_rule.say, `${id}: name rule said`);
        assert.ok(Object.keys(s.slots).length, `${id}: picture slots recorded`);
        for (const slot of Object.values(s.slots)) assert.ok(slot.seen && slot.upload, `${id}: where each slot is seen and its upload size`);
    }
    assert.deepStrictEqual(Object.keys(outside.SERVICES.discord.slots), ['icon', 'banner', 'splash']);

    // ── The name rule decides whether "OpenVibe Network" is the accepted form ──
    const takesDots = { punctuation: true, say: 'Dots fit.' };
    const noDots = { punctuation: false, say: 'No dots.' };
    assert.strictEqual(outside.judgeName(takesDots, 'OpenVibe.Network', 'OpenVibe.Network').state, 'ok');
    const spaced = outside.judgeName(takesDots, 'OpenVibe Network', 'OpenVibe.Network');
    assert.strictEqual(spaced.state, 'partial', 'where the form takes dots, the spaced name is not done');
    assert.match(spaced.say, /Change it to OpenVibe\.Network/);
    assert.strictEqual(outside.judgeName(noDots, 'OpenVibe Network', 'OpenVibe.Network').state, 'ok', 'the fallback where the form takes none');
    assert.strictEqual(outside.judgeName(noDots, 'Openvibe Network', 'OpenVibe.Network').state, 'missing');
    assert.strictEqual(outside.judgeName(takesDots, 'openvibe.network', 'OpenVibe.Network').state, 'partial', 'capitals differ');
    assert.strictEqual(outside.judgeName(takesDots, 'Something', 'OpenVibe.Network').state, 'missing');
    assert.strictEqual(outside.judgeName(takesDots, '', 'OpenVibe.Network').state, 'missing');

    // ── A full readback against the fake web ──
    const list = outside.parseList([
        'discord:good=OpenVibe.Network', 'discord:temp=OpenVibe.Network', 'discord:gone=OpenVibe.Network',
        'telegram:OpenVibeBot=OpenVibe.Network', 'telegram:OpenVibeHelpBot=OpenVibe.Help', 'telegram:NobodyHere=OpenVibe',
        'github:OpenVibers=OpenVibe.Network', 'github:someone=OpenVibe', 'github:broken=OpenVibe',
    ].join(','));
    const inv = (code) => `https://discord.com/api/v10/invites/${code}?with_counts=true&with_expiration=true`;
    const { get, calls } = web({
        'https://cdn.discordapp.com/icons/42/abc.png?size=4096': png(800, 800),
        'https://cdn4.telesco.pe/file/brand.jpg': png(320, 320),
        'https://avatars.githubusercontent.com/u/1?v=4': png(460, 460),
        [inv('good')]: { expires_at: null, guild: { id: '42', name: 'OpenVibe.Network', icon: 'abc', banner: null, splash: null, description: BIO, features: ['COMMUNITY', 'DISCOVERABLE'] } },
        [inv('temp')]: { expires_at: '2026-12-29T00:00:00+00:00', guild: { id: '43', name: 'OpenVibe Network', icon: null, banner: null, splash: null, description: null, features: ['BANNER'] } },
        'https://t.me/OpenVibeBot': tgPage({ title: 'OpenVibe.Network', description: BIO, image: 'https://cdn4.telesco.pe/file/brand.jpg' }),
        'https://t.me/OpenVibeHelpBot': tgPage({ title: 'OpenVibe.Help', description: 'You can contact @OpenVibeHelpBot right away.', image: 'https://telegram.org/img/t_logo.png' }),
        'https://t.me/NobodyHere': '<html><head><meta property="og:title" content="Telegram: Contact @NobodyHere">'
            + '<meta property="og:image" content="https://telegram.org/img/t_logo_2x.png"><meta property="og:description" content=""></head></html>',
        'https://api.github.com/users/OpenVibers': { login: 'OpenVibers', type: 'Organization' },
        'https://api.github.com/orgs/OpenVibers': { login: 'OpenVibers', name: 'OpenVibe Network', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', description: BIO, blog: 'https://openvibe.network', is_verified: false },
        'https://api.github.com/users/someone': { login: 'someone', type: 'User', name: 'OpenVibe', avatar_url: 'https://avatars.githubusercontent.com/u/2?v=4', bio: 'todo', blog: 'openvibe.network' },
        'https://api.github.com/users/broken': { status: 403, body: { message: 'rate limit' } },
    });
    const got = await outside.readBack(list, { get });
    const [good, temp, gone, tgGood, tgBare, tgNone, ghOrg, ghUser, ghBroken] = got;

    assert.strictEqual(good.state, 'complete', JSON.stringify(good.fields));
    const g = byField(good);
    assert.strictEqual(g.icon.shown.url, 'https://cdn.discordapp.com/icons/42/abc.png?size=4096', 'the uploaded file, never enlarged');
    assert.deepStrictEqual(g.icon.shown.measured, { type: 'png', width: 800, height: 800 });
    assert.match(g.icon.shown.seen, /48 px/, 'the slot says where it is seen');
    assert.strictEqual(g.banner.state, 'unavailable', 'a slot the server does not have is not counted');
    assert.match(g.invite.say, /Server Discovery/);

    assert.strictEqual(temp.state, 'partial');
    const t = byField(temp);
    assert.strictEqual(t.name.state, 'partial', 'Discord takes dots: OpenVibe Network is not done');
    assert.strictEqual(t.icon.state, 'missing');
    assert.strictEqual(t.banner.state, 'missing', 'a banner slot the server has but left empty counts');
    assert.strictEqual(t.description.state, 'unavailable');
    assert.strictEqual(t.invite.state, 'partial', 'an invite that ends');
    assert.strictEqual(gone.state, 'missing');

    assert.strictEqual(tgGood.state, 'complete', JSON.stringify(tgGood.fields));
    assert.strictEqual(byField(tgGood).photo.shown.url, 'https://cdn4.telesco.pe/file/brand.jpg');
    assert.strictEqual(tgBare.state, 'partial', 'name and link right, photo not attached: not complete');
    assert.strictEqual(byField(tgBare).name.state, 'ok');
    assert.strictEqual(byField(tgBare).photo.state, 'missing', "Telegram's own mark is not a photo");
    assert.strictEqual(byField(tgBare).description.state, 'missing', 'the default line is not a bio');
    assert.strictEqual(tgNone.state, 'missing', 'a username nobody holds');

    assert.strictEqual(ghOrg.state, 'partial');
    const o = byField(ghOrg);
    assert.strictEqual(o.name.state, 'partial', 'GitHub takes dots');
    assert.strictEqual(o.avatar.state, 'ok');
    assert.strictEqual(o.description.state, 'ok');
    assert.strictEqual(o.link.state, 'ok');
    assert.strictEqual(o.verified.state, 'missing');
    const u = byField(ghUser);
    assert.strictEqual(u.description.state, 'partial', 'a placeholder bio');
    assert.strictEqual(u.link.state, 'partial', 'not https');
    assert.ok(!('verified' in u), 'only organisations have the badge');
    assert.strictEqual(ghBroken.state, 'unread', 'a page that cannot be read is never done');
    assert.match(ghBroken.say, /403/);

    // A 200 that is not a Telegram profile page (a check page, an error page, an answer cut off) is not read, and never
    // "no such account": only Telegram's own "Contact @name" page for that name says the account is not there.
    const tgOdd = web({
        'https://t.me/OpenVibeBot': '<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>',
        'https://t.me/OpenVibeHelpBot': '<html><head><meta property="og:title" content="OpenVibe.Help">',
        'https://t.me/OtherName': '<html><head><meta property="og:title" content="Telegram: Contact @SomeoneElse"></head></html>',
    });
    const odd = await outside.readBack(outside.parseList('telegram:OpenVibeBot=OpenVibe.Network,telegram:OpenVibeHelpBot=OpenVibe.Help,telegram:OtherName=X'), { get: tgOdd.get });
    assert.deepStrictEqual(odd.map((a) => a.state), ['unread', 'unread', 'unread'], JSON.stringify(odd.map((a) => a.say)));

    // Only signed-out reads of public addresses on the three services and their own image hosts; pictures only there.
    const hosts = new Set(calls.map((c) => new URL(c.url).host));
    assert.deepStrictEqual([...hosts].sort(), ['api.github.com', 'avatars.githubusercontent.com', 'cdn.discordapp.com', 'cdn4.telesco.pe', 'discord.com', 't.me']);
    assert.deepStrictEqual(calls.filter((c) => c.kind === 'picture').map((c) => c.url).sort(), [
        'https://avatars.githubusercontent.com/u/1?v=4', 'https://avatars.githubusercontent.com/u/2?v=4',
        'https://cdn.discordapp.com/icons/42/abc.png?size=4096', 'https://cdn4.telesco.pe/file/brand.jpg',
    ], 'each shown picture is downloaded once; no picture is asked for an account with none');

    // ── Each picture's real size against its slot ──
    const s = (svc, slot) => outside.SERVICES[svc].slots[slot];
    assert.strictEqual(outside.judgeSize('Discord', s('discord', 'icon'), { width: 512, height: 512 }).state, 'ok');
    assert.strictEqual(outside.judgeSize('Discord', s('discord', 'icon'), { width: 516, height: 514 }).state, 'ok', 'a rounding pixel is not a stretch');
    assert.match(outside.judgeSize('Discord', s('discord', 'icon'), { width: 1024, height: 512 }).say, /stretched or cut/);
    assert.match(outside.judgeSize('Discord', s('discord', 'icon'), { width: 128, height: 128 }).say, /smaller than the slot's upload size/);
    assert.strictEqual(outside.judgeSize('Discord', s('discord', 'banner'), { width: 640, height: 360 }).state, 'partial', 'a banner under 960 x 540');
    assert.strictEqual(outside.judgeSize('Discord', s('discord', 'splash'), { width: 3840, height: 2160 }).state, 'ok');
    // Telegram and GitHub serve one fixed size: that copy is checked, and the reason the upload size is not is said.
    const tg = outside.judgeSize('Telegram', s('telegram', 'photo'), { width: 320, height: 320 });
    assert.deepStrictEqual([tg.state, /cannot be read here/.test(tg.say)], ['ok', true]);
    assert.strictEqual(outside.judgeSize('Telegram', s('telegram', 'photo'), { width: 160, height: 160 }).state, 'partial', 'smaller than t.me serves');
    assert.strictEqual(outside.judgeSize('GitHub', s('github', 'avatar'), { width: 460, height: 300 }).state, 'partial', 'stretched');
    for (const m of [null, { error: 'gone' }, { width: 0, height: 0 }]) assert.strictEqual(outside.judgeSize('GitHub', s('github', 'avatar'), m).state, 'partial', 'a size not read is not done');
    // A picture the page shows is not done until it is measured.
    const unmeasured = outside.verdict({ service: 'github', id: 'x', name: 'OpenVibe.Network' }, { type: 'User', name: 'OpenVibe.Network', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', bio: BIO, blog: 'https://openvibe.network' });
    assert.deepStrictEqual([unmeasured.state, byField(unmeasured).avatar.state], ['partial', 'partial']);

    // The whole readback: a stretched, a small, an unreadable, a failed and an off-host picture are each partial.
    const pics = web({
        [inv('pics')]: { expires_at: null, guild: { id: '9', name: 'OpenVibe.Network', icon: 'wide', banner: 'small', splash: 'junk', description: BIO, features: ['COMMUNITY', 'BANNER', 'INVITE_SPLASH'] } },
        'https://cdn.discordapp.com/icons/9/wide.png?size=4096': png(1024, 512),
        'https://cdn.discordapp.com/banners/9/small.png?size=4096': png(480, 270),
        'https://cdn.discordapp.com/splashes/9/junk.png?size=4096': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
        [inv('fine')]: { expires_at: null, guild: { id: '8', name: 'OpenVibe.Network', icon: 'sq', banner: 'b', splash: null, description: BIO, features: ['COMMUNITY', 'BANNER'] } },
        'https://cdn.discordapp.com/icons/8/sq.png?size=4096': png(1024, 1024),
        'https://cdn.discordapp.com/banners/8/b.png?size=4096': png(1920, 1080),
        'https://t.me/OpenVibeBot': tgPage({ title: 'OpenVibe.Network', description: BIO, image: 'https://evil.example/brand.jpg' }),
        'https://t.me/OpenVibeHelpBot': tgPage({ title: 'OpenVibe.Help', description: BIO, image: 'https://cdn5.telesco.pe/file/x.jpg' }),
        'https://cdn5.telesco.pe/file/x.jpg': new Error('the image host did not answer in time'),
        'https://api.github.com/users/OpenVibers': { login: 'OpenVibers', type: 'User', name: 'OpenVibe.Network', avatar_url: 'https://avatars.githubusercontent.com/u/3?v=4', bio: BIO, blog: 'https://openvibe.network' },
    });
    const [dPics, dFine, tOff, tSlow, gGone] = await outside.readBack(outside.parseList('discord:pics=OpenVibe.Network,discord:fine=OpenVibe.Network,'
        + 'telegram:OpenVibeBot=OpenVibe.Network,telegram:OpenVibeHelpBot=OpenVibe.Help,github:OpenVibers=OpenVibe.Network'), { get: pics.get });
    const dp = byField(dPics);
    assert.strictEqual(dPics.state, 'partial');
    assert.deepStrictEqual([dp.icon.state, dp.banner.state, dp.splash.state], ['partial', 'partial', 'partial']);
    assert.match(dp.icon.say, /1024 x 512 px, not the shape of the slot/);
    assert.match(dp.banner.say, /480 x 270 px, smaller than the slot's upload size \(960 x 540\)/);
    assert.match(dp.splash.say, /could not be read \(not a picture this check can read\)/);
    assert.strictEqual(dp.splash.shown.measured, null);
    assert.strictEqual(dFine.state, 'complete', JSON.stringify(dFine.fields));
    assert.strictEqual(tOff.state, 'partial');
    assert.match(byField(tOff).photo.say, /not on Telegram's own image host/);
    assert.ok(!pics.calls.some((c) => c.url.includes('evil.example')), 'a picture on another host is never asked');
    assert.match(byField(tSlow).photo.say, /did not answer in time/);
    assert.strictEqual(tSlow.state, 'partial', 'a picture that could not be downloaded is not done');
    assert.match(byField(gGone).avatar.say, /answered 404/);
    assert.strictEqual(gGone.state, 'partial');

    // fetchGet sends a plain GET with no credentials.
    const seen = [];
    const plain = outside.fetchGet(async (url, opts) => { seen.push(opts); return { status: 200, text: async () => '{"a":1}' }; });
    assert.deepStrictEqual((await plain('https://api.github.com/users/x', 'json')).body, { a: 1 });
    assert.strictEqual(seen[0].method, 'GET');
    assert.ok(!('credentials' in seen[0]) && !('body' in seen[0]) && !seen[0].headers.Authorization && !seen[0].headers.Cookie);

    // fetchGet asks only the three https hosts, follows a redirect by hand only on the same host, and caps the body.
    const hops = [];
    const answers = {
        'https://api.github.com/users/Renamed': () => new Response(null, { status: 301, headers: { location: '/user/7' } }),
        'https://api.github.com/user/7': () => new Response('{"login":"NewName"}', { status: 200 }),
        'https://t.me/Moved': () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/page' } }),
        'https://t.me/Plain': () => new Response(null, { status: 302, headers: { location: 'http://t.me/Plain' } }),
        'https://t.me/Huge': () => new Response('x'.repeat(2 * 1024 * 1024), { status: 200 }),
    };
    const hopGet = outside.fetchGet(async (url, opts) => { hops.push({ url, redirect: opts.redirect }); return answers[url](); });
    assert.deepStrictEqual((await hopGet('https://api.github.com/users/Renamed', 'json')).body, { login: 'NewName' }, 'a same-host move is followed');
    const moved = await hopGet('https://t.me/Moved', 'text');
    assert.deepStrictEqual([moved.status, moved.body], [302, null], 'a redirect off the host is not followed');
    assert.strictEqual((await hopGet('https://t.me/Plain', 'text')).status, 302, 'nor one down to plain http');
    assert.ok(!hops.some((h) => !h.url.startsWith('https://api.github.com/') && !h.url.startsWith('https://t.me/')), JSON.stringify(hops));
    assert.ok(hops.every((h) => h.redirect === 'manual'), 'fetch itself never follows a redirect');
    await assert.rejects(hopGet('https://t.me/Huge', 'text'), /more than 1048576 bytes/);
    await assert.rejects(hopGet('https://example.com/x', 'text'), /refused to read example\.com/);
    await assert.rejects(hopGet('http://t.me/x', 'text'), /refused/);
    const hopsBefore = hops.length;
    await assert.rejects(hopGet('https://api.github.com.evil.example/users/x', 'json'), /refused/);
    // A picture only from the image hosts, a page only from the page hosts.
    await assert.rejects(hopGet('https://t.me/x', 'picture'), /refused/);
    await assert.rejects(hopGet('https://cdn.discordapp.com/icons/1/a.png', 'json'), /refused/);
    await assert.rejects(hopGet('https://cdn4.telesco.pe.evil.example/x.jpg', 'picture'), /refused/);
    assert.strictEqual(hops.length, hopsBefore, 'a refused host is never asked');

    // A picture: a Range GET, and the stream is read only as far as its first 64 KB, however long the file is.
    let pulled = 0;
    let picOpts;
    const big = new ReadableStream({ pull(c) { pulled++; c.enqueue(pulled === 1 ? png(800, 800) : new Uint8Array(16 * 1024)); } });
    const picGet = outside.fetchGet(async (url, opts) => { picOpts = opts; return new Response(big, { status: 206 }); });
    const pic = await picGet('https://cdn.discordapp.com/icons/1/a.png?size=4096', 'picture');
    assert.strictEqual(pic.status, 206);
    assert.strictEqual(pic.body.length, 64 * 1024);
    assert.deepStrictEqual([pic.body.readUInt32BE(16), pic.body.readUInt32BE(20)], [800, 800]);
    assert.ok(pulled <= 8, `read no further than the header (${pulled} pulls)`);
    assert.strictEqual(picOpts.headers.Range, 'bytes=0-65535');
    assert.ok(!picOpts.headers.Authorization && !picOpts.headers.Cookie && picOpts.redirect === 'manual');

    // A slow upstream: one timeout covers the body too (a local server that sends the head and then stops).
    const stall = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.write('<html>'); });
    await new Promise((r) => stall.listen(0, '127.0.0.1', r));
    const slowGet = outside.fetchGet((url, opts) => fetch(`http://127.0.0.1:${stall.address().port}/`, opts), { timeoutMs: 150 });
    await assert.rejects(slowGet('https://t.me/Slow', 'text'), (e) => e.name === 'TimeoutError' || e.name === 'AbortError');
    stall.closeAllConnections();
    await new Promise((r) => stall.close(r));

    // ── The script: nothing listed reads nothing ──
    const script = path.join(__dirname, '..', 'scripts', 'brand-outside-check.js');
    const env = { ...process.env, NETWORK_BRAND_OUTSIDE: '' };
    assert.match(execFileSync(process.execPath, [script], { env, encoding: 'utf8' }), /Nothing was read/);
    let bad;
    try { execFileSync(process.execPath, [script, 'myspace:x=Y'], { env, encoding: 'utf8' }); } catch (e) { bad = e; }
    assert.strictEqual(bad && bad.status, 2, 'a list with nothing usable');

    // A list with one unusable entry: the rest are read, the entry is named, and the exit is never 0 (complete).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brand-outside-'));
    const stub = path.join(dir, 'fetch-stub.js');
    fs.writeFileSync(stub, `globalThis.fetch = async (url) => {
        if (url === 'https://api.github.com/users/OpenVibers') return new Response(JSON.stringify({ login: 'OpenVibers', type: 'User',
            name: 'OpenVibe.Network', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', bio: ${JSON.stringify(BIO)}, blog: 'https://openvibe.network' }));
        if (url === 'https://avatars.githubusercontent.com/u/1?v=4') return new Response(Buffer.from(${JSON.stringify(png(460, 460).toString('base64'))}, 'base64'), { status: 206 });
        throw new Error('unexpected ' + url);
    };\n`);
    const ran = (list) => spawnSync(process.execPath, ['-r', stub, script, list], { env, encoding: 'utf8' });
    const fine = ran('github:OpenVibers=OpenVibe.Network');
    assert.strictEqual(fine.status, 0, fine.stdout + fine.stderr);
    const dropped = ran('github:OpenVibers=OpenVibe.Network,telegram:Open.Vibe=OpenVibe.Help');
    assert.strictEqual(dropped.status, 2, `an account dropped unread is not a complete list: ${dropped.stdout}${dropped.stderr}`);
    assert.match(dropped.stdout, /Not read: telegram:Open\.Vibe=OpenVibe\.Help \(not a valid telegram id\)/);
    assert.match(dropped.stdout, /GitHub account OpenVibers: COMPLETE/, 'the usable entries are still read');
    fs.rmSync(dir, { recursive: true, force: true });

    console.log('brand-outside: Discord, Telegram and GitHub brand accounts are read back field by field, with each service\'s slots and name rule, and each picture\'s real size against its slot');
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
