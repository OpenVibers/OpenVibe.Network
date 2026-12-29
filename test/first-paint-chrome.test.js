'use strict';
// Network's own first-paint head, with Shared's real files. A fixture only: no account,
// application server, or external requests. Run when the separate Shared pin has arrived.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const h = require('openvibe-shared/browser-harness');
const { stamp } = require('../server/shared-rev');
const shared = process.env.OV_FIRST_PAINT_SHARED_DIR || path.dirname(require.resolve('openvibe-shared/package.json'));
if (!fs.existsSync(path.join(shared, 'theme-season.js')) || !fs.existsSync(path.join(shared, 'theme-first.js'))) {
    console.log('first-paint-chrome: skipped (Shared pin predates first-paint files)');
    process.exit(0);
}
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('first-paint-chrome: skipped (no Chrome)');
    process.exit(0);
}
const season = require(path.join(shared, 'theme-season'));
const { KEYS } = require(path.join(shared, 'look-boot'));
const when = new Date(2026, 11, 29, 12);
const hash = b => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);
const firstName = 'theme-first.js';
const firstBytes = fs.readFileSync(path.join(shared, firstName));
const urls = () => ['/shared/theme-season.css?v=' + season.hash(when), '/shared/theme-first.js?v=' + hash(firstBytes)];
// The authored CSS is taken from Network's real home; the body is inert text.
const home = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const authored = home.match(/:root\s*\{[^}]+\}/)[0];
const legacy = home.match(/<script>\s*\/\/ A browser from before look-boot[\s\S]*?<\/script>/)[0];
const markup = stamp(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${legacy}
<style>${authored} html{background:var(--bg-primary);color:var(--text-primary)} body{margin:0;font:1rem system-ui}</style>
<script src="/shared/theme-loader.js" defer></script></head><body><main>First paint fixture</main></body></html>`, { firstPaintUrls: urls });
let hold = false, visits = 0;
const server = http.createServer((req, res) => {
    const name = req.url.split('?')[0];
    if (name === '/page') {
        res.setHeader('Content-Type', 'text/html');
        res.setHeader('Cache-Control', 'no-store');
        return res.end(markup.replace(/theme-loader\.js(?:\?[^"]*)?"/, `theme-loader.js?visit=${++visits}"`));
    }
    if (name === '/shared/theme-season.css') { res.setHeader('Content-Type', 'text/css'); return res.end(season.css(when)); }
    if (!/^\/shared\/(?:theme-first\.js|theme-loader\.js|theme-loader\.css)$/.test(name)) { res.statusCode = 404; return res.end(); }
    res.setHeader('Content-Type', name.endsWith('.css') ? 'text/css' : 'application/javascript');
    const send = () => res.end(fs.readFileSync(path.join(shared, path.basename(name))));
    if (hold && name.endsWith('/theme-loader.js')) return setTimeout(send, 1000);
    return send();
});
const wait = ms => new Promise(ok => setTimeout(ok, ms));
const rgb = c => `rgb(${[1,3,5].map(i => parseInt(c.slice(i,i+2),16)).join(', ')})`;
function pixel(b64) {
    const png = Buffer.from(b64, 'base64'), idat = [];
    for (let o = 8; o < png.length;) {
        const len = png.readUInt32BE(o), name = png.toString('ascii', o+4, o+8);
        if (name === 'IDAT') idat.push(png.subarray(o+8, o+8+len));
        o += len + 12;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    return `rgb(${raw[1]}, ${raw[2]}, ${raw[3]})`;
}
const probe = `(() => {
    const D=Date, off=${when.getTime()}-D.now();
    window.Date=class extends D {constructor(...a){if(a.length)super(...a);else super(D.now()+off)} static now(){return D.now()+off}};
    window.fetch=async()=>new Response('{}',{status:404});
    window.__writes=[];
    requestAnimationFrame(()=>{
        const cs=getComputedStyle(document.documentElement);
        window.__first={accent:cs.getPropertyValue('--accent').trim(),bg:cs.backgroundColor,loader:!!window.OpenVibeThemeLoader};
        const p=CSSStyleDeclaration.prototype,set=p.setProperty,del=p.removeProperty;
        const theme=new Set(${JSON.stringify([...KEYS,'background','color','color-scheme'])});
        const mine=(s,k)=>s===document.documentElement.style&&theme.has(k);
        p.setProperty=function(k,v,q){if(mine(this,k))__writes.push('set '+k);return set.call(this,k,v,q)};
        p.removeProperty=function(k){if(mine(this,k))__writes.push('remove '+k);return del.call(this,k)};
    });
})()`;
(async () => {
    await new Promise(ok => server.listen(0,'127.0.0.1',ok));
    const base = `http://127.0.0.1:${server.address().port}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'network-first-paint-'));
    let browser;
    try {
        browser = await h.launch({tmpDir:dir,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for (const chosen of [false,true]) {
            const ctx=await browser.newContext();
            const page=await h.openPage(browser,ctx,{width:390,height:844});
            try {
                await page.send('Emulation.setCPUThrottlingRate',{rate:4});
                await page.send('Page.addScriptToEvaluateOnNewDocument',{source:probe});
                await page.send('Page.navigate',{url:base+'/shared/theme-season.css'});
                await wait(250);
                await page.evaluate(`localStorage.clear();${chosen?"localStorage.setItem('ov_theme',JSON.stringify({id:'forest',at:1}));":''}true`);
                hold=false;
                await page.send('Page.navigate',{url:base+'/page'});
                await h.eventually(async()=>assert.ok(await page.evaluate("!!window.OpenVibeThemeLoader")));
                await h.eventually(async()=>assert.ok(await page.evaluate("!!localStorage.getItem('ov_paint')")));
                if (!chosen) {
                    assert.equal(await page.evaluate("JSON.parse(localStorage.getItem('ov_paint')).f"), 0, 'the prior default/season record is f=0');
                    // An old default theme record still lying beside that painted record must not turn the season blue.
                    await page.evaluate("localStorage.setItem('ov_theme',JSON.stringify({id:'vibe',at:1,variables:{'--accent':'#3b82f6','--bg-primary':'#0a0f1c'}}))");
                }
                hold=true;
                await page.send('Page.navigate',{url:base+'/page'});
                await h.eventually(async()=>assert.ok(await page.evaluate('!!window.__first')));
                const first=await page.evaluate('__first');
                const shot=await page.send('Page.captureScreenshot',{format:'png',clip:{x:3,y:840,width:1,height:1,scale:1}});
                const expected=chosen?{accent:'#4ade80',bg:rgb('#0a120a')}:{accent:'#2dd4bf',bg:rgb('#08111b')};
                assert.equal(first.loader,false,'theme-loader held back at first frame');
                assert.deepEqual([first.accent,first.bg,pixel(shot.data)],[expected.accent,expected.bg,expected.bg]);
                await h.eventually(async()=>assert.ok(await page.evaluate("!!window.OpenVibeThemeLoader")));
                await wait(700);
                assert.deepEqual(await page.evaluate('__writes'),[],'no later colour write on html');
                console.log(`390px at 4x, ${chosen?'stored Forest':'season Frost'}: ${first.accent} ${first.bg}, no later writes`);
            } finally { hold=false; await page.close(); await ctx.dispose(); }
        }
    } finally { if(browser) await browser.close(); server.close(); fs.rmSync(dir,{recursive:true,force:true}); }
})().catch(err=>{console.error(err);process.exit(1)});
