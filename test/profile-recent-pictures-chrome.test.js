'use strict';
// Mounted SSR profile; every picture and failed response is loopback. Use the real theme token sets.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { renderPage } = require('../server/profile/public');
const { avatarUrl } = require('../server/profile/links');
const u = { username: 'sample', display_name: 'Sample Creator', subject_id: 'usr_01JZ0000000000000000000AAA', profile_public: 1, profile_color: '#8844b5', created_at: '2026-11-01' };
const inv = { items: [], showcase: [], total: 0, more: false, badges: [], achievements: { total: 0, games: [] } };
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('profile-recent-pictures-chrome: skipped (no Chrome)'); process.exit(0); }
let beforeRenderer = null;
if (process.env.OV_PROFILE_BASE_SOURCE) {
    const filename = require.resolve('../server/profile/public');
    const m = new module.constructor(filename, module);
    m.filename = filename;
    m.paths = module.paths;
    m._compile(fs.readFileSync(process.env.OV_PROFILE_BASE_SOURCE, 'utf8'), filename);
    beforeRenderer = m.exports.renderPage;
}

const rect = `(() => { const a=document.querySelector('[aria-labelledby="pf-recent"] .pf-place-t').getBoundingClientRect();return [a.x,a.y,a.width,a.height].map(x=>Math.round(x*10)/10) })()`;
const inspect = `(() => {
    const slot=document.querySelector('[aria-labelledby="pf-recent"] .pf-recent-pic'), img=slot?.querySelector('img'), mark=slot?.querySelector('.pf-place-i');
    return { before:window.initialText, after:${rect}, ready:slot?.classList.contains('is-ready'), avatar:slot?.classList.contains('is-avatar'),
        source:img?.getAttribute('src') || null, mark:mark && getComputedStyle(mark).visibility, bg:slot && getComputedStyle(slot).backgroundColor,
        doc:document.documentElement.scrollWidth, client:document.documentElement.clientWidth, card:slot?.parentElement.getBoundingClientRect().height,
        theme:getComputedStyle(document.documentElement).getPropertyValue('--bg-primary').trim() };
})()`;
const requests = new Map();
const colors = { recording: '#16806a', later: '#3763ab', cover: '#7d4baf', avatar: '#ad6740', black: '#000000', hero: '#ad6740' };
function image(color) { return `<svg xmlns="http://www.w3.org/2000/svg" width="192" height="108"><rect width="192" height="108" fill="${color}"/></svg>`; }
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Cache-Control', 'no-store');
    if (url.pathname === '/js/profile-pictures.js') {
        res.setHeader('Content-Type', 'text/javascript'); return res.end(fs.readFileSync(path.join(__dirname, '../public/js/profile-pictures.js')));
    }
    if (url.pathname.startsWith('/fixture/')) {
        const name = url.pathname.slice('/fixture/'.length), token = url.searchParams.get('token'), mode = url.searchParams.get('mode');
        if (token && name !== 'hero') requests.get(token)?.push(name);
        if (name === mode || name === 'black' || name === 'hero') {
            res.setHeader('Content-Type', 'image/svg+xml'); return res.end(image(colors[name]));
        }
        res.writeHead(404); return res.end();
    }
    if (url.pathname !== '/profile') { res.writeHead(404); return res.end(); }
    const mode = url.searchParams.get('mode'), token = url.searchParams.get('token'), theme = url.searchParams.get('theme');
    const candidate = name => `/fixture/${name}?mode=${mode}&token=${token}`;
    const recent = [{ kind: 'stream', title: 'Five people watched a stream live', url: 'https://openvibe.live/replay/9',
        picture: candidate('black'), streamId: '9', laterPicture: candidate('later'), site: 'Live', at: '2026-12-26T12:00:00Z' }];
    const places = { recentPictures: { recordings: { 9: candidate('recording') }, cover: candidate('cover') } };
    const old = url.searchParams.has('before');
    const render = old ? beforeRenderer : renderPage;
    const vars = BUILTIN_THEMES.find(t => t.slug === theme).variables;
    const style = `<style id="fixture-theme">:root{${Object.entries(vars).map(([k,v])=>k+':'+v).join(';')}}</style>`;
    let body = render(u, inv, 'https://openvibe.network', places, null, recent, { track: false, now: Date.parse('2026-12-26') });
    // Same real markup and CSS, with the selected real theme applied locally after the SSR CSS.
    body = body.replace('</head>', style + '</head>').replaceAll(avatarUrl(u, 64), candidate('avatar').replaceAll('&','&amp;'))
        .replaceAll(avatarUrl(u, 160), candidate('hero').replaceAll('&','&amp;'))
        .replace('</body>', `<script>window.initialText=${rect};</script></body>`);
    res.setHeader('Content-Type', 'text/html');
    res.setHeader('Content-Security-Policy', "default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'none'");
    res.end(body);
});

