'use strict';
// Plan 148 (ring rules, shared-chrome): on 2026-10-10 the owner's phone showed the ring icons in this home's Tools
// section unpainted while scrolling. Headless Chrome never showed it; the failing parts were CSS transforms on the SVG's
// own children, set off by a thumb's sticky :hover. Shared checks its own fixture; this walks Network's real page: the
// real server, a real signed-in account, the Tools section drawn from the Tools catalog's own names and icons, and
// every stylesheet that arrives late for a signed-in person (the bar's navbar.css, ov-icons.css, ov-glyphs.css,
// ov-fx.css, dock.css and the rest) loaded before anything is judged.
// On a 390 px touch screen (coarse, cannot hover) in dark and light: a thumb taps a tool chip and a family card (both
// stay :hover), then a finger scrolls from on top of a ring. After the tap, part way through the scroll and after it,
// nothing inside a Tools ring has a CSS transform, a moved origin or a transform animation, a hovered ring is not lifted,
// no ring draws the generic "V" or an empty glyph, and every ring in view paints its glyph. A mouse at 1280 px still
// lifts the whole <svg>, so the coarse-pointer check is real. Headless paint is not a phone's GPU: after a ring change,
// still ask the owner to look on the phone.
const assert = require('node:assert/strict');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const icons = require('openvibe-shared/icons');
const { bootServer, freePort } = require('./helpers/boot-server');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('home-tools-touch-chrome requires Chrome');
    console.log('home-tools-touch-chrome: skipped (no Chrome)');
    process.exit(0);
}

// openvibe.tools/api/catalog.json on 12-23, cut to what the section draws: every family and the popular tools.
const fam = (id, name, icon, url, path) => ({ id, name, tagline: name, description: name, icon, url, path });
const tool = (id, family, name, icon, url) => ({ id, family, name, tagline: name, description: name, icon, keywords: [], hosts: { canonical: new URL(url).host, short: '', aliases: [], mirrors: [] }, url });
const CATALOG = {
    updated: '2026-12-23T00:00:00.000Z',
    families: [
        fam('net', 'Network Tools', 'network', 'https://net.openvibe.tools/', '/network-tools'), fam('dev', 'Developer Tools', 'code', 'https://dev.openvibe.tools/', '/developer-tools'),
        fam('codes', 'Barcode & QR Tools', 'barcode', 'https://barcodes.openvibe.tools/', '/barcode-tools'), fam('img', 'Image Tools', 'image', 'https://img.openvibe.tools/', '/image-tools'),
        fam('audio', 'Audio Tools', 'audio', 'https://audio.openvibe.tools/', '/audio-tools'), fam('docs', 'PDF & Document Tools', 'pdf', 'https://docs.openvibe.tools/', '/pdf-tools'),
        fam('text', 'Text & Logo Tools', 'text', 'https://text.openvibe.tools/', '/text-tools'), fam('media', 'Video Tools (YouTube)', 'youtube', 'https://openvibe.tools/video-tools', '/video-tools'),
        fam('places', 'Maps & Food', 'map', 'https://openvibe.tools/maps-and-food', '/maps-and-food'), fam('pastes', 'Pastes', 'paste', 'https://openvibe.community/', null),
    ],
    tools: [
        tool('regex', 'dev', 'Regex Tester', 'code', 'https://regex.openvibe.tools/'), tool('whois', 'net', 'Whois Lookup', 'whois', 'https://whois.openvibe.tools/'),
        tool('dns', 'net', 'DNS Lookup', 'dns', 'https://dns.openvibe.tools/'), tool('ssl', 'net', 'SSL Certificate Checker', 'ssl', 'https://ssl.openvibe.tools/'),
        tool('convert', 'img', 'Image Converter', 'image', 'https://convert.openvibe.tools/'), tool('compress', 'img', 'Image Compressor', 'image', 'https://compress.openvibe.tools/'),
        tool('mp3', 'audio', 'MP3 Converter', 'audio', 'https://mp3.openvibe.tools/'), tool('mergepdf', 'docs', 'Merge PDF', 'pdf', 'https://mergepdf.openvibe.tools/'),
        tool('fancy', 'text', 'Fancy Text Generator', 'text', 'https://fancy.openvibe.tools/'), tool('logo', 'text', 'Logo Maker', 'logo', 'https://logo.openvibe.tools/'),
        tool('yt', 'media', 'YouTube Downloader', 'youtube', 'https://youtube-downloader.openvibe.tools/'),
    ],
};
const CHIPS = CATALOG.tools.length, CARDS = CATALOG.families.filter((f) => f.url).length;
// The stylesheets a signed-in visit loads after the page (the bar's own and what it brings), all of them applied
// before any check: the same late rules the 10-10 phone had.
const LATE = ['navbar.css', 'ov-icons.css', 'ov-glyphs.css', 'ov-fx.css', 'ov-mark.css', 'dock.css', 'presence.css', 'notification-ui.css', 'bottom.css'];
// The generic glyph a name the kit does not know is drawn with (the bare "V"), as its shapes' path data (the browser
// writes markup back in its own form, so the glyph is compared by its d attributes, not its HTML).
const shapes = (html) => [...html.matchAll(/ d="([^"]+)"/g)].map((m) => m[1]).join('|');
const V = shapes(/class="ovi-glyph">([\s\S]*?)<\/g>/.exec(icons.svg('no-such-icon-148'))[1]);

