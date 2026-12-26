'use strict';
// Plan 149: Network's favicon, touch icon, manifest and share card are the brand family's files (openvibe-shared at
// Network's pin, each at its revision), not the old copies Network kept in public/ (last refreshed from Shared
// 4.66.0). The old addresses still answer, with Shared's bytes, FedCM names the versioned icon, and a family.json from
// OpenVibe.Design can be checked.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const appIcon = require('openvibe-shared/app-icon');
const appIcons = require('openvibe-shared/app-icons');
const serve = require('openvibe-shared/serve');
const social = require('openvibe-shared/social');
const brand = require('../server/brand-family');
const fedcm = require('../server/auth/fedcm');
const { bootServer } = require('./helpers/boot-server');

const favicon = appIcon.faviconUrl('network');
const touch = appIcons.url('network', 192);
const manifest = serve.manifestUrl('network');
const card = social.url('network', 'https://openvibe.network/shared');
const iconBytes = (url) => fs.readFileSync(appIcons.path(new URL(url, 'http://x').pathname.replace(/^\/shared\//, '')));
const rev = (url) => new URL(url, 'http://x').searchParams.get('v');

(async () => {
    assert.ok(favicon && touch && manifest && card, 'Shared names all four for network');
    assert.deepStrictEqual(brand.files(), { favicon, touch, manifest, card });
    assert.deepStrictEqual(brand.localCopies(), [], 'no old copy left in public/');
    for (const f of fs.readdirSync(path.join(__dirname, '..', 'public')).filter((n) => n.endsWith('.html'))) {
        const src = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
        assert.ok(!/href="data:image\/svg/.test(src), `${f}: no inline copy of the mark`);
        assert.ok(!src.includes('/assets/logo-192.png') && !src.includes('/manifest.webmanifest'), `${f}: no unversioned brand link`);
    }

    const srv = await bootServer();
    try {
        const get = (p) => fetch(srv.base + p, { signal: AbortSignal.timeout(10000) }).then(async (r) => ({ status: r.status, type: r.headers.get('content-type'), cache: r.headers.get('cache-control'), cors: r.headers.get('access-control-allow-origin'), corp: r.headers.get('cross-origin-resource-policy'), buf: Buffer.from(await r.arrayBuffer()) }));

        for (const page of ['/', '/login', '/my', '/wallet', '/saved', '/admin', '/verify-email', '/sso/fanout']) {
            const res = await get(page);
            assert.strictEqual(res.status, 200, page);
            const html = res.buf.toString('utf8');
            const head = html.slice(0, html.indexOf('</head>'));
            assert.ok(!head.includes(brand.MARK), `${page}: the marker never reaches the page`);
            assert.strictEqual((head.match(/<link rel="icon"/g) || []).length, 1, `${page}: one tab icon`);
            assert.ok(head.includes(`<link rel="icon" type="image/svg+xml" data-ov-icon="network" href="${favicon}">`), `${page}: Shared's favicon at its revision`);
            assert.ok(head.includes(`<link rel="apple-touch-icon" href="${touch}">`), `${page}: Shared's touch icon at its revision`);
            assert.ok(head.includes(`<link rel="manifest" href="${manifest}">`), `${page}: Shared's manifest at its revision`);
            for (const m of head.matchAll(/<meta property="og:image" content="([^"]+)"/g)) assert.strictEqual(m[1], card, `${page}: the share card at its revision`);
        }
        assert.ok((await get('/login')).buf.toString().includes(`<meta property="og:image" content="${card}">`), 'the sign-in page names the versioned card');

        const icon = await get(touch);
        assert.strictEqual(icon.status, 200);
        assert.ok(icon.buf.equals(iconBytes(touch)), 'the touch icon is the bytes Shared ships');
        assert.match(icon.cache, /immutable/, 'kept for good at its revision');
        const man = await get(manifest);
        assert.strictEqual(man.status, 200);
        const json = JSON.parse(man.buf.toString());
        assert.ok(json.icons.length >= 4 && json.icons.every((i) => i.src.startsWith('/shared/icons/') && rev(i.src)), 'every manifest icon is a versioned Shared icon');
        assert.strictEqual((await get(favicon)).buf.toString(), appIcon.favicon({ site: 'network' }));
        assert.strictEqual((await get(new URL(card).pathname + new URL(card).search)).status, 200, 'the card answers');

        for (const [old, shared] of Object.entries(brand.LEGACY)) {
            const res = await get(old);
            assert.strictEqual(res.status, 200, old);
            const fresh = await get(`/shared${shared}`);
            assert.ok(res.buf.equals(fresh.buf), `${old} answers Shared's current bytes`);
            assert.ok(!/immutable/.test(res.cache), `${old}: an unversioned address is never kept for good`);
            assert.strictEqual(res.cors, '*', `${old}: other sites may still show it`);
        }
        assert.deepStrictEqual(JSON.parse((await get('/manifest.webmanifest')).buf.toString()), json, 'the old manifest address is the same manifest');

        // The last two local files (logo.svg, logo-72.png) are gone; their addresses answer the family's mark and icon,
        // readable from the placeholders and sites that show them from openvibe.network.
        for (const f of ['logo.svg', 'logo-72.png']) assert.ok(!fs.existsSync(path.join(__dirname, '..', 'public', 'assets', f)), `public/assets/${f} is gone`);
        const svg = await get('/assets/logo.svg');
        assert.strictEqual(svg.status, 200);
        assert.match(svg.type, /image\/svg\+xml/);
        assert.strictEqual(svg.buf.toString(), appIcon.favicon({ site: 'network' }), '/assets/logo.svg is the family mark on its tile');
        const png = await get('/assets/logo-72.png');
        assert.strictEqual(png.status, 200);
        assert.match(png.type, /image\/png/);
        assert.ok(png.buf.equals(iconBytes(touch)), "/assets/logo-72.png is Shared's app icon");
        for (const r of [svg, png]) {
            assert.ok(!/immutable/.test(r.cache), 'an unversioned address is never kept for good');
            assert.strictEqual(r.cors, '*');
            assert.strictEqual(r.corp, 'cross-origin', 'other sites may draw it');
        }

        // FedCM: the browser's sign-in dialog shows the family's app icon at its revision, the maskable tile (the
        // browser may draw it in a circle), and an account without a picture gets the same icon.
        const cfg = JSON.parse((await get('/fedcm/config.json')).buf.toString());
        const masked = (size) => appIcons.url('network', size, { maskable: true });
        assert.deepStrictEqual(cfg.branding.icons.map((i) => [new URL(i.url).pathname + new URL(i.url).search, i.size]), [[masked(192), 192], [masked(512), 512]]);
        for (const i of cfg.branding.icons) {
            assert.ok(rev(i.url) && !i.url.includes('/assets/'), `${i.url}: versioned, not a local copy`);
            const res = await get(new URL(i.url).pathname + new URL(i.url).search);
            assert.strictEqual(res.status, 200, i.url);
            assert.ok(res.buf.equals(iconBytes(masked(i.size))), `${i.url}: Shared's bytes`);
            assert.match(res.cache, /immutable/);
        }
        assert.strictEqual(fedcm.accountOf({ id: 3, username: 'nopic' }, 'https://openvibe.network').picture, `https://openvibe.network${masked(192)}`);
    } finally { await srv.stop(); }

    // The family check: a family.json (OpenVibe.Design /brand/family.json) that lists the same revisions passes; an
    // old icon or a missing font is named.
    const listed = { 'openvibe-app-icon-512.png': rev(appIcons.url('network', 512)), 'ov-brand.woff2': rev(serve.url('ov-brand.woff2')) };
    const family = { family: 'openvibe-brand', version: 'abcdef0123', shared: '4.490.0', files: [
        { name: 'openvibe-mark.svg', kind: 'mark', rev: '0123456789' },
        ...Object.entries(listed).map(([name, r]) => ({ name, kind: name.endsWith('.png') ? 'icon' : 'font', rev: r })),
    ] };
    const same = brand.check(family);
    assert.strictEqual(same.ok, true);
    assert.deepStrictEqual(same.checked.map((c) => c.name).sort(), Object.keys(listed).sort());
    const old = brand.check({ ...family, files: family.files.filter((f) => f.kind !== 'font').map((f) => (f.kind === 'icon' ? { ...f, rev: '0000000000' } : f)) });
    assert.strictEqual(old.ok, false);
    assert.deepStrictEqual(old.checked.filter((c) => !c.ok).map((c) => [c.name, c.listed]), [['openvibe-app-icon-512.png', '0000000000'], ['ov-brand.woff2', null]]);
    assert.throws(() => brand.check({ files: [] }), /not an OpenVibe brand family/);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-brand-family-'));
    const script = path.join(__dirname, '..', 'scripts', 'brand-family-check.js');
    const run = (fam) => {
        const file = path.join(dir, 'family.json');
        fs.writeFileSync(file, JSON.stringify(fam));
        try { return { code: 0, out: execFileSync(process.execPath, [script, file], { encoding: 'utf8' }) }; } catch (err) { return { code: err.status, out: String(err.stdout) }; }
    };
    const good = run(family);
    assert.strictEqual(good.code, 0, good.out);
    assert.match(good.out, /Brand family abcdef0123/);
    const bad = run({ ...family, files: family.files.map((f) => (f.kind === 'icon' ? { ...f, rev: '0000000000' } : f)) });
    assert.strictEqual(bad.code, 1);
    assert.match(bad.out, /DIFF\s+openvibe-app-icon-512\.png/);
    fs.rmSync(dir, { recursive: true, force: true });

    console.log("brand-family: Network's favicon, touch icon, manifest and share card are the family's versioned files");
})().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });   // the boot leaves handles open
