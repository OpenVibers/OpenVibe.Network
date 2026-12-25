'use strict';
// Brand profiles, the stored picture against the approved mark (server/profile/brand-picture.js, plan new 373): the
// readback reads each served picture's real size from its file header (PNG, GIF, WebP, JPEG, AVIF), compares it with
// the approved network mark openvibe-shared ships, and reports a stretched (another shape), too small (enlarged) or
// unreadable picture as not complete. It asks openvibe.media for the first 64 KB only and changes nothing.
//   node test/brand-picture.test.js
const assert = require('assert');
const fs = require('fs');
const appIcons = require('openvibe-shared/app-icons');
const pic = require('../server/profile/brand-picture');
const brand = require('../server/profile/brand-check');

const png = (w, h) => { const b = Buffer.alloc(33); b.writeUInt32BE(0x89504e47, 0); b.writeUInt32BE(0x0d0a1a0a, 4); b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'latin1'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const gif = (w, h) => { const b = Buffer.alloc(13); b.write('GIF89a', 0, 'latin1'); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return b; };
const riff = (kind, body) => Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP' + kind, 'latin1'), Buffer.alloc(4), body]);
const vp8 = (w, h) => { const b = Buffer.alloc(10); b.writeUIntLE(0x2a019d, 3, 3); b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8); return riff('VP8 ', b); };
const vp8l = (w, h) => { const b = Buffer.alloc(5); b[0] = 0x2f; b.writeUInt32LE(((w - 1) | ((h - 1) << 14)) >>> 0, 1); return riff('VP8L', b); };
const vp8x = (w, h) => { const b = Buffer.alloc(10); b.writeUIntLE(w - 1, 4, 3); b.writeUIntLE(h - 1, 7, 3); return riff('VP8X', b); };
const jpeg = (w, h) => {
    const app0 = Buffer.alloc(18); app0.writeUInt16BE(0xffe0, 0); app0.writeUInt16BE(16, 2);
    const sof = Buffer.alloc(19); sof.writeUInt16BE(0xffc2, 0); sof.writeUInt16BE(17, 2); sof[4] = 8; sof.writeUInt16BE(h, 5); sof.writeUInt16BE(w, 7);
    return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
};
const avif = (w, h) => { const b = Buffer.alloc(48); b.writeUInt32BE(24, 0); b.write('ftypavif', 4, 'latin1'); b.write('ispe', 28, 'latin1'); b.writeUInt32BE(w, 36); b.writeUInt32BE(h, 40); return b; };

