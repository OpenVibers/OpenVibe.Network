'use strict';
// The HTML producer used by the agent layer (which sends the bytes directly), with only synthetic public
// renderer input. Chrome sees an inert data-URL projection of its first-paint head and the pinned paint files.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
global.fetch = async () => { throw Error('external fetch is not part of this fixture'); };
const agents = require('../server/agents/page');
const { createAgentPages } = require('../server/agent-pages');
const { firstPaintUrls } = require('../server/shared-rev');
const h = require('openvibe-shared/browser-harness');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const { KEYS } = require('openvibe-shared/look-boot');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const season = require('openvibe-shared/theme-season');
const first = fs.readFileSync(path.join(shared, 'theme-first.js'), 'utf8');
const urls = firstPaintUrls();
assert.ok(urls, 'the pinned Shared has the first-paint pair');
const originals = agents.renderPage;
const paths = ['/stats', '/bot', '/agents'];

function assertHead(html, route) {
    const head = html.slice(0,html.indexOf('</head>'));
    const charset = head.indexOf('<meta charset="utf-8">');
    const pair = `<link rel="stylesheet" href="${urls[0]}">\n<script src="${urls[1]}"></script>`;
    assert.ok(charset>=0,route+' a charset is printed');
    assert.ok(head.slice(charset+'<meta charset="utf-8">'.length).trimStart().startsWith(pair),route+' first-paint pair immediately after charset');
    assert.equal(head.split(urls[0]).length,2,route+' exactly one season sheet');
    assert.equal(head.split(urls[1]).length,2,route+' exactly one blocking first-paint script');
    assert.ok(head.indexOf(urls[1])<head.indexOf('/shared/theme-loader.js'),route+' paint before deferred loader');
    return pair;
}
function projection(html, route, theme) {
    const pair = assertHead(html,route);
    const t=BUILTIN_THEMES.find(t=>t.id===theme);
    const p={f:1,m:t.mode,a:{'data-theme':theme,'data-theme-mode':t.mode},k:KEYS.map(k=>t.variables[k]||'')};
    // No loader, account, provider, or browser storage: a neutral saved palette in memory.
    const init=`Object.defineProperty(window,'localStorage',{value:{getItem(k){return k==='ov_paint'?${JSON.stringify(JSON.stringify(p))}:k==='ov_display'?${JSON.stringify(JSON.stringify({scheme:t.mode,motion:'full'}))}:null}}});`;
    const paintPair=pair.replace(`<link rel="stylesheet" href="${urls[0]}">`,`<style>${season.css()}</style>`)
        .replace(`<script src="${urls[1]}"></script>`,`<script>${first}</script>`);
    return { t, html:`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<script>${init}</script>${paintPair}<style>html{background:#aabbcc;color:#111}body{margin:0}</style>
<script>requestAnimationFrame(()=>{const s=getComputedStyle(document.documentElement);window.firstFrame={bg:s.backgroundColor,accent:s.getPropertyValue('--accent').trim(),mode:document.documentElement.getAttribute('data-theme-mode'),loader:!!window.OpenVibeThemeLoader}})</script>
</head><body><main>Neutral page</main></body></html>` };
}
const rgb=c=>'rgb('+[1,3,5].map(i=>parseInt(c.slice(i,i+2),16)).join(', ')+')';
(async()=>{
    let browser;
    agents.renderPage=async ({releaseId})=>agents.render({releaseId,data:{sites:[],groups:[],mcp:{ok:false,tools:[]}}});
    try{
        const renderer=createAgentPages({openStats:{collect:async()=>null},release:{release:'fixture'}}).renderPublicPage;
        const pages=[];
        for(const route of paths){
            const result=await renderer(route,{query:new URLSearchParams()});
            assert.ok(result?.html,route+' rendered');
            assertHead(result.html,route);
            pages.push({route,html:result.html});
        }
        assert.equal(await renderer('/unrelated'),null,'unrelated path still belongs to its own router');
        if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){console.log('agent-pages-first-paint-chrome: head assertions passed; Chrome skipped');if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');return;}
        browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--disable-component-update','--disable-sync','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND']});
        for(const width of [390,1280])for(const theme of ['paper','vibe'])for(const {route,html} of pages){
            const ctx=await browser.newContext();
            try{
                const page=await h.openPage(browser,ctx,{width,height:844,block:['http://*/*','https://*/*']});
                if(width===390)await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                const projected=projection(html,route,theme);
                await page.goto('data:text/html;base64,'+Buffer.from(projected.html).toString('base64'),{maxMs:6000});
                await h.eventually(async()=>assert.ok(await page.evaluate('!!window.firstFrame')));
                const result=await page.evaluate('window.firstFrame');
                assert.deepEqual(result,{bg:rgb(projected.t.variables['--bg-primary']),accent:projected.t.variables['--accent'],mode:projected.t.mode,loader:false},route+' '+width+' '+theme+' correct colours before deferred loader');
                console.log(route,width,theme,result);
            }finally{await ctx.dispose();}
        }
    }finally{agents.renderPage=originals;if(browser)await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
