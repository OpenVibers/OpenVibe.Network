'use strict';
// Mount the actual admin HTML, modules and pinned Shared navbar with entirely
// synthetic, read-only local responses. No external host is reachable.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync } = require('node:child_process');
const h = require('openvibe-shared/browser-harness');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('admin-icon-size-chrome: skipped (no Chrome)'); process.exit(0); }
const root = path.join(__dirname, '..');
const pub = path.join(root, 'public');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const baseline = process.env.OV_ADMIN_ICON_BASELINE;
let mode = 'delayed';
let cssRequests = new Map();
let writes = 0;
const cache = new Map();
const publicHome = baseline ? '' : require('../server/home/render').render().html;
function bytes(file) {
    if (!cache.has(file)) {
        if (baseline && file.startsWith(pub + path.sep)) cache.set(file, execFileSync('git', ['show', baseline + ':' + path.relative(root, file)], { cwd: root }));
        else cache.set(file, fs.readFileSync(file));
    }
    return cache.get(file);
}
const user = { id: 1, username: 'fixtureonly', role: 'admin', is_owner: true, display_name: 'Fixtureonly' };
const payload = pathname => {
    if (pathname === '/api/auth/me') return { user };
    if (pathname === '/api/admin/health') return { health: { users: 7, uptime: 1000, anon_users: 2, memory: {} } };
    if (pathname === '/api/admin/streamer/stats') return { stats: { streams: { live: 1, total: 3 }, users: { banned: 0 } } };
    if (pathname === '/api/admin/users') return { users: [{ id: 4, username: 'fixturemember', role: 'user', is_test: true }], total: 1 };
    if (pathname === '/api/admin/team') return { members: [], people: [] };
    if (pathname === '/api/frame') return { nav: [], groups: [], footer: {}, items: [] };
    return {};
};
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://fixture');
    res.setHeader('Cache-Control', 'no-store');
    if (u.pathname.startsWith('/api/') || u.pathname === '/auth/me') {
        if (req.method !== 'GET') { if(u.pathname.startsWith('/api/admin/'))writes++; res.writeHead(405); return res.end('{}'); }
        res.writeHead(200, {'Content-Type':'application/json'});
        return res.end(JSON.stringify(payload(u.pathname)));
    }
    if (u.pathname === '/') {
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); return res.end(publicHome);
    }
    if (u.pathname.startsWith('/admin')) {
        const html = String(bytes(path.join(pub,'admin.html')))
            // The fixture doesn't load external chart/notification scripts. Admin's
            // own modules, styles and Shared assets below are unmodified.
            .replace(/<script\b[^>]*\bsrc="https?:\/\/[^"]+"[^>]*><\/script>/g, '');
        res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}); return res.end(html);
    }
    let file = u.pathname.startsWith('/shared/') ? path.join(shared, u.pathname.slice(8)) : path.join(pub, u.pathname);
    if ((!file.startsWith(pub + '/') && !file.startsWith(shared + '/')) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(204); return res.end();
    }
    const ext=path.extname(file).slice(1);
    const type = { js:'application/javascript', css:'text/css', svg:'image/svg+xml', png:'image/png', webp:'image/webp', woff2:'font/woff2' }[ext] || 'application/octet-stream';
    const send=()=>{ if(!res.destroyed){res.writeHead(200,{'Content-Type':type});res.end(bytes(file));} };
    if (ext==='css' && /(?:admin-first|admin|ai-setup|guide|navbar|ov-forms|ov-glyphs|ov-icons|showcase)\.css$/.test(u.pathname)) {
        const key=u.pathname;
        const n=(cssRequests.get(key)||0)+1; cssRequests.set(key,n);
        if ((mode==='refused' && ['/css/admin-first.css','/shared/navbar.css','/css/admin.css'].includes(key) && n===1) ||
            (mode==='twice' && key==='/shared/navbar.css') ||
            (mode==='home' && ['/shared/showcase.css','/shared/navbar.css','/shared/ov-icons.css','/shared/ov-glyphs.css'].includes(key))) {
            res.writeHead(503); return res.end('synthetic refused stylesheet');
        }
        if ((mode==='delayed' && key!=='/css/admin-first.css') || (mode==='refused' && key==='/shared/navbar.css')) return setTimeout(send,2000);
    }
    send();
});
// Capture each animation frame from before boot, not only after the sheets
// settle. Measure actual boxes and remember the offending label, if any.
const probe = `(() => {
  try{localStorage.setItem('ov_token','fixture-token')}catch{}
  window.fixtureSamples={max:0,anonMax:0,offender:'',readyFrames:0,loadingFrames:0,positions:[],intrinsicMissing:0};
  window.homeFixtureSamples={frames:0,bad:0,maxCount:0};
  function tick(){
    const s=window.fixtureSamples;
    if(location.pathname==='/'){
      const home=window.homeFixtureSamples;
      const boxes=[...document.querySelectorAll('.ov-appicon')].filter(el=>el.getBoundingClientRect().width>0);
      home.maxCount=Math.max(home.maxCount,boxes.length);
      if(boxes.length){
        home.frames++;
        for(const el of boxes){const c=getComputedStyle(el),n=parseFloat(c.getPropertyValue('--ova-size'));if(!Number.isFinite(n)||Math.abs(parseFloat(c.width)-n)>1||Math.abs(parseFloat(c.height)-n)>1)home.bad++;}
      }
    }
    const state=document.documentElement?.dataset.adminStyles||'old';
    if(state==='loading'&&document.querySelector('#admin-style-skeleton')?.getBoundingClientRect().height>0) s.loadingFrames++;
    let currentMax=0;
    for(const el of document.querySelectorAll('nav svg,.openvibe-navbar-dropdown svg,.page svg,.page img,#navbar-mount img')){
      if(el.matches('.setup-picture')) continue; // preview content, not an icon
      const r=el.getBoundingClientRect(); if(!r.width||!r.height||getComputedStyle(el).visibility==='hidden')continue;
      const n=Math.max(r.width,r.height); currentMax=Math.max(currentMax,n);
      if(n>s.max){s.max=n;s.offender=(el.getAttribute('class')||el.tagName)+' '+Math.round(r.width)+'x'+Math.round(r.height);}
      if(el.closest('.ud-anon'))s.anonMax=Math.max(s.anonMax,n);
      if(!el.hasAttribute('width')||!el.hasAttribute('height'))s.intrinsicMissing++;
    }
    const title=document.querySelector('.page-title');
    const panel=document.querySelector('.section.active');
    if(title&&panel&&getComputedStyle(title).visibility!=='hidden'&&title.getBoundingClientRect().height>0&&panel.getBoundingClientRect().height>0){
      const r=panel.getBoundingClientRect(),t=title.getBoundingClientRect();
      if(s.positions.length<600)s.positions.push({state,tab:panel.id,x:t.x,y:t.y,h:t.height,section:r.y});
      if(state==='ready'||state==='degraded')s.readyFrames++;
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
})()`;
(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const origin='http://127.0.0.1:'+server.address().port;
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'network-admin-icons-'));
    const browser=await h.launch({tmpDir,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','--disable-dev-shm-usage','--disable-gpu','--renderer-process-limit=2']});
    let oldWrong=0;
    const ctx=await browser.newContext();
    let p;
    try{
      p=await h.openPage(browser,ctx,{width:390,height:844,block:['*://*.openvibe.*/*','*://openvibe.*/*','*://cdn.jsdelivr.net/*']});
      await p.send('Page.addScriptToEvaluateOnNewDocument',{source:probe});
      for(const width of [390,1280]) for(mode of ['delayed','refused','twice']){
        if(baseline&&mode!=='delayed')continue;
        try{
          await p.send('Page.navigate',{url:'about:blank'});
          await p.send('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
          await p.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false,screenWidth:width,screenHeight:844});
          cssRequests=new Map(); writes=0;
          // Navigate without waiting for CSS; otherwise the transient regression cannot be seen.
          await p.send('Page.navigate',{url:origin+'/admin/dashboard'});
          await h.eventually(async()=>assert.ok(await p.evaluate("!!document.querySelector('#dashboard-stats .stat-card')"),'actual dashboard drew'),{timeout:16000});
          // Let the late CSS complete, and keep sampling the visible account row throughout.
          await new Promise(ok=>setTimeout(ok,2300));
          const before=await p.evaluate('window.fixtureSamples');
          if(baseline){
            console.log('BASELINE',width,JSON.stringify({max:before.max,anonymous:before.anonMax,offender:before.offender}));
            if(before.max>64) oldWrong++;
            continue;
          }
          const state=await p.evaluate('document.documentElement.dataset.adminStyles');
          assert.equal(state,mode==='twice'?'degraded':'ready');
          if(mode==='delayed')assert.ok(before.loadingFrames>0,'visible skeleton while held stylesheet loads');
          if(mode!=='delayed')assert.equal(cssRequests.get('/shared/navbar.css'),2,'exactly one navbar retry');
          if(mode==='refused') {
            assert.equal(cssRequests.get('/css/admin.css'),2,'exactly one admin layout retry');
            assert.equal(cssRequests.get('/css/admin-first.css'),2,'first shell also retries once');
          }
          assert.ok(before.readyFrames>0,'the actual panel was revealed');
          assert.ok(before.max<=64,'no transient oversized icon '+before.offender);
          // A loaded admin can navigate, show actual generated table rows and open
          // its harmless Sections chooser; no mutation button is pressed.
          await p.evaluate("document.querySelector('#main-tabs button[onclick*=\\\"showTab(\\\'users\\\'\\\"]').click();true");
          await h.eventually(async()=>assert.ok(await p.evaluate("document.querySelector('#users-content')?.textContent.includes('fixturemember')")));
          await p.evaluate("document.querySelector('#main-tabs button[onclick*=\\\"showTab(\\\'dashboard\\\'\\\"]').click();true");
          await h.eventually(async()=>assert.ok(await p.evaluate("!!document.querySelector('#dashboard-stats .stat-card')")));
          if(width===390){
            await p.evaluate("document.querySelector('#admin-sections-btn').click();true");
            assert.ok(await p.evaluate("document.querySelector('#admin-sections').open && document.querySelectorAll('#admin-sections-grid button').length>5"));
            await p.evaluate("document.querySelector('#admin-sections-close').click();true");
          }
          // Shared keeps its old account block hidden when the sheet is
          // present. The incident made that block visible before CSS; inspect
          // the same actual SVG's intrinsic dimensions even when hidden.
          const anon=await p.evaluate("(()=>{const e=document.querySelector('.ud-anon svg');return e&&{w:Number(e.getAttribute('width')),h:Number(e.getAttribute('height'))}})()");
          assert.ok(anon&&anon.w>0&&anon.h>0&&anon.w<=64&&anon.h<=64,'the exact Anonymous glyph has intrinsic dimensions');
          await new Promise(ok=>setTimeout(ok,300));
          const after=await p.evaluate('window.fixtureSamples');
          assert.ok(after.max<=64,'no oversized generated icon '+after.offender);
          assert.ok(after.anonMax<=64,'any visible Anonymous row stayed inside its icon box');
          assert.equal(after.intrinsicMissing,0,'all visible glyphs/pictures have width and height');
          assert.equal(writes,0,'fixture navigation never changes records');
          // Stable visible title/section top after readiness, excluding different tabs.
          const pos=before.positions.filter(x=>x.state===state&&x.tab==='sec-dashboard');
          const range=k=>pos.length?Math.max(...pos.map(x=>x[k]))-Math.min(...pos.map(x=>x[k])):0;
          // Permanent refusal never has a sheet-arrival transition. Its
          // independent degraded shell still has a small bounded movement cap.
          for(const k of ['x','y','h','section']) assert.ok(range(k)<=(mode==='twice'?12:4),'visible layout moved '+range(k)+'px '+k);
          console.log('PASS',width,mode,JSON.stringify({max:after.max,anonymous:after.anonMax,anonymousIntrinsic:anon,loadingFrames:before.loadingFrames,readyFrames:before.readyFrames,movement:Math.max(...['x','y','h','section'].map(range)),navbarRequests:cssRequests.get('/shared/navbar.css')}));
        }finally{await p.send('Page.navigate',{url:'about:blank'}).catch(()=>{});}
      }
      if(baseline)assert.equal(oldWrong,0,'old mounted page displayed overlarge icons at '+oldWrong+' widths');
      if(!baseline) {
        // Home's repeated SSR sprites use their first in-head sizing rules.
        // Refuse all late icon/showcase/navbar sheets; the real public render
        // must still paint intended tile boxes, and own account glyphs are intrinsic.
        mode='home';
        for(const width of [390,1280]){
          await p.send('Storage.clearDataForOrigin',{origin,storageTypes:'all'});
          await p.send('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:false,screenWidth:width,screenHeight:844});
          cssRequests=new Map(); writes=0;
          await p.send('Page.navigate',{url:origin+'/'});
          await h.eventually(async()=>assert.ok(await p.evaluate("document.querySelectorAll('.ov-appicon').length>20 && document.querySelectorAll('#account .ov-icon').length===6"),'actual home rendered'));
          // What is far below the first screen is folded until it is near (openvibe-shared docs/fold.md): all of it is looked at here.
          // The frame sampler must see the opened tiles too: count its frames before opening and wait for it to
          // run after (at 390 the first screen alone has fewer than 20 tiles, so a stale sample read as none).
          const framesBeforeOpen=await p.evaluate('window.homeFixtureSamples.frames');
          await p.evaluate('window.OVFold && window.OVFold.openAll && window.OVFold.openAll()');
          const actual=await p.evaluate(`(()=>{
            const boxes=[...document.querySelectorAll('.ov-appicon')].filter(el=>el.getBoundingClientRect().width>0);
            const rows=[...document.querySelectorAll('#account .ov-icon svg')];
            const bad=boxes.filter(el=>{const s=getComputedStyle(el), n=parseFloat(s.getPropertyValue('--ova-size'));return !Number.isFinite(n)||Math.abs(parseFloat(s.width)-n)>1||Math.abs(parseFloat(s.height)-n)>1});
            return{tiles:boxes.length,bad:bad.length,rows:rows.map(el=>[Number(el.getAttribute('width')),Number(el.getAttribute('height'))]),script:!!document.querySelector('script[src*="/js/icon-sizes.js"]')};
          })()`);
          assert.ok(actual.tiles>20,'visible actual home sprite boxes');
          assert.equal(actual.bad,0,'first HTML CSS sets intended size of every visible sprite without late sheets');
          assert.deepEqual(actual.rows,Array.from({length:6},()=>[22,22]),'account glyphs still have intrinsic dimensions');
          await h.eventually(async()=>assert.ok(await p.evaluate('window.homeFixtureSamples.frames>='+Math.max(2,framesBeforeOpen+2))));
          const frames=await p.evaluate('window.homeFixtureSamples');
          assert.ok(frames.maxCount>20,'sampled actual repeated home sprite boxes from first frame');
          assert.equal(frames.bad,0,'no first-paint sprite grew beyond its declared box');
          assert.equal(actual.script,false,'homepage does not add a first-load script');
          assert.ok(cssRequests.get('/shared/showcase.css')>0,'external home stylesheet was refused');
          assert.equal(writes,0,'synthetic public view did not mutate records');
          console.log('PASS HOME',width,JSON.stringify({...actual,frames}));
          await p.send('Page.navigate',{url:'about:blank'});
        }
      }
    }finally{if(p)await p.close();await ctx.dispose();await browser.close();server.close();fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exit(1)});