(async () => {
    // Every format Media may hold, read from its header alone; anything else is unreadable, not guessed.
    assert.deepStrictEqual(pic.sizeOf(png(512, 300)), { type: 'png', width: 512, height: 300 });
    assert.deepStrictEqual(pic.sizeOf(gif(64, 64)), { type: 'gif', width: 64, height: 64 });
    assert.deepStrictEqual(pic.sizeOf(vp8(640, 480)), { type: 'webp', width: 640, height: 480 });
    assert.deepStrictEqual(pic.sizeOf(vp8l(1000, 999)), { type: 'webp', width: 1000, height: 999 });
    assert.deepStrictEqual(pic.sizeOf(vp8x(4096, 2048)), { type: 'webp', width: 4096, height: 2048 });
    assert.deepStrictEqual(pic.sizeOf(jpeg(800, 600)), { type: 'jpeg', width: 800, height: 600 });
    assert.deepStrictEqual(pic.sizeOf(avif(512, 512)), { type: 'avif', width: 512, height: 512 });
    for (const junk of [null, Buffer.alloc(0), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), png(0, 512), Buffer.from([0xff, 0xd8, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 0])]) {
        assert.strictEqual(pic.sizeOf(junk), null);
    }

    // The approved mark is the network icon openvibe-shared ships, measured from the file itself.
    const markFile = fs.readFileSync(appIcons.path(`icons/${appIcons.site('network').icon}-512.png`));
    assert.deepStrictEqual(pic.approved().map((a) => [a.name, a.width, a.height]), [['network-512.png', 512, 512], ['network-192.png', 192, 192]]);
    assert.strictEqual(brand.NEED_PX, 320, 'the profile page asks for 160 px, twice that on sharp screens');

    // measure(): one GET with a Range for the first 64 KB, the stream read no further; errors are said, not thrown.
    const asked = [];
    const media = (bodies) => async (url, opts) => {
        asked.push({ url, range: opts.headers.Range, method: opts.method, signal: !!opts.signal });
        const b = bodies[url];
        if (b instanceof Error) throw b;
        return b ? new Response(b, { status: 206, headers: { 'content-type': 'image/png' } }) : new Response('no', { status: 404 });
    };
    const big = Buffer.concat([vp8x(1024, 1024), Buffer.alloc(3 * pic.HEAD_BYTES)]);
    const M = (id) => `https://openvibe.media/o/med_01JZ00000000000000000${id}`;
    const fetchImpl = media({ [M('GOOD1')]: markFile, [M('WIDE1')]: png(1024, 512), [M('TINY1')]: png(128, 128), [M('BIGW1')]: big, [M('DOWN1')]: new Error('timeout'), [M('SVGX1')]: Buffer.from('<svg/>') });
    assert.deepStrictEqual(await pic.measure(M('GOOD1'), fetchImpl), { type: 'png', width: 512, height: 512 });
    assert.deepStrictEqual(asked[0], { url: M('GOOD1'), range: `bytes=0-${pic.HEAD_BYTES - 1}`, method: 'GET', signal: true });
    assert.deepStrictEqual(await pic.measure(M('BIGW1'), fetchImpl), { type: 'webp', width: 1024, height: 1024 });
    assert.match((await pic.measure(M('NONE1'), fetchImpl)).error, /404/);
    assert.match((await pic.measure(M('DOWN1'), fetchImpl)).error, /did not answer/);
    assert.match((await pic.measure(M('SVGX1'), fetchImpl)).error, /not a picture this check can read/);

    // judge(): another shape is stretched or cut, smaller than needed is enlarged, unread is not done; a 1 % rounding
    // pixel is not a stretch and a larger square is fine (Media only ever shrinks it).
    assert.strictEqual(pic.judge({ width: 512, height: 512 }, 320).state, 'ok');
    assert.strictEqual(pic.judge({ width: 2048, height: 2040 }, 320).state, 'ok');
    assert.match(pic.judge({ width: 1024, height: 512 }, 320).say, /1024 × 512 px, not the shape of the approved mark \(512 × 512 px\)/);
    assert.match(pic.judge({ width: 192, height: 192 }, 320).say, /192 × 192 px, smaller than the 320 px[\s\S]*approved 512 × 512 px mark/);
    for (const unread of [undefined, null, { error: 'openvibe.media answered 404' }]) assert.strictEqual(pic.judge(unread, 320).state, 'partial');

    // Through the panel's own verdict: an otherwise complete brand profile is complete only with a picture of the
    // mark's shape and size, and the card says what the file is.
    const user = (avatar) => ({ username: 'openvibe', handle: 'openvibe', display_name: 'OpenVibe', subject_id: 'usr_01JZ0000000000000000000BP1', profile_public: 1, profile_color: '#7c3aed', avatar_url: avatar,
        public_page_bio: 'OpenVibe is the open network for live streams, chat, games and tools. Help lives at OpenVibe.Help.', public_page_links: JSON.stringify([{ label: 'Help', url: 'https://openvibe.help/' }]) });
    const want = { handle: 'openvibe', name: 'OpenVibe' };
    const run = async (id) => brand.verdict(want, user(M(id)), await pic.measure(M(id), fetchImpl));
    const of = (v) => v.fields.find((f) => f.field === 'picture');
    const good = await run('GOOD1');
    assert.deepStrictEqual([good.state, of(good).state, of(good).stored, of(good).approved], ['complete', 'ok', { width: 512, height: 512, type: 'png' }, { name: 'network-512.png', width: 512, height: 512 }]);
    for (const [id, says] of [['WIDE1', /stretches or cuts/], ['TINY1', /enlarged and blurs/], ['DOWN1', /Could not read/], ['SVGX1', /Could not read/]]) {
        const v = await run(id);
        assert.deepStrictEqual([v.state, of(v).state], ['partial', 'partial'], `${id}: not complete`);
        assert.match(of(v).say, says);
        assert.ok(v.fields.filter((f) => f.field !== 'picture').every((f) => f.state === 'ok'), `${id}: only the picture holds it back`);
    }
    assert.strictEqual(brand.verdict(want, user(M('GOOD1'))).state, 'partial', 'a served picture never measured is not complete');
    // A picture served as stored (never resized) stays not complete even at the right size, and says both.
    const paste = 'https://openvibe.media/p/brandpaste/screenshot';
    const asStored = brand.verdict(want, user(paste), { type: 'png', width: 512, height: 512 });
    assert.deepStrictEqual([asStored.state, of(asStored).state], ['partial', 'partial']);
    assert.match(of(asStored).say, /never resized[\s\S]*512 × 512 px: the approved mark's shape/);
    console.log('brand-picture: ok');
})().catch((err) => { console.error(err); process.exit(1); });
