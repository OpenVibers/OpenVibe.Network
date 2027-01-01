'use strict';
// Public Blog feed metadata → actual Home renderer, with no live reads or view registration.
// Chrome paints only the printed section and its real CSS, not any shared tracking script.
process.env.NODE_ENV = 'test';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const activity = require('../server/home/activity');
const home = require('../server/home/render');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const sharedDir = path.dirname(require.resolve('openvibe-shared/package.json'));
const id = 'pst_example_one';
const tag = (s) => 'tag:openvibe.blog,2026:post/' + s;
const item = (suffix, extra = {}) => ({ id:tag(suffix),url:'https://openvibe.blog/posts/'+suffix,title:'A fictional very long blog title for '+suffix,summary:'Only imaginary public metadata for a long description of the article.',date_published:'2026-12-01T00:00:00Z',...extra });
const entries = [
    item(id,{image:'https://openvibe.media/o/fictional-cover'}),
    item('pst_example_two'),
    item('pst_old',{id:undefined,title:'Legacy row'}),
];
const mapOne = (row) => activity.blogPosts({items:[row]})[0];
const ref = (s) => 'blog:post:'+s;
const json = (body) => ({ok:true,json:async()=>body});
const count = (doc, href, key, value) => {
    const links = [...doc.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>[\s\S]*?<\/a>/g)];
    const row = links.find(m=>m[1]===href)?.[0];
    assert.ok(row,href);
    if(key) {
        assert.ok(row.includes('data-ov-view="'+key+'" data-ov-view-site="network"'));
        assert.equal((row.match(/data-ov-view-count/g)||[]).length,1);
        assert.ok(row.includes('data-ov-view-count>'+value+'</span>'), 'count place '+value);
    } else assert.ok(!/data-ov-view(?:=|-count)/.test(row),'no guessed ref/count');
};
(async()=>{
    // Exact Blog post id is stable across slug changes, not the public link itself.
    assert.equal(mapOne(entries[0]).viewRef,ref(id));
    assert.equal(mapOne(item(id,{url:'/renamed'})).viewRef,ref(id));
    assert.equal(mapOne(entries[2]).viewRef,null);
    for(const bad of [item('x',{id:'https://openvibe.blog/posts/x'}),item('x',{id:'tag:wrong.example,2026:post/x'}),
        item('x',{id:tag('')}),item('x',{id:tag('a'.repeat(121))}),item('x',{id:tag('a')+'\n'}),
        item('x',{url:'https://other.example/posts/x'}),item('x',{id:[tag('x')]})]) {
        assert.equal(mapOne(bad).viewRef,null);
    }
    for(const n of [119,120,121]) assert.equal(mapOne(item('a'.repeat(n))).viewRef,n<=120?ref('a'.repeat(n)):null);
    let asked=[];
    const fetchImpl=async(url)=>{
        const u=new URL(String(url));
        if(u.pathname==='/feed.json') return json({items:entries});
        if(u.pathname==='/api/v1/views/counts'){
            asked=JSON.parse(u.searchParams.get('refs'));
            return json({counts:{[ref(id)]:{views:1234567},[ref('pst_example_two')]:{views:0}}});
        }
        // No external request. All other public inputs are empty.
        return json({});
    };
    const st=await activity.refresh({fetch:fetchImpl});
    assert.deepEqual(st.posts.map(p=>[p.viewRef,p.views]),[[ref(id),1234567],[ref('pst_example_two'),null],[null,null]]);
    assert.deepEqual(asked.filter(r=>r.service==='blog'),[{service:'blog',kind:'post',id},{service:'blog',kind:'post',id:'pst_example_two'}]);
    const {html}=home.render();
    const section=/<section class="sc-sec now"[^>]*>[\s\S]*?<\/section>/.exec(html)?.[0];
    assert.ok(section&&section.includes('From the blog'));
    count(section,entries[0].url,ref(id),'1235k views');
    assert.equal((section.match(/data-ov-views="1234567" data-ov-view-count/g)||[]).length,1,'known count goes to the existing Shared count reader');
    assert.equal((section.match(/data-ov-views=/g)||[]).length,1,'unknown and legacy rows supply no invented public number');
    count(section,entries[1].url,ref('pst_example_two'),'');
    count(section,entries[2].url,null,'');
    assert.ok(!section.includes('0 views'),'unknown count is not a fake zero');
    // Adjacent ordinary case: count source unavailable leaves stable ref/place, not a fabricated zero.
    require('../server/views/counts')._cache.clear();
    const down=await activity.refresh({fetch:async(url)=>{
        if(new URL(String(url)).pathname==='/api/v1/views/counts') throw Error('fixture unavailable');
        return fetchImpl(url);
    }});
    assert.deepEqual(down.posts.map(p=>[p.viewRef,p.views]),[[ref(id),null],[ref('pst_example_two'),null],[null,null]]);
    // Only render CSS + HTML, no actual app, assets, tracker or service.
    if(!h.findChrome()||process.env.OV_SKIP_BROWSER==='1'){
        if(process.env.OV_REQUIRE_BROWSER==='1') throw Error('home-blog-view-count requires Chrome');
        console.log('home-blog-view-count: source/SSR passed; Chrome skipped');return;
    }
    const css=[...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(x=>x[1]).join('\n')+'\n'+fs.readFileSync(path.join(sharedDir,'ov-views.css'),'utf8').replace(/@import[^;]+;/g,'');
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'home-blog-view-count-'));
    const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try{
        for(const width of [390,1280]) for(const theme of ['paper','vibe']){
            const context=await browser.newContext(),page=await h.openPage(browser,context,{width,height:900});
            try{
                const vars=Object.entries(BUILTIN_THEMES.find(t=>t.id===theme).variables).map(([k,v])=>k+':'+v).join(';');
                const doc=`<!doctype html><html data-ov-motion="off" data-theme-mode="${theme==='paper'?'light':'dark'}" style="${vars}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>${css}</style></head><body><main>${section}</main></body></html>`;
                await page.goto('data:text/html;base64,'+Buffer.from(doc).toString('base64'));
                const result=await page.evaluate(`(() => {
                    const root=document.documentElement, rows=[...document.querySelectorAll('[data-ov-view^="blog:post:"]')];
                    const rect=el=>el.getBoundingClientRect();
                    const cells=rows.map(a=>{const c=a.querySelector('[data-ov-view-count]'),b=rect(a),p=rect(c);return {text:c.textContent,empty:getComputedStyle(c).display==='none',inside:p.width>0&&p.left>=b.left-.5&&p.right<=b.right+.5&&p.bottom<=b.bottom+.5,height:b.height};});
                    return {cells,overflow:root.scrollWidth>innerWidth};
                })()`);
                assert.equal(result.cells.length,2);
                assert.equal(result.cells[0].text,'1235k views'); assert.ok(result.cells[0].inside);
                assert.ok(result.cells[1].empty); assert.equal(result.overflow,false);
                assert.ok(result.cells.every(c=>c.height>=44),'both ref-bearing links are touch-sized');
                // Populate only the inert count place with the Shared count's printed shape. No tracker or view request.
                const filled=await page.evaluate(`(() => {const a=document.querySelectorAll('[data-ov-view^="blog:post:"]')[1],c=a.querySelector('[data-ov-view-count]');c.classList.add('ov-view-count');c.innerHTML='<svg class="ov-view-eye" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/></svg><span class="ov-view-num">1,234,567</span>';const b=a.getBoundingClientRect(),p=c.getBoundingClientRect();return {seen:getComputedStyle(c).display!=='none',inside:p.width>0&&p.left>=b.left-.5&&p.right<=b.right+.5&&p.bottom<=b.bottom+.5,overflow:document.documentElement.scrollWidth>innerWidth};})()`);
                assert.deepEqual(filled,{seen:true,inside:true,overflow:false});
                // Focus only the real printed link; cancel any navigation on native activation.
                await page.evaluate(`(() => {const a=document.querySelector('[data-ov-view^="blog:post:"]');a.focus();window.fixtureClicks=0;a.addEventListener('click', e=>{e.preventDefault();window.fixtureClicks++});return document.activeElement===a;})()`);
                for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await page.evaluate("document.activeElement.getAttribute('data-ov-view')"),ref('pst_example_two'));
                for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9,modifiers:8});
                assert.equal(await page.evaluate("document.activeElement.getAttribute('data-ov-view')"),ref(id));
                if(width===390){
                    await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const point=await page.evaluate(`(() => {const a=document.querySelector('[data-ov-view^="blog:post:"]');a.scrollIntoView({block:'center',inline:'center'});const r=a.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await page.evaluate('window.fixtureClicks'),1));
                }
                console.log(width,theme,JSON.stringify(result));
            }finally{await page.close();await context.dispose();}
        }
    }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
    console.log('home-blog-view-count: producer, SSR count place and four Chrome cells passed');
})().catch(error=>{console.error(error);process.exitCode=1});