const RINGS = "#tools .ov-icon > svg";
// Everything inside every Tools ring: a CSS transform, a moved origin or a transform animation is a fault. The glyph
// group's own transform="translate() scale()" attribute is how the ring places its glyph, so an element's computed
// transform may only be what its attribute says. Also: one glyph per ring, not empty, and not the generic V.
const INSIDE = `(() => {
    const bad = [];
    const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 1e-3);
    const nums = (t) => (t === 'none' ? [1, 0, 0, 1, 0, 0] : (t.match(/-?[\\d.]+(e-?\\d+)?/g) || []).map(Number));
    const rings = [...document.querySelectorAll(${JSON.stringify(RINGS)})];
    for (const svg of rings) {
        const name = svg.parentElement.getAttribute('data-icon');
        const glyphs = svg.querySelectorAll('.ovi-glyph');
        if (glyphs.length !== 1 || !glyphs[0].querySelector('path[d]:not([d=""]), circle, rect, polygon, polyline, line, ellipse')) bad.push(name + ' has no glyph');
        else if ([...glyphs[0].querySelectorAll('[d]')].map((e) => e.getAttribute('d')).join('|') === ${JSON.stringify(V)}) bad.push(name + ' draws the generic V');
        for (const el of svg.querySelectorAll('*')) {
            const cs = getComputedStyle(el);
            const list = el.transform && el.transform.baseVal;
            const m = list && list.numberOfItems ? list.consolidate().matrix : null;
            const want = m ? [m.a, m.b, m.c, m.d, m.e, m.f] : [1, 0, 0, 1, 0, 0];
            const tag = name + ' ' + el.tagName + (el.getAttribute('class') ? '.' + el.getAttribute('class').replace(/ /g, '.') : '');
            if (!near(nums(cs.transform), want)) bad.push(tag + ' transform ' + cs.transform);
            if (cs.rotate !== 'none' || cs.scale !== 'none' || cs.translate !== 'none') bad.push(tag + ' ' + [cs.rotate, cs.scale, cs.translate].join('/'));
            if (cs.transformOrigin !== '0px 0px') bad.push(tag + ' transform-origin ' + cs.transformOrigin);
        }
    }
    for (const a of document.getAnimations()) {
        const t = a.effect && a.effect.target;
        if (!t || !t.closest || !t.closest('#tools .ov-icon svg') || t.tagName.toLowerCase() === 'svg') continue;
        const props = a.effect.getKeyframes().flatMap((k) => Object.keys(k));
        if (props.some((p) => /^(transform|rotate|scale|translate|transformOrigin|transformBox)$/.test(p))) bad.push(t.tagName + ' animates ' + props.join(','));
    }
    return { rings: rings.length, chips: document.querySelectorAll('#tools .home-chips .ov-icon > svg').length, cards: document.querySelectorAll('#tools a.sc-card .ov-icon > svg').length, bad };
})()`;
// The late sheets: which have been applied, and whether any stylesheet link is still on its way.
const SHEETS = `(() => ({
    have: [...document.styleSheets].map((s) => (s.href || '').split('?')[0].split('/').pop()).filter(Boolean),
    pending: [...document.querySelectorAll('link[rel=stylesheet]')].filter((l) => !l.sheet).map((l) => l.href),
    signedIn: !!(window.OpenVibeNavbar && OpenVibeNavbar.session && OpenVibeNavbar.session.user),
    mode: document.documentElement.getAttribute('data-theme-mode') || '',
}))()`;
// A hover's transitions run to their end, so what is read is where the hover leaves things (no waiting on a clock).
const SETTLE = 'document.getAnimations().filter((a) => a instanceof CSSTransition).forEach((a) => a.finish()), true';
const centre = (selector, i) => `(() => { const e = document.querySelectorAll(${JSON.stringify(selector)})[${i}]; e.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = e.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`;
// The Tools section is in a block far below the first screen (its place kept), opened as the reader gets near it.
const NEAR_TOOLS = "new Promise((done) => { const t = document.querySelector('#tools'); (t.closest('[data-ov-fold]') || t).scrollIntoView({ block: 'start', behavior: 'instant' }); if (window.OVFold) OVFold.opened(t).then(() => done(true)); else done(true); })";
const frame = (p) => p.evaluate('new Promise((r) => requestAnimationFrame(() => r(true)))');

