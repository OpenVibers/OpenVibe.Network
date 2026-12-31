'use strict';
// Public display metadata only: no live service, personal data, authentication or real activity.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const h = require('openvibe-shared/browser-harness');
const { preview, renderGallery, renderShared } = require('../server/layouts/page');

const parts = [
    {id:'drive_stick',visible:true,place:{x:0,y:0,w:2,h:2}},
    {id:'status_readout',visible:false,place:{x:2,y:0,w:1,h:1}},
    {id:'edge_tool',visible:true,place:{dock:'right',order:0,w:1,h:1}},
];
const partNames = {drive_stick:'Steering & speed',status_readout:'Power level',edge_tool:'Auxiliary control'};
const layout = {surface:'fixture.controls',surface_version:1,device:'phone',name:'Example arrangement',author:{name:'Example author'},parts,partNames};
const drawn = preview(layout);
assert.match(drawn, /<span>Steering &amp; speed<\/span>/, 'the actual product name is printed in its grid box');
assert.match(drawn, /aria-label="Preview: Steering &amp; speed"/, 'same name for nonvisual readers');
assert.match(drawn, /<li>Power level: hidden<\/li>/);
assert.match(drawn, /<li>Auxiliary control: right edge<\/li>/);
assert.ok(!drawn.includes('Drive stick'),'never present an invented name where a catalog name is known');

(async()=>{
    const { catalogPartNames, previewPartNames } = require('../server/layouts/part-names');
    const catalog = { parts: [...Object.entries(partNames).map(([id,name])=>({id,name})),{id:'unused',name:'Unused'}] };
    assert.deepEqual(catalogPartNames(catalog,layout),partNames,'only arranged part names are retained');
    assert.deepEqual(previewPartNames(JSON.stringify({...partNames,unused:'Unused'}),layout),partNames);
    assert.deepEqual(previewPartNames(null,layout),{},'legacy layout has no retained names');
    assert.deepEqual(previewPartNames('invalid',layout),{},'unavailable metadata never invents names');
    assert.deepEqual(catalogPartNames({parts:[{id:'drive_stick',name:'a'.repeat(80)},{id:'edge_tool',name:'b'.repeat(81)}]},layout),{drive_stick:'a'.repeat(80)});
    const legacy = preview({...layout,partNames:{}});
    assert.match(legacy, /<span>drive_stick<\/span>/, 'no catalog name: display identifier, not a guessed name');
    assert.match(legacy, /<li>status_readout: hidden<\/li>/);
    assert.ok(renderGallery({layouts:[layout]}).includes(drawn));
    assert.ok(renderShared({layout}).includes(drawn));
    // Actual page route through a fixed harmless public layout fixture.
    const express = require('express'), app = express();
    let opts = null;
    app.use(require('../server/layouts/page').pages({layouts:{gallery:async q=>{opts=q;return [layout]}},baseUrl:'https://example.test'}));
    const server = http.createServer(app);
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    try{
        const res=await fetch('http://127.0.0.1:'+server.address().port+'/layouts');
        assert.equal(res.status,200);
        assert.equal(opts.previewNames,true,'HTML reader alone requests the retained display names');
        assert.ok((await res.text()).includes(drawn));
    } finally { await new Promise(resolve=>server.close(resolve)); }
    if(!h.findChrome()||process.env.OV_SKIP_BROWSER==='1'){
        if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('product part names require Chrome');
        console.log('layout names: route and renderer passed; Chrome skipped');return;
    }
    const html=renderGallery({layouts:[layout]}),shared=path.dirname(require.resolve('openvibe-shared/package.json'));
    // Keep the complete first-paint navbar/shell as well as the real gallery;
    // extracting only main would remove the sticky header's normal offset.
    const offline=html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<link[^>]*rel="stylesheet"[^>]*>/g,tag=>{
        const name=/href="\/shared\/([\w.-]+\.css)(?:\?[^"]*)?"/.exec(tag)?.[1];
        if (!name || name === 'theme-season.css') return ''; // no seasonal animation in this inert fixture
        return '<style>'+fs.readFileSync(path.join(shared,name),'utf8')+'</style>';
    });
    const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'layout-names-'));
    const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']){
            const context=await browser.newContext(),page=await h.openPage(browser,context,{width,height:900});
            try{
                const t=BUILTIN_THEMES.find(t=>t.id===theme),vars=Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
                const doc=offline.replace(/<html([^>]*)>/,(_,attrs)=>'<html'+attrs+' data-ov-motion="off" data-theme-mode="'+t.mode+'" style="'+vars+'">').replace('<head>','<head><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\'">');
                await page.goto('data:text/html;base64,'+Buffer.from(doc).toString('base64'));
                const scene=await page.evaluate(`(()=>{const card=document.querySelector('.lyt-card'),map=card.querySelector('.lyt-map'),box=map.querySelector('.lyt-part'),list=card.querySelector('.lyt-parts'),r=box.getBoundingClientRect(),m=map.getBoundingClientRect();return {label:box.innerText,full:list.innerText,aria:map.getAttribute('aria-label'),overflow:document.documentElement.scrollWidth>innerWidth,inside:r.left>=m.left&&r.right<=m.right,controls:[...document.querySelectorAll('.lyt-filter a')].map(x=>({width:x.getBoundingClientRect().width,height:x.getBoundingClientRect().height}))}})()`);
                assert.equal(scene.label,partNames.drive_stick);
                assert.equal(scene.aria,'Preview: '+partNames.drive_stick);
                assert.ok(scene.full.includes(partNames.status_readout+': hidden'));
                assert.equal(scene.overflow,false);assert.equal(scene.inside,true);
                assert.ok(scene.controls.every(c=>c.height>=44&&c.width>=44));
                await page.evaluate('document.querySelector(".lyt-filter a").focus()');
                for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await page.evaluate('document.activeElement===document.querySelectorAll(".lyt-filter a")[1]'),true);
                await page.evaluate('document.body.addEventListener("click",e=>{if(e.target.closest(".lyt-filter a")){e.preventDefault();window.tapped=true}})');
                if(width===390){
                    await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const p=await page.evaluate('(()=>{const a=document.querySelectorAll(".lyt-filter a")[1];a.scrollIntoView({block:"center",inline:"center",behavior:"instant"});const r=a.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,hit:a.contains(document.elementFromPoint(x,y))}})()');
                    assert.ok(p.hit,'the physical touch target is the filter');
                    const point={x:p.x,y:p.y};
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.ok(await page.evaluate('window.tapped')));
                }
                console.log(width,theme,JSON.stringify(scene));
            }finally{await page.close();await context.dispose();}
        }
    }finally{await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1});
