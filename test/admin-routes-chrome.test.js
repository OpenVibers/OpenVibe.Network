'use strict';
/**
 * Admin → Routes in Chrome (plan routes 12-22, R5): the real admin page, its scripts and styles, with made-up answers
 * only, at 1280 and 390 px, dark and light. Routes answer here, so the tab is listed; nothing scrolls sideways; every
 * press in the section is at least 44 px; the cards take the theme's tokens, so the light look is light; and a drag
 * by the handle (a mouse on a computer, a finger on a phone) saves the new order with the revision the page read.
 *   ov test test/admin-routes-chrome.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('admin-routes-chrome: skipped (no Chrome; set CHROME_BIN)'); process.exit(0); }
const pub = path.join(__dirname, '..', 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));

const ROUTE = { name: 'relay.example-with-a-rather-long-name', title: 'Relay example, chat and control for the whole of the weekend show', project: null,
    allow: [{ host: 'chat.relay.example', ports: [443, 8443] }, { host: '*.control.relay.example', ports: [443] }], kind: 'tunnel', strategy: 'failover',
    when_none: 'wait', official_only: true, caps: {}, enabled: true, revision: 5, updated_at: '2027-01-02T10:00:00.000Z',
    paused: { code: 'refused', reason: 'Too many connections from this address in the last ten minutes, try again later', status: 429, location: 'ov-node-01', at: '2027-01-02T10:00:00.000Z' },
    locations: [{ id: 'ov-node-01', kind: 'node', label: 'official', region: 'eu-central', state: 'refused', breaker_until: null, connect_ms: 41 },
        { id: 'community-berlin-3', kind: 'node', label: 'community', region: 'eu-central', state: 'slow', breaker_until: '2027-01-02T10:05:00.000Z', connect_ms: 380, drain: true },
        { id: 'direct', kind: 'direct', label: 'official', region: 'here', state: 'ok', breaker_until: null, connect_ms: null }] };
const LOCS = ROUTE.locations.map((l, i) => ({ id: l.id, kind: l.kind, ...(l.kind === 'node' ? { node_id: `lnk_${i}` } : {}), label: l.label, region: l.region, caps: {},
    drain: !!l.drain, enabled: true, revision: 1 }));
const puts = [];
const answer = (p) => {
    if (p === '/api/auth/me') return { user: { id: 1, username: 'fixtureonly', role: 'admin', is_owner: true, display_name: 'Fixtureonly' } };
    if (p === '/api/v1/admin/routes') return { routes: [ROUTE] };
    if (p === '/api/v1/admin/route-locations') return { locations: LOCS };
    return {};
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => { puts.push([req.method, u.pathname, JSON.parse(body || '{}')]); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); });
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(answer(u.pathname)));
    }
    if (u.pathname.startsWith('/admin')) {
        const html = fs.readFileSync(path.join(pub, 'admin.html'), 'utf8').replace(/<script\b[^>]*\bsrc="https?:\/\/[^"]+"[^>]*><\/script>/g, '');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
    }
    const file = u.pathname.startsWith('/shared/') ? path.join(shared, u.pathname.slice(8)) : path.join(pub, u.pathname);
    if ((!file.startsWith(pub + path.sep) && !file.startsWith(shared + path.sep)) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(204); return res.end(); }
    const type = { js: 'application/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', woff2: 'font/woff2' }[path.extname(file).slice(1)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(fs.readFileSync(file));
});
// A light theme as the theme loader paints one: its variables on the root, and its mode.
const LIGHT = "(()=>{const r=document.documentElement;r.setAttribute('data-theme-mode','light');for(const [k,v] of Object.entries({'--bg':'#f6f7fb','--bg-secondary':'#eef0f6','--bg-card':'#ffffff','--text':'#15171c','--text-secondary':'#3c4150','--text-muted':'#5b6275','--border':'#d5d9e3','--bg-primary':'#f6f7fb','--bg-tertiary':'#e6e9f1','--bg-hover':'#eceef4','--bg-input':'#ffffff','--text-primary':'#15171c'}))r.style.setProperty(k,v);})()";
const LOOK = `(()=>{const sec=document.getElementById('sec-routes'), item=sec.querySelector('.rt-pool-item'), small=sec.querySelector('.rt-loc small');
    const presses=[...sec.querySelectorAll('button, .rt-switch')].filter((b)=>b.getClientRects().length).map((b)=>{const r=b.getBoundingClientRect();return [b.getAttribute('aria-label')||b.textContent.trim(), Math.round(r.width), Math.round(r.height), r.right<=innerWidth+1];});
    return {sideways:document.documentElement.scrollWidth>innerWidth+1, inner:sec.scrollWidth>sec.clientWidth+1, listed:!document.getElementById('routes-tab-btn').hidden,
        open:sec.classList.contains('active'), cards:sec.querySelectorAll('.rt-route').length, resume:!!sec.querySelector('[data-rt-act="resume"]'),
        small:presses.filter((p)=>p[1]<44||p[2]<44||!p[3]), presses:presses.length, selects:sec.querySelectorAll('select').length,
        bg:getComputedStyle(item).backgroundColor, muted:getComputedStyle(small).color, text:getComputedStyle(sec.querySelector('.rt-reason')).color};})()`;

const FORM = `(()=>{const sec=document.getElementById('sec-routes'), f=sec.querySelector('[data-rt-form]');
    const presses=f?[...f.querySelectorAll('button, .rt-switch, .ov-choice, input:not([type=checkbox]):not([type=radio])')].filter((b)=>b.getClientRects().length).map((b)=>{const r=b.getBoundingClientRect();return [b.getAttribute('aria-label')||b.name||b.textContent.trim().slice(0,30), Math.round(r.width), Math.round(r.height), r.right<=innerWidth+1];}):[];
    return {open:!!f, sideways:document.documentElement.scrollWidth>innerWidth+1, inner:sec.scrollWidth>sec.clientWidth+1, selects:sec.querySelectorAll('select').length,
        small:presses.filter((p)=>p[1]<44||p[2]<44||!p[3]), narrow:f?[...f.querySelectorAll('.ov-choice-body, .rt-loc')].filter((b)=>b.getBoundingClientRect().width<120).length:-1, fields:f?f.querySelectorAll('input.ov-input').length:0,
        weights:f?[...f.querySelectorAll('[data-rt-weight]')].filter((w)=>w.getClientRects().length).length:0, on:f?f.querySelectorAll('[name="loc"]:checked').length:0, bg:f?getComputedStyle(f).backgroundColor:''};})()`;

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-admin-routes-'));
    const browser = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--disable-dev-shm-usage', '--disable-gpu'] });
    try {
        const looks = {};
        for (const width of [1280, 390]) for (const theme of ['dark', 'light']) {
            const tag = `${width}px ${theme}`;
            const p = await h.openPage(browser, await browser.newContext(), { width, height: 844, block: ['*://*.openvibe.*/*', '*://cdn.jsdelivr.net/*'] });
            await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
            if (width === 390) await p.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 });
            await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "try{localStorage.setItem('ov_token','fixture-token')}catch{}" });
            await p.send('Page.navigate', { url: origin + '/admin/routes' });
            await h.eventually(async () => assert.ok(await p.evaluate("document.documentElement.dataset.adminBoot==='ready' && !!document.querySelector('#sec-routes .rt-pool-item') && !document.getElementById('routes-tab-btn').hidden")), { timeout: 20000 });
            if (theme === 'light') await p.evaluate(LIGHT);
            const look = looks[tag] = await p.evaluate(LOOK);
            assert.ok(look.listed && look.open && look.cards === 1 && look.resume, tag + ': the tab is listed and open, with the paused route and its Resume: ' + JSON.stringify(look));
            assert.ok(!look.sideways && !look.inner, tag + ': nothing scrolls sideways');
            assert.equal(look.selects, 0, tag + ': no native select');
            assert.ok(look.presses >= 12, tag + ': the handles, steps, actions and switches are there');
            if (width === 390) assert.deepStrictEqual(look.small, [], tag + ': every press is at least 44 px and on the screen');
            if (theme === 'light') assert.deepStrictEqual([look.bg, look.text, look.muted], ['rgb(255, 255, 255)', 'rgb(21, 23, 28)', 'rgb(91, 98, 117)'], tag + ': the theme\u2019s own colours');
            else assert.notStrictEqual(look.bg, 'rgb(255, 255, 255)', tag + ': dark stays dark');

            // A drag by the first handle to below the second location: the new order, with the revision read.
            const at = await p.evaluate(`(()=>{const items=[...document.querySelectorAll('#sec-routes .rt-pool-item')];items[0].scrollIntoView({block:'center'});
                const g=items[0].querySelector('[data-rt-grip]').getBoundingClientRect(), b=items[1].getBoundingClientRect();
                return {x:g.left+g.width/2, y:g.top+g.height/2, to:b.bottom-4};})()`);
            const before = puts.length;
            if (width === 390) {
                await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
                for (const y of [at.y + 20, at.y + 45, at.to]) await p.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x, y }] });
                await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
            } else {
                await p.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: at.x, y: at.y, button: 'left', buttons: 1, clickCount: 1 });
                for (const y of [at.y + 20, at.y + 45, at.to]) await p.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y, button: 'left', buttons: 1 });
                await p.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: at.x, y: at.to, button: 'left', buttons: 0, clickCount: 1 });
            }
            await h.eventually(() => assert.ok(puts.length > before, tag + ': the drag saved'), { timeout: 5000 });
            const [method, where, body] = puts[puts.length - 1];
            assert.deepStrictEqual([method, where, body.expected_revision, body.locations.map((l) => l.id)],
                ['PUT', `/api/v1/admin/routes/${ROUTE.name}`, 5, ['community-berlin-3', 'ov-node-01', 'direct']], tag + ': the new order');

            // New route and Edit (js/admin/route-form.js): the same width, the same 44 px presses, no select; weights
            // show for Shared by weight. OV_SHOTS=<dir> keeps a picture of each form to look at.
            for (const act of ['edit', 'new']) {
                await p.evaluate(`(()=>{const c=document.querySelector('#sec-routes [data-rt-act="form-cancel"]');if(c)c.click();document.querySelector('#sec-routes [data-rt-act="${act}"]').click();
                    const f=document.querySelector('#sec-routes [data-rt-form]');f.querySelector('[name="strategy"][value="spread"]').click();
                    for(const b of [...f.querySelectorAll('[name="loc"]')].slice(0,2))if(!b.checked)b.click();})()`);
                const form = await p.evaluate(FORM);
                assert.ok(form.open && !form.sideways && !form.inner, `${tag} ${act}: the form is open and nothing scrolls sideways: ` + JSON.stringify(form));
                assert.equal(form.selects, 0, `${tag} ${act}: no native select`);
                assert.equal(form.narrow, 0, `${tag} ${act}: every choice's words have room (a stretched input once squeezed them to a letter a line)`);
                assert.ok(form.on >= 2 && form.weights === form.on && form.fields >= 6, `${tag} ${act}: hosts, limits and a weight for each location switched on`);
                if (width === 390) assert.deepStrictEqual(form.small, [], `${tag} ${act}: every press and field is at least 44 px and on the screen`);
                if (theme === 'light') assert.strictEqual(form.bg, 'rgb(255, 255, 255)', `${tag} ${act}: the theme\u2019s card`);
                if (process.env.OV_SHOTS) {
                    const clip = await p.evaluate("(()=>{const r=document.querySelector('#sec-routes [data-rt-form]').getBoundingClientRect();return {x:0,y:Math.max(0,r.top+scrollY-8),width:innerWidth,height:r.height+16,scale:1};})()");
                    const { data } = await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip });
                    fs.writeFileSync(path.join(process.env.OV_SHOTS, `routes-${act}-${width}-${theme}.png`), Buffer.from(data, 'base64'));
                }
            }
            await p.close();
        }
        assert.notStrictEqual(looks['1280px dark'].bg, looks['1280px light'].bg, 'dark and light differ');
        console.log('admin-routes-chrome: listed, 44 px presses, no sideways scroll, the theme\u2019s colours, and a drag saves the order, at 1280 and 390, dark and light');
    } finally { await browser.close(); server.close(); fs.rmSync(tmpDir, { recursive: true, force: true }); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