// Painted: each Tools ring in view (and not under the bar), shot with its glyph and again with the glyphs hidden, must
// differ where the glyph is. With `must`, the ring under that point (the hovered one) has to be among them.
async function painted(p, label, must, min) {
    const boxes = await p.evaluate(`[...document.querySelectorAll(${JSON.stringify(RINGS)})].map((s) => [s, s.getBoundingClientRect()])
        .filter(([s, b]) => b.width > 0 && b.top >= 0 && b.bottom <= innerHeight && s.parentElement.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)))
        .map(([, b]) => [b.left, b.top, b.width, b.height].map(Math.round))`);
    assert.ok(boxes.length >= min, `${label}: Tools rings in view (${boxes.length})`);
    if (must) assert.ok(boxes.some(([l, t, w, hh]) => must.x >= l && must.x <= l + w && must.y >= t && must.y <= t + hh), `${label}: the hovered ring is in view`);
    const shot = async () => (await p.send('Page.captureScreenshot', { format: 'png' })).data;
    // Two still pictures: everything that moves on the page held, so only the glyphs differ between them.
    await p.evaluate('document.getAnimations().forEach((a) => a.pause()), true');
    const withGlyph = await shot();
    await p.evaluate(`document.querySelectorAll('#tools .ov-icon .ovi-glyph').forEach((g) => g.style.setProperty('visibility', 'hidden')), true`);
    const without = await shot();
    await p.evaluate(`document.querySelectorAll('#tools .ov-icon .ovi-glyph').forEach((g) => g.style.removeProperty('visibility')), document.getAnimations().forEach((a) => a.play()), true`);
    const ink = await p.evaluate(`(async () => {
        const load = async (d) => { const i = new Image(); i.src = 'data:image/png;base64,' + d; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const x = c.getContext('2d', { willReadFrequently: true }); x.drawImage(i, 0, 0); return x; };
        const a = await load(${JSON.stringify(withGlyph)}), b = await load(${JSON.stringify(without)});
        return ${JSON.stringify(boxes)}.map(([l, t, w, hh]) => { const pa = a.getImageData(l, t, w, hh).data, pb = b.getImageData(l, t, w, hh).data; let n = 0;
            for (let k = 0; k < pa.length; k += 4) if (Math.abs(pa[k] - pb[k]) + Math.abs(pa[k + 1] - pb[k + 1]) + Math.abs(pa[k + 2] - pb[k + 2]) > 60) n++;
            return n; });
    })()`);
    if (process.env.OV_ICON_INK) console.log(label, boxes.map((b) => b[2]).join(','), ink.join(','));
    // A 22 px chip ring's glyph covers about 40 pixels, a 40 px card's about 120: a quarter of that is a ring not painted.
    assert.deepEqual(boxes.map((b, i) => [i, b[2], ink[i]]).filter(([, w, n]) => n < Math.max(10, w * w / 50)), [], `${label}: every Tools ring in view paints its glyph (pixels per ring: ${ink.join(',')})`);
}