(async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-profile-pictures-'));
    let browser;
    try {
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        const base = 'http://127.0.0.1:' + server.address().port;
        browser = await h.launch({ tmpDir });
        for (const [width, theme, mode] of [...[390, 1280].flatMap(w => ['paper','vibe'].map(t => [w,t,'none'])), ...['recording','later','cover','avatar'].map(m => [390,'paper',m])]) {
            const token = `${width}-${theme}-${mode}`;
            requests.set(token, []);
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 844 });
            try {
                await page.goto(`${base}/profile?mode=${mode}&theme=${theme}&token=${token}`);
                const result = await h.eventually(async () => {
                    const r = await page.evaluate(inspect);
                    if (mode === 'none') assert.equal(r.source, null, 'all failed: no image element remains');
                    else { assert.equal(r.ready, true); assert.ok(r.source.includes('/fixture/' + mode)); }
                    return r;
                });
                assert.deepEqual(result.before, result.after, token + ': text does not jump');
                assert.equal(result.doc, result.client, token + ': no horizontal scroll');
                assert.ok(result.card >= 44, token + ': usable link target');
                assert.equal(result.theme, BUILTIN_THEMES.find(t => t.slug === theme).variables['--bg-primary']);
                if (mode === 'none') {
                    assert.equal(result.mark, 'visible');
                    assert.equal(result.bg, 'rgba(0, 0, 0, 0)', 'no empty dark box');
                } else assert.equal(result.avatar, mode === 'avatar');
                const order = ['recording','later','cover','avatar'];
                assert.deepEqual(requests.get(token), mode === 'none' ? order : order.slice(0, order.indexOf(mode)+1), token + ': only try candidates through the first success');
                if (process.env.OV_PROFILE_SHOTS && mode === 'none' && ((width === 390 && theme === 'paper') || (width === 1280 && theme === 'vibe'))) {
                    const shot = await page.send('Page.captureScreenshot', { format: 'png' });
                    fs.writeFileSync(path.join(process.env.OV_PROFILE_SHOTS, `after-${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
                    if (beforeRenderer) {
                        await page.goto(`${base}/profile?before=1&mode=none&theme=${theme}&token=before-${token}`);
                        await h.eventually(async () => assert.ok(await page.evaluate('document.querySelector(\'[aria-labelledby="pf-recent"] img\')?.naturalWidth>0')));
                        const old = await page.send('Page.captureScreenshot', { format: 'png' });
                        fs.writeFileSync(path.join(process.env.OV_PROFILE_SHOTS, `before-${width}-${theme}.png`), Buffer.from(old.data, 'base64'));
                    }
                }
                console.log('profile recent pictures:', token, 'stable text,', mode === 'none' ? 'visible mark and no box' : 'correct picture');
            } finally { await page.close(); await context.dispose(); }
        }
    } finally {
        if (browser) await browser.close();
        await new Promise(ok => server.close(ok));
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch(e => { console.error(e); process.exitCode = 1; });
