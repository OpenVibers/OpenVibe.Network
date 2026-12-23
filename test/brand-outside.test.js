'use strict';
// Plan new 373: the brand accounts on Discord, Telegram and GitHub are read back from their public pages, field by
// field, with each service's own picture slots and name rule. Only GETs, no sign-in, nothing changed; a missing
// photo, a default bio, a punctuation-free name where the form takes dots, or a page that cannot be read is never done.
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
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
        [inv('good')]: { expires_at: null, guild: { id: '42', name: 'OpenVibe.Network', icon: 'abc', banner: null, splash: null, description: BIO, features: ['COMMUNITY', 'DISCOVERABLE'] } },
        [inv('temp')]: { expires_at: '2026-12-29T00:00:00+00:00', guild: { id: '43', name: 'OpenVibe Network', icon: null, banner: null, splash: null, description: null, features: ['BANNER'] } },
        'https://t.me/OpenVibeBot': tgPage({ title: 'OpenVibe.Network', description: BIO, image: 'https://cdn4.telesco.pe/file/brand.jpg' }),
        'https://t.me/OpenVibeHelpBot': tgPage({ title: 'OpenVibe.Help', description: 'You can contact @OpenVibeHelpBot right away.', image: 'https://telegram.org/img/t_logo.png' }),
        'https://t.me/NobodyHere': '<html><head><meta property="og:title" content="Telegram: Contact @NobodyHere"></head></html>',
        'https://api.github.com/users/OpenVibers': { login: 'OpenVibers', type: 'Organization' },
        'https://api.github.com/orgs/OpenVibers': { login: 'OpenVibers', name: 'OpenVibe Network', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4', description: BIO, blog: 'https://openvibe.network', is_verified: false },
        'https://api.github.com/users/someone': { login: 'someone', type: 'User', name: 'OpenVibe', avatar_url: 'https://avatars.githubusercontent.com/u/2?v=4', bio: 'todo', blog: 'openvibe.network' },
        'https://api.github.com/users/broken': { status: 403, body: { message: 'rate limit' } },
    });
    const got = await outside.readBack(list, { get });
    const [good, temp, gone, tgGood, tgBare, tgNone, ghOrg, ghUser, ghBroken] = got;

    assert.strictEqual(good.state, 'complete', JSON.stringify(good.fields));
    const g = byField(good);
    assert.strictEqual(g.icon.shown.url, 'https://cdn.discordapp.com/icons/42/abc.png?size=1024');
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

    // Only signed-out reads of public addresses on the three services.
    const hosts = new Set(calls.map((c) => new URL(c.url).host));
    assert.deepStrictEqual([...hosts].sort(), ['api.github.com', 'discord.com', 't.me']);

    // fetchGet sends a plain GET with no credentials.
    const seen = [];
    const plain = outside.fetchGet(async (url, opts) => { seen.push(opts); return { status: 200, text: async () => '{"a":1}' }; });
    assert.deepStrictEqual((await plain('https://api.github.com/users/x', 'json')).body, { a: 1 });
    assert.strictEqual(seen[0].method, 'GET');
    assert.ok(!('credentials' in seen[0]) && !('body' in seen[0]) && !seen[0].headers.Authorization && !seen[0].headers.Cookie);

    // ── The script: nothing listed reads nothing ──
    const script = path.join(__dirname, '..', 'scripts', 'brand-outside-check.js');
    const env = { ...process.env, NETWORK_BRAND_OUTSIDE: '' };
    assert.match(execFileSync(process.execPath, [script], { env, encoding: 'utf8' }), /Nothing was read/);
    let bad;
    try { execFileSync(process.execPath, [script, 'myspace:x=Y'], { env, encoding: 'utf8' }); } catch (e) { bad = e; }
    assert.strictEqual(bad && bad.status, 2, 'a list with nothing usable');

    console.log('brand-outside: Discord, Telegram and GitHub brand accounts are read back field by field, with each service\'s slots and name rule');
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