// The tap's highlight (not the icon) has faded once two pictures of the tapped link, a frame apart, are the same.
async function still(p, label, [selector, i]) {
    const clip = await p.evaluate(`(() => { const r = document.querySelectorAll(${JSON.stringify(selector)})[${i}].getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height, scale: 1 }; })()`);
    const shot = async () => (await p.send('Page.captureScreenshot', { format: 'png', clip })).data;
    let last = await shot();
    await h.eventually(async () => { await frame(p); const now = await shot(); const same = now === last; last = now; assert.ok(same, `${label}: the tapped link is still`); }, { timeout: 5000 });
}

async function tap(p, at, label, link) {
    const taps = await p.evaluate('window.__taps || 0');
    await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
    await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await h.eventually(async () => assert.ok(await p.evaluate(`(window.__taps || 0) > ${taps}`), `${label}: the tap reached the link`));
    await h.eventually(async () => assert.equal(await p.evaluate(`document.querySelectorAll(${JSON.stringify(link[0])})[${link[1]}].matches(':hover')`), true, `${label}: the tapped link stays hovered (a phone's sticky hover)`));
    await p.evaluate(SETTLE);
    await still(p, label, link);
}

async function phone(b, base, token, mode) {
    const ctx = await b.newContext();
    const p = await h.openPage(b, ctx, { width: 390, height: 844, block: ['https://*'] });
    try {
        if (mode === 'light') await p.send('Network.setCookie', { name: 'ov_theme_id', value: 'daylight', url: base });
        // Signed in as the account made above (the page reads ov_token), and the Tools links counted, not followed.
        await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_token', ${JSON.stringify(token)});
            document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('#tools a[href^="https:"]')) { e.preventDefault(); window.__taps = (window.__taps || 0) + 1; } }, true);
            const json = Response.prototype.json;
            Response.prototype.json = function () { const me = /[/]api[/]auth[/]me$/.test(this.url); return json.call(this).then((v) => { if (me) setTimeout(() => { window.__meRead = true; }); return v; }); };` });
        // A phone on a slow line: the big navbar.js is still on its way when the small sign-in answer is back and read
        // (the page parsed, its deferred scripts not yet run). The bar must still start, and its late styles arrive.
        await p.send('Fetch.enable', { patterns: [{ urlPattern: '*/shared/navbar.js*', requestStage: 'Request' }] });
        const held = [];
        p.on('Fetch.requestPaused', (e) => {
            const job = (async () => {
                try { await h.eventually(async () => assert.equal(await p.evaluate('window.__meRead === true && document.readyState'), 'interactive', `${mode}: the sign-in answer is read while navbar.js is on its way`), { timeout: 8000 }); }
                finally { await p.send('Fetch.continueRequest', { requestId: e.requestId }); }
            })();
            job.catch(() => {});   // awaited below, after the page has loaded
            held.push(job);
        });
        await p.goto(`${base}/`, { maxMs: 20000 });
        assert.equal(held.length, 1, `${mode}: navbar.js was held once`);
        await held[0];
        assert.equal(p.state.doc && p.state.doc.status, 200, `${mode}: the real home answers`);
        assert.deepEqual(await p.evaluate("[matchMedia('(pointer: coarse)').matches, matchMedia('(hover: hover)').matches]"), [true, false], `${mode}: a touch screen that cannot hover`);
        await h.eventually(async () => {
            const s = await p.evaluate(SHEETS);
            assert.equal(s.signedIn, true, `${mode}: the bar has the signed-in account`);
            assert.deepEqual(LATE.filter((f) => !s.have.includes(f)), [], `${mode}: every late signed-in stylesheet is applied`);
            assert.deepEqual(s.pending, [], `${mode}: no stylesheet still loading`);
            assert.equal(s.mode, mode, `${mode}: the page is in the ${mode} theme`);
        }, { timeout: 15000 });
        // The Tools section is far below the first screen: folded on a fresh visit (server/home/render.js FOLD_FIRST) until
        // the reader gets near it, as a reader does here (its block keeps its place folded).
        await p.evaluate(NEAR_TOOLS);
        let r = await p.evaluate(INSIDE);
        assert.equal(r.chips, CHIPS, `${mode}: a ring for every popular tool`);
        assert.deepEqual(r.bad, [], `${mode}, once the late styles are in: every Tools ring is a real glyph with nothing inside transformed`);

        // Every kind of tool: a thumb opens the fold, so the family cards are on the page as a visitor sees them.
        const fold = await p.evaluate(centre('#tools details.home-fold > summary', 0));
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [fold] });
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await h.eventually(async () => assert.equal(await p.evaluate("document.querySelector('#tools details.home-fold').open"), true, `${mode}: the fold opens on a tap`));
        await h.eventually(async () => assert.equal((await p.evaluate(INSIDE)).cards, CARDS, `${mode}: a ring for every tool family`));

        // A thumb taps the second tool chip, on its ring: the link stays :hover.
        const chip = await p.evaluate(centre('#tools .home-chips .ov-icon', 1));
        await tap(p, chip, `${mode} chip`, ['#tools .home-chips a', 1]);
        const lift = await p.evaluate("getComputedStyle(document.querySelectorAll('#tools .home-chips .ov-icon > svg')[1]).transform");
        assert.equal(lift, 'none', `${mode}: a sticky hover does not lift the chip's ring on a coarse pointer`);
        assert.deepEqual((await p.evaluate(INSIDE)).bad, [], `${mode}, after the tap: nothing inside a Tools ring is transformed`);
        await painted(p, `${mode}, the tapped chip under its sticky hover`, chip, 4);

        // A finger scrolls the page from on top of that ring, checked part way and after it comes to rest.
        const y0 = await p.evaluate('scrollY');
        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [chip] });
        for (let i = 1; i <= 16; i++) {
            await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: chip.x, y: Math.max(8, Math.round(chip.y - 360 * i / 16)) }] });
            await frame(p);
            if (i === 8) assert.deepEqual((await p.evaluate(INSIDE)).bad, [], `${mode}, while scrolling: nothing inside a Tools ring is transformed`);
        }
        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await h.eventually(async () => {
            const [a, z] = await p.evaluate('(async () => { const y = scrollY; for (let i = 0; i < 6; i++) await new Promise((r) => requestAnimationFrame(r)); return [y, scrollY]; })()');
            assert.ok(z > y0 + 150 && z === a, `${mode}: the finger scrolled the page and it came to rest (${y0} → ${a} → ${z})`);
        }, { timeout: 5000 });
        assert.deepEqual((await p.evaluate(INSIDE)).bad, [], `${mode}, after scrolling: nothing inside a Tools ring is transformed`);
        await painted(p, `${mode}, after the sticky hover and the scroll`, null, 3);

        // A thumb taps a family card on its ring: the ring is not lifted and nothing inside it moves.
        const card = await p.evaluate(centre('#tools a.sc-card .ov-icon', 1));
        await tap(p, card, `${mode} card`, ['#tools a.sc-card', 1]);
        // A card's ring is drawn larger as a whole (showcase.css .sc-ic .sc-ovi svg, scale 1.45): the tapped one must
        // look exactly like the first card's, which nobody touched.
        const [rest, hovered] = await p.evaluate("[...document.querySelectorAll('#tools a.sc-card .ov-icon > svg')].slice(0, 2).map((s) => getComputedStyle(s).transform)");
        assert.equal(hovered, rest, `${mode}: a sticky hover does not lift a family card's ring`);
        assert.deepEqual((await p.evaluate(INSIDE)).bad, [], `${mode}, after tapping a card: nothing inside a Tools ring is transformed`);
        await painted(p, `${mode}, the tapped card under its sticky hover`, card, 2);
        // Anything that arrived during the taps and the scroll is applied and changed none of it.
        assert.deepEqual((await p.evaluate(SHEETS)).pending, [], `${mode}: no stylesheet still loading at the end`);
        assert.deepEqual((await p.evaluate(INSIDE)).bad, [], `${mode}, at the end: nothing inside a Tools ring is transformed`);
    } finally { await p.close(); await ctx.dispose(); }
}

async function desktop(b, base, token) {
    const ctx = await b.newContext();
    const d = await h.openPage(b, ctx, { width: 1280, height: 900, block: ['https://*'] });
    try {
        await d.send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('ov_token', ${JSON.stringify(token)});` });
        await d.goto(`${base}/`, { maxMs: 20000 });
        await h.eventually(async () => {
            const s = await d.evaluate(SHEETS);
            assert.ok(s.signedIn && LATE.every((f) => s.have.includes(f)) && !s.pending.length, 'desktop: signed in with every late stylesheet applied');
        }, { timeout: 15000 });
        assert.equal(await d.evaluate("matchMedia('(hover: hover)').matches"), true, 'desktop: a mouse that hovers');
        await d.evaluate(NEAR_TOOLS);
        const m = await d.evaluate(centre('#tools .home-chips .ov-icon', 1));
        await d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: m.x, y: m.y });
        await h.eventually(async () => {
            await d.evaluate(SETTLE);
            assert.match(await d.evaluate("getComputedStyle(document.querySelectorAll('#tools .home-chips .ov-icon > svg')[1]).transform"), /^matrix\(1\.0[1-6]/, 'desktop: a mouse hover lifts the whole ring');
        }, { timeout: 3000 });
        assert.deepEqual((await d.evaluate(INSIDE)).bad, [], 'desktop: a mouse hover moves nothing inside the ring');
    } finally { await d.close(); await ctx.dispose(); }
}

(async () => {
    const catalog = http.createServer((req, res) => {
        if (req.url !== '/api/catalog.json') { res.statusCode = 404; return res.end('{}'); }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(CATALOG));
    });
    const catalogPort = await freePort();
    await new Promise((resolve) => catalog.listen(catalogPort, '127.0.0.1', resolve));
    let srv, b, primary = null;
    try {
        // In this process (its own test database), so the account below can be made: sign-up is closed by default.
        srv = await bootServer({ env: { OV_TOOLS_INTERNAL_URL: `http://127.0.0.1:${catalogPort}` } });
        await srv.app.locals.db.prepare("INSERT INTO site_settings (key, value, type) VALUES ('registration_open', 'true', 'boolean') ON CONFLICT (key) DO UPDATE SET value = 'true'").run();
        const base = srv.base;
        // The boot-time catalog refresh can land after /api/health: wait for the section to name the catalog's tools.
        await h.eventually(async () => assert.match(await (await fetch(`${base}/`)).text(), /11 tools that just open/, 'the home drew the local Tools catalog'), { timeout: 30000, every: 250 });
        const made = await fetch(`${base}/api/auth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ToolsTapper', password: 'fixture-password-148' }) });
        const body = await made.json();
        assert.equal(made.status, 201, 'a real account: ' + JSON.stringify(body).slice(0, 200));
        // Headless Chrome has no hovering pointer of its own: give it a desktop's mouse, so the phone is coarse and
        // unable to hover only because its touch screen says so (as a real phone is), and the desktop can hover.
        b = await h.launch({ tmpDir: process.env.TMPDIR, args: ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'] });
        for (const mode of ['dark', 'light']) {
            await phone(b, base, body.token, mode);
            console.log(`home-tools-touch-chrome: 390px ${mode}, signed in with the late styles: a tapped chip and card stay unlifted, nothing inside a ring moves through a finger scroll, every ring painted`);
        }
        await desktop(b, base, body.token);
        console.log('home-tools-touch-chrome: 1280px mouse: hover still lifts the whole ring, nothing inside it');
    } catch (e) { primary = e; }
    const cleanup = [];
    if (b) { try { await b.close(); } catch (e) { cleanup.push(e); } }
    if (srv && srv.stop) { try { await srv.stop(); } catch (e) { cleanup.push(e); } }
    try { await new Promise((resolve) => catalog.close(resolve)); } catch (e) { cleanup.push(e); }
    if (primary) { for (const e of cleanup) console.error('home-tools-touch-chrome: cleanup failed:', e); throw primary; }
    if (cleanup.length) throw cleanup[0];
})().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
